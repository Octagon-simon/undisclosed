// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import {
  inject,
  injectable,
  postConstruct,
} from '@theia/core/shared/inversify';
import {
  BaseWidget,
  Message,
  OpenerService,
  open,
} from '@theia/core/lib/browser';
import { inject as injectCore } from '@theia/core/shared/inversify';
import { ThemeService } from '@theia/core/lib/browser/theming';
import { CommandRegistry } from '@theia/core/lib/common';
import URI from '@theia/core/lib/common/uri';
import { Endpoint } from '@theia/core/lib/browser/endpoint';
import { WorkspaceService } from '@theia/workspace/lib/browser';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import { EditorManager } from '@theia/editor/lib/browser';
import {
  LocalDataFolder,
  LocalDataFolderId,
  LocalDataService,
} from './undisclosed-local-data';

/** What the embed wants to know about the file open in the editor. */
interface ActiveEditorInfo {
  path: string;
  languageId?: string;
  selection?: { startLine: number; endLine: number } | null;
}

/** A code selection sent from the editor into the agent composer. */
export interface UndisclosedSelectionReference {
  path: string;
  startLine: number;
  endLine: number;
}

export type GovernanceMode = 'ask' | 'auto';

type VscodeImportKind = 'extensions' | 'keybindings' | 'settings';

interface VscodeImportOutcome {
  kind: VscodeImportKind;
  found: boolean;
  cancelled: boolean;
  total: number;
  applied: number;
  skipped: number;
  unavailable: string[];
  error?: string;
}

const VSCODE_IMPORT_COMMANDS: Record<VscodeImportKind, string> = {
  extensions: 'undisclosed.import.vscode.extensions',
  keybindings: 'undisclosed.import.vscode.keybindings',
  settings: 'undisclosed.import.vscode.settings',
};

/** Imperative handle the bundle returns; the title-bar toolbar drives it. */
export interface AgentPanelHandle {
  unmount(): void;
  /** Re-bind the agent to the editor's currently open folder. Called when the
   *  workspace root changes after mount so the panel doesn't stay stuck on
   *  "No active workspace folder". */
  setWorkspaceRoot(root?: string): void;
  newConversation(): void;
  /** Put text into the panel's composer (conversation view) and focus it. */
  setComposerText(text: string): void;
  /** Attach an editor selection to the composer as a removable pill. */
  setComposerSelection(selection: UndisclosedSelectionReference): void;
  toggleHistory(): void;
  showConversation(): void;
  isHistoryOpen(): boolean;
  showStats(): void;
  showMemory(): void;
  /** Show the Automations (triggers) screen. */
  showTriggers(): void;
  showModels(): void;
  showSettings(): void;
  showBrowser(): void;
  getGovernance(): GovernanceMode;
  setGovernance(mode: GovernanceMode): void;
  /** False while the governance gate is behind its feature flag. */
  governanceEnabled(): boolean;
  getShowThinking(): boolean;
  setShowThinking(value: boolean): void;
  exportChat(): void;
  /** Export a compact HANDOFF for the active conversation (for branching into
   *  a new chat without re-sending the full transcript). */
  exportHandoff(): void;
  clearAgentContext(): void;
}

/** Signature exposed by the prebuilt agent bundle (Undisclosed's mountAgentPanel). */
type MountFn = (
  element: HTMLElement,
  config: {
    baseUrl: string;
    proxyBaseUrl?: string;
    token?: string | null;
    userId?: number | null;
    email?: string | null;
    workspaceRoot?: string;
    host?: {
      electronAPI: unknown;
      ipcRenderer: unknown;
      openFile?(path: string): void | Promise<void>;
      readFileAsDataUrl?(path: string): Promise<string | null>;
      openSkillFolder?(name: string): void | Promise<void>;
      onActiveEditorChanged?(
        cb: (info: ActiveEditorInfo | null) => void
      ): () => void;
      getActiveEditor?(): ActiveEditorInfo | null;
      getTheme?(): { id?: string; type: 'light' | 'dark'; label?: string };
      onThemeChanged?(
        cb: (theme: { id?: string; type: 'light' | 'dark'; label?: string }) => void
      ): () => void;
      importFromVSCode?(kind: VscodeImportKind): Promise<VscodeImportOutcome>;
      getLocalDataFolders?(): Promise<LocalDataFolder[]>;
      openLocalDataFolder?(id: LocalDataFolderId): void | Promise<void>;
    };
  }
) => AgentPanelHandle;

// Backend PATHS (served by the undisclosed-agent backend module). These must be
// resolved against the Theia BACKEND SERVER, not used as bare root-relative
// URLs: in the browser app the frontend origin IS the backend, but in the
// packaged Electron app the frontend is a `file://` page, so `/undisclosed-agent
// /x` would resolve to `file:///undisclosed-agent/x` (not found) — which is why
// the agent bundle "failed to load" in the desktop app. `serverUrl()` (via
// Theia's Endpoint) always targets the backend server (host:port).
const BUNDLE_JS_PATH = '/undisclosed-agent/agent-embed.umd.js';
const BUNDLE_CSS_PATH = '/undisclosed-agent/style.css';
// Remaps --ds-* tokens to Theia's --theia-* theme vars; loaded AFTER the bundle
// CSS so it wins, theming the panel to match the active editor theme.
const THEME_CSS_PATH = '/undisclosed-agent/theme.css';
const GLOBAL = 'UndisclosedAgentEmbed';

/** Resolve a backend path to a full URL on the Theia backend server (works in
 * both the browser app and the packaged Electron app's file:// frontend). */
function serverUrl(path: string): string {
  return new Endpoint({ path }).getRestUrl().toString();
}

/** Best-effort image MIME from a file name, for building a `data:` URL. */
function mimeFromPath(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'bmp':
      return 'image/bmp';
    case 'svg':
      return 'image/svg+xml';
    case 'avif':
      return 'image/avif';
    case 'ico':
      return 'image/x-icon';
    default:
      return 'application/octet-stream';
  }
}

function injectStylesheet(id: string, href: string): void {
  if (document.getElementById(id)) return;
  const link = document.createElement('link');
  link.id = id;
  link.rel = 'stylesheet';
  link.href = href;
  document.head.appendChild(link);
}

// Brain (agent runtime) — CORS-open, so the browser can call it directly.
const BRAIN_BASE_URL = 'http://localhost:5001';

/** Load the self-contained agent bundle once (CSS + UMD script), resolve to its
 *  `mountAgentPanel`. Shared across widget instances. */
let bundlePromise: Promise<MountFn> | undefined;
function loadAgentBundle(): Promise<MountFn> {
  if (bundlePromise) return bundlePromise;
  bundlePromise = new Promise<MountFn>((resolve, reject) => {
    // Order matters: bundle CSS first, then the Theia theme override.
    injectStylesheet('undisclosed-agent-css', serverUrl(BUNDLE_CSS_PATH));
    injectStylesheet('undisclosed-agent-theme-css', serverUrl(THEME_CSS_PATH));
    const existing = (window as unknown as Record<string, { mountAgentPanel?: MountFn }>)[GLOBAL];
    if (existing?.mountAgentPanel) {
      resolve(existing.mountAgentPanel);
      return;
    }
    const script = document.createElement('script');
    script.src = serverUrl(BUNDLE_JS_PATH);
    script.async = true;
    script.onload = () => {
      const mod = (window as unknown as Record<string, { mountAgentPanel?: MountFn }>)[GLOBAL];
      if (mod?.mountAgentPanel) resolve(mod.mountAgentPanel);
      else reject(new Error(`${GLOBAL}.mountAgentPanel missing after load`));
    };
    script.onerror = () => reject(new Error('failed to load agent-embed bundle'));
    document.body.appendChild(script);
  });
  return bundlePromise;
}

/**
 * Right-dock host for Undisclosed's real agent UI. This widget is just a native
 * Theia container + lifecycle; the actual chat/governance/history UI is the
 * prebuilt Undisclosed bundle mounted into its node via `mountAgentPanel`. One DOM,
 * one window — no iframe.
 */
@injectable()
export class UndisclosedAgentWidget extends BaseWidget {
  static readonly ID = 'undisclosed-agent-widget';
  static readonly LABEL = 'Undisclosed Agent';

  @inject(WorkspaceService)
  protected readonly workspaceService!: WorkspaceService;

  @inject(CommandRegistry)
  protected readonly commands!: CommandRegistry;

  @inject(OpenerService)
  protected readonly openerService!: OpenerService;

  @inject(FileService)
  protected readonly fileService!: FileService;

  @inject(EditorManager)
  protected readonly editorManager!: EditorManager;

  @inject(LocalDataService)
  protected readonly localData!: LocalDataService;

  /** Theia's theme service: the panel renders on Theia's surfaces, so its
   *  literal type governs logo inversion (dark mark on dark surface). */
  @injectCore(ThemeService)
  protected readonly themeService!: ThemeService;

  protected host!: HTMLDivElement;
  protected handle?: AgentPanelHandle;
  /** Composer text requested before the bundle finished mounting. */
  protected pendingComposerText?: string;
  protected pendingComposerSelection?: UndisclosedSelectionReference;

  /** Snapshot the file/selection open in the editor for the agent's context. */
  private activeEditorInfo(): ActiveEditorInfo | null {
    const widget =
      this.editorManager.activeEditor ?? this.editorManager.currentEditor;
    const editor = widget?.editor;
    if (!editor) {
      return null;
    }
    const uri = editor.uri;
    const path = uri.scheme === 'file' ? uri.path.toString() : uri.toString();
    // editor.selection is an LSP Range (0-based start/end); cast past the
    // ambiguous `Selection` type resolution.
    const sel = editor.selection as unknown as
      | { start?: { line: number }; end?: { line: number } }
      | undefined;
    return {
      path,
      languageId: (editor.document as { languageId?: string })?.languageId,
      selection:
        sel && sel.start && sel.end
          ? { startLine: sel.start.line + 1, endLine: sel.end.line + 1 }
          : null,
    };
  }

  /**
   * Snapshot Theia's active color theme. The panel sits on Theia's surfaces
   * (theme.css remaps --ds-* onto --theia-*), so this is the authoritative
   * "is the surface dark?" answer. Only 'light' is light: Theia's remaining
   * types ('dark', 'hc', 'hcLight') all resolve to a dark surface for the panel,
   * which is what the logo-inversion rule keys off.
   */
  private hostThemeInfo(): {
    id?: string;
    type: 'light' | 'dark';
    label?: string;
  } {
    const theme = this.themeService.getCurrentTheme();
    const type: 'light' | 'dark' = theme.type === 'light' ? 'light' : 'dark';
    return { id: theme.id, type, label: theme.label };
  }

  /**
   * Open a file the agent touched in Theia's editor (wired to the trace's
   * click-to-open filenames). Resolves relative paths against the workspace
   * root; accepts absolute or file:// paths too.
   */
  private async openFileInEditor(path: string): Promise<void> {
    if (!path) return;
    try {
      await open(this.openerService, await this.uriFor(path));
    } catch (err) {
      console.warn('[undisclosed-agent] openFile failed for', path, err);
    }
  }

  /** A file URI for a `file://`, POSIX-absolute, Windows-absolute or
   *  workspace-relative path (the last resolves against the first root). */
  private async uriFor(path: string): Promise<URI> {
    if (path.startsWith('file://')) return new URI(path);
    if (path.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(path)) {
      return URI.fromFilePath(path);
    }
    const roots = await this.workspaceService.roots;
    const root = roots[0]?.resource;
    return root ? root.resolve(path) : URI.fromFilePath(path);
  }

  /**
   * Read a file the agent output (referenced by relative/absolute path in its
   * markdown) and return it as a `data:` URL so the embed can render it inline.
   * The desktop app does this over Electron; the browser embed has no such API,
   * so we read the bytes through Theia's FileService. Relative paths resolve
   * against the workspace root, matching `openFileInEditor`. Returns `null` on
   * any failure so the caller falls back to alt text.
   */
  private async readFileAsDataUrl(path: string): Promise<string | null> {
    if (!path) return null;
    try {
      const uri = await this.uriFor(path);
      const content = await this.fileService.readFile(uri);
      const bytes = content.value.buffer;
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);
      return `data:${mimeFromPath(uri.path.base)};base64,${base64}`;
    } catch (err) {
      console.warn('[undisclosed-agent] readFileAsDataUrl failed for', path, err);
      return null;
    }
  }

  /**
   * A `#skill` chip asks to see the skill's folder. Desktop reveals it in the OS
   * file manager; the embed has no shell, and skills live under
   * `~/.undisclosed/skills` (outside the workspace, so the navigator cannot
   * reveal them). Open the skill's `SKILL.md` in an editor tab instead: same
   * intent, and it is editable. The brain owns the name -> folder resolution,
   * because a skill's folder name is not always its display name.
   */
  private async openSkillFolder(name: string): Promise<void> {
    if (!name) return;
    try {
      const res = await fetch(
        `${BRAIN_BASE_URL}/skills/path?name=${encodeURIComponent(name)}`
      );
      if (!res.ok) return;
      const body = (await res.json()) as { path?: string };
      if (!body.path) return;
      await open(
        this.openerService,
        URI.fromFilePath(body.path).resolve('SKILL.md')
      );
    } catch (err) {
      console.warn('[undisclosed-agent] openSkillFolder failed for', name, err);
    }
  }

  // --- title-bar toolbar delegates (called by the view's toolbar commands) ---
  newConversation(): void {
    this.handle?.newConversation();
  }
  setComposerText(text: string): void {
    if (this.handle) {
      this.handle.setComposerText(text);
    } else {
      // The panel opens asynchronously; hold the text until mount() finishes.
      this.pendingComposerText = text;
    }
  }
  setComposerSelection(selection: UndisclosedSelectionReference): void {
    if (this.handle) {
      this.handle.setComposerSelection(selection);
    } else {
      this.pendingComposerSelection = selection;
    }
  }
  toggleHistory(): void {
    this.handle?.toggleHistory();
  }
  isHistoryOpen(): boolean {
    return this.handle?.isHistoryOpen() ?? false;
  }
  showStats(): void {
    this.handle?.showStats();
  }
  exportChat(): void {
    this.handle?.exportChat();
  }
  exportHandoff(): void {
    this.handle?.exportHandoff();
  }
  clearAgentContext(): void {
    this.handle?.clearAgentContext();
  }
  showMemory(): void {
    this.handle?.showMemory();
  }
  showTriggers(): void {
    this.handle?.showTriggers();
  }
  showModels(): void {
    this.handle?.showModels();
  }
  showSettings(): void {
    this.handle?.showSettings();
  }
  showBrowser(): void {
    this.handle?.showBrowser();
  }
  governanceMode(): GovernanceMode {
    return this.handle?.getGovernance() ?? 'auto';
  }
  setGovernance(mode: GovernanceMode): void {
    this.handle?.setGovernance(mode);
  }
  governanceEnabled(): boolean {
    return this.handle?.governanceEnabled() ?? false;
  }
  showThinkingEnabled(): boolean {
    return this.handle?.getShowThinking() ?? true;
  }
  setShowThinking(value: boolean): void {
    this.handle?.setShowThinking(value);
  }

  /** The folder open in Theia — bound as the agent's working directory. */
  private async workspaceRoot(): Promise<string | undefined> {
    try {
      const roots = await this.workspaceService.roots;
      return roots[0]?.resource.path.toString() || undefined;
    } catch {
      return undefined;
    }
  }

  /** Run one import action in the editor and hand the counts back to the panel. */
  protected async importFromVSCode(
    kind: VscodeImportKind
  ): Promise<VscodeImportOutcome> {
    try {
      const outcome = await this.commands.executeCommand<VscodeImportOutcome>(
        VSCODE_IMPORT_COMMANDS[kind],
        { notify: false }
      );
      if (outcome) {
        return outcome;
      }
    } catch (err) {
      return {
        kind,
        found: true,
        cancelled: false,
        total: 0,
        applied: 0,
        skipped: 0,
        unavailable: [],
        error: (err as Error).message,
      };
    }
    return {
      kind,
      found: true,
      cancelled: false,
      total: 0,
      applied: 0,
      skipped: 0,
      unavailable: [],
      error: 'The import action returned no result.',
    };
  }

  @postConstruct()
  protected init(): void {
    this.id = UndisclosedAgentWidget.ID;
    this.title.label = UndisclosedAgentWidget.LABEL;
    this.title.caption = UndisclosedAgentWidget.LABEL;
    this.title.iconClass = 'codicon codicon-hubot';
    this.title.closable = true;
    this.addClass('undisclosed-agent-widget');
    this.node.style.height = '100%';

    this.host = document.createElement('div');
    this.host.style.height = '100%';
    this.host.style.minHeight = '0';
    this.host.style.overflow = 'hidden';
    this.node.appendChild(this.host);
    // NOTE: the first-launch welcome is rendered by the bundle's own empty
    // state (AgentEmbedPanel), not a Theia-side overlay — a widget overlay
    // superimposed on the live conversation and its chips restarted the run.

    // The folder open in the editor can change AFTER the panel is mounted (the
    // user picks a folder via File → Open, or switches folders). Theia updates
    // the workspace in place — the panel would otherwise keep the root it read
    // at mount (often none) and stay stuck on "No active workspace folder".
    // Push the new root into the bundle so it re-binds the folder's space and
    // activates a conversation. Registered ONCE here (not in mount(), which
    // re-runs on every re-attach) so the listeners can't accumulate; the
    // handler no-ops until the bundle has mounted. Both events matter:
    // onWorkspaceChanged covers roots added/removed, onWorkspaceLocationChanged
    // covers opening a different workspace/folder. Disposed with the widget.
    this.toDispose.push(
      this.workspaceService.onWorkspaceChanged(
        () => void this.pushWorkspaceRoot()
      )
    );
    this.toDispose.push(
      this.workspaceService.onWorkspaceLocationChanged(
        () => void this.pushWorkspaceRoot()
      )
    );
  }

  /** Re-bind the panel to the folder currently open in the editor. */
  private async pushWorkspaceRoot(): Promise<void> {
    try {
      this.handle?.setWorkspaceRoot(await this.workspaceRoot());
    } catch (err) {
      console.warn('[undisclosed-agent] workspace root sync failed', err);
    }
  }

  protected override onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    void this.mount();
  }

  protected override onBeforeDetach(msg: Message): void {
    this.handle?.unmount();
    this.handle = undefined;
    super.onBeforeDetach(msg);
  }

  protected override onCloseRequest(msg: Message): void {
    this.handle?.unmount();
    this.handle = undefined;
    this.pendingComposerText = undefined;
    this.pendingComposerSelection = undefined;
    super.onCloseRequest(msg);
  }


  private async mount(): Promise<void> {
    if (this.handle) return;
    try {
      const [mountAgentPanel, workspaceRoot] = await Promise.all([
        loadAgentBundle(),
        this.workspaceRoot(),
      ]);
      this.handle = mountAgentPanel(this.host, {
        baseUrl: BRAIN_BASE_URL,
        // Cloud-proxy calls (/api) go to the Theia BACKEND server, which forwards
        // them to the Undisclosed proxy. Must be the backend origin — NOT
        // window.location.origin, which is `file://` in the packaged Electron app.
        proxyBaseUrl: serverUrl('').replace(/\/$/, ''),
        workspaceRoot,
        token: 'local-session-token',
        userId: 0,
        email: 'local@undisclosed.local',
        // Host bridge: the agent trace's clickable filenames open in Theia's
        // editor. electronAPI/ipcRenderer are null (web host); only openFile
        // is wired.
        host: {
          electronAPI: null,
          ipcRenderer: null,
          openFile: (path: string) => this.openFileInEditor(path),
          readFileAsDataUrl: (path: string) => this.readFileAsDataUrl(path),
          openSkillFolder: (name: string) => this.openSkillFolder(name),
          // Live editor-context sync: the agent learns which file the user is
          // looking at (and the selection) with zero shell calls.
          getActiveEditor: () => this.activeEditorInfo(),
          onActiveEditorChanged: (cb: (info: ActiveEditorInfo | null) => void) => {
            const sub = this.editorManager.onActiveEditorChanged(() =>
              cb(this.activeEditorInfo())
            );
            return () => sub.dispose();
          },
          // The editor's ACTIVE color theme IS the surface the panel renders on
          // (theme.css remaps --ds-* to --theia-*), so it is the authoritative
          // answer to "is this dark?". Without it the panel trusted its stored
          // appearance and shipped dark-fill logos onto a dark editor.
          getTheme: () => this.hostThemeInfo(),
          onThemeChanged: (
            cb: (theme: { id?: string; type: 'light' | 'dark'; label?: string }) => void
          ) => {
            const sub = this.themeService.onDidColorThemeChange(() =>
              cb(this.hostThemeInfo())
            );
            return () => sub.dispose();
          },
          importFromVSCode: (kind) => this.importFromVSCode(kind),
          getLocalDataFolders: () => this.localData.folders(),
          openLocalDataFolder: (id) => this.localData.open(id),
        },
      });
      // the workspace can finish opening while the bundle is still loading;
      // events fired in that window were dropped because handle was unset
      void this.pushWorkspaceRoot();
      if (this.pendingComposerText !== undefined) {
        const pending = this.pendingComposerText;
        this.pendingComposerText = undefined;
        this.handle.setComposerText(pending);
      }
      if (this.pendingComposerSelection !== undefined) {
        const pending = this.pendingComposerSelection;
        this.pendingComposerSelection = undefined;
        this.handle.setComposerSelection(pending);
      }
    } catch (err) {
      this.host.textContent = `Failed to load the Undisclosed agent: ${
        (err as Error).message
      }`;
    }
  }
}
