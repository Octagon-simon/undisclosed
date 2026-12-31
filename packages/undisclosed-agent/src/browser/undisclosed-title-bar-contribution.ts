// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji
//
// Custom macOS title bar.
//
// Why this exists: macOS 26 "Tahoe" left-aligns the OS window title by default
// (there is no AppKit switch to re-center it). Theia only ever uses the NATIVE
// macOS title bar — its centered `CustomTitleWidget` path is gated to
// Windows/Linux (see `ElectronMenuContribution.getTitleBarStyle` and
// `FrontendConfigProvider`), and the Electron main hard-returns `native` on OSX.
// So on Tahoe our title ("research.md - eigent-theia") drifted to the far left,
// right of the traffic lights.
//
// We can't re-center the stock title, so we replace the CONTENT of the title bar
// area while keeping the native traffic lights:
//   1. The Electron window is created with `titleBarStyle: "hiddenInset"`
//      (`apps/desktop/package.json` -> theia.frontend.config.electron.windowOptions).
//      That keeps the native close/min/max "traffic lights" but hides the native
//      title TEXT and makes the whole bar part of the web content.
//   2. This contribution paints a drag-region strip across the top with the title
//      re-centered, and pushes the Theia shell down by the strip height so the
//      activity bar / editor never sit under the traffic lights.
//
// Gated to Electron + macOS: on Windows/Linux Theia already draws its own
// centered custom title bar (with its own window controls), and in the browser
// there is no OS chrome to replace.

import { inject, injectable } from '@theia/core/shared/inversify';
import {
  CommonMenus,
  FrontendApplication,
  FrontendApplicationContribution,
} from '@theia/core/lib/browser';
import {
  Command,
  CommandContribution,
  CommandRegistry,
  MenuContribution,
  MenuModelRegistry,
} from '@theia/core/lib/common';
import { isOSX } from '@theia/core/lib/common/os';
import { WindowTitleService } from '@theia/core/lib/browser/window/window-title-service';
import {
  UPDATER_BRIDGE_KEY,
  UpdaterCommand,
  UpdaterState,
} from '../electron-common/updater';

/** DOM id of the strip, also used to detect a stale bar across reloads. */
const TITLEBAR_ID = 'undisclosed-titlebar';
/** DOM id of the injected stylesheet (injected at most once). */
const STYLE_ID = 'undisclosed-titlebar-style';
/**
 * Strip height in px. Kept equal to the native macOS title bar height (~28px) so
 * Electron's default `hiddenInset` traffic-light position lines up exactly. If
 * you want a taller bar, bump this AND set an explicit `trafficLightPosition` in
 * the window options to re-center the lights.
 */
const TITLEBAR_HEIGHT = 36;
/** Retry getState() while the main process is still registering its handler. */
const STATE_RETRIES = 4;
const STATE_RETRY_MS = 500;

const CHECK_FOR_UPDATES = Command.toDefaultLocalizedCommand({
  id: 'undisclosed.checkForUpdates',
  label: 'Check for Updates',
});

interface UpdaterBridge {
  getState(): Promise<UpdaterState>;
  sendCommand(command: UpdaterCommand): void;
  onState(listener: (state: UpdaterState) => void): () => void;
}

interface UpdateButtonView {
  visible: boolean;
  label: string;
  icon?: string;
  tooltip: string;
  disabled: boolean;
  status: string;
}

@injectable()
export class UndisclosedTitleBarContribution
  implements
    FrontendApplicationContribution,
    CommandContribution,
    MenuContribution
{
  @inject(WindowTitleService)
  protected readonly windowTitleService!: WindowTitleService;

  protected titleLabel: HTMLElement | undefined;
  protected updateButton: HTMLButtonElement | undefined;
  protected updaterState: UpdaterState | undefined;
  protected userChecked = false;

  onStart(app: FrontendApplication): void {
    if (!this.isElectronDesktop()) {
      return;
    }
    this.injectStyles();
    if (isOSX) {
      this.createBar();
      // Keep the strip in sync with the editor/folder title ("file - workspace").
      this.windowTitleService.onDidChangeTitle((title) => {
        if (this.titleLabel) {
          this.titleLabel.textContent = title || this.fallbackTitle();
        }
      });
    } else {
      this.createPlatformButton(app.shell.topPanel.node);
    }
    this.connectUpdater();
  }

  protected isElectronDesktop(): boolean {
    if (typeof window === 'undefined') {
      return false;
    }
    // Theia opens "secondary windows" (moved editors) as separate documents
    // (`secondary-window.html`) backed by ordinary FRAMED windows with their own
    // native title bar. Skip them so we don't stack a second strip on top.
    if (window.location.pathname.endsWith('secondary-window.html')) {
      return false;
    }
    return !!(window as unknown as { electronTheiaCore?: unknown })
      .electronTheiaCore;
  }

  protected fallbackTitle(): string {
    return document.title || '';
  }

  protected createBar(): void {
    // Drop any bar left over from a previous render (e.g. hot reload / reload).
    document.getElementById(TITLEBAR_ID)?.remove();

    const bar = document.createElement('div');
    bar.id = TITLEBAR_ID;
    bar.setAttribute('role', 'banner');

    // Equal left/right spacers keep the centered title in the WINDOW (not just
    // in the leftover space) and stop it sliding under the traffic lights.
    const left = document.createElement('div');
    left.className = 'undisclosed-titlebar-spacer';

    const center = document.createElement('div');
    center.className = 'undisclosed-titlebar-center';

    const label = document.createElement('div');
    label.className = 'undisclosed-titlebar-label';
    label.textContent = this.windowTitleService.title || this.fallbackTitle();

    const button = this.createUpdateButton();

    const right = document.createElement('div');
    right.className = 'undisclosed-titlebar-spacer';

    center.append(label);
    bar.append(left, center, right, button);
    document.body.appendChild(bar);
    document.documentElement.classList.add('undisclosed-custom-titlebar');
    this.titleLabel = label;
    this.updateButton = button;
    this.renderUpdater();
  }

  protected createUpdateButton(): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'undisclosed-update-button';
    button.hidden = true;
    button.addEventListener('click', () => this.onUpdateClick());
    return button;
  }

  protected createPlatformButton(topPanel: HTMLElement): void {
    const button = this.createUpdateButton();
    topPanel.appendChild(button);
    this.updateButton = button;
    this.renderUpdater();
  }

  protected updaterBridge(): UpdaterBridge | undefined {
    return (window as unknown as Record<string, UpdaterBridge | undefined>)[
      UPDATER_BRIDGE_KEY
    ];
  }

  protected connectUpdater(): void {
    const bridge = this.updaterBridge();
    if (!bridge) {
      return;
    }
    bridge.onState((state) => {
      this.applyUpdaterState(state);
    });
    const load = (attempt: number): void => {
      void bridge
        .getState()
        .then((state) => this.applyUpdaterState(state))
        .catch(() => {
          if (attempt < STATE_RETRIES) {
            setTimeout(() => load(attempt + 1), STATE_RETRY_MS);
          }
        });
    };
    load(0);
  }

  protected applyUpdaterState(state: UpdaterState): void {
    this.updaterState = state;
    this.renderUpdater();
  }

  registerCommands(registry: CommandRegistry): void {
    registry.registerCommand(CHECK_FOR_UPDATES, {
      execute: () => this.onUpdateClick(),
    });
  }

  registerMenus(menus: MenuModelRegistry): void {
    if (!this.isElectronDesktop()) {
      return;
    }
    menus.registerMenuAction(CommonMenus.HELP, {
      commandId: CHECK_FOR_UPDATES.id,
      order: '8',
    });
  }

  protected onUpdateClick(): void {
    const bridge = this.updaterBridge();
    if (!bridge) {
      return;
    }
    const state = this.updaterState;
    if (state?.status === 'available') {
      bridge.sendCommand('download');
    } else if (state?.status === 'ready') {
      bridge.sendCommand('install');
    } else if (
      state?.status !== 'checking' &&
      state?.status !== 'downloading' &&
      state?.status !== 'installing'
    ) {
      this.userChecked = true;
      bridge.sendCommand('check');
    }
  }

  protected renderUpdater(): void {
    const button = this.updateButton;
    if (!button) {
      return;
    }
    const view = this.updateButtonView();
    button.hidden = !view.visible;
    button.disabled = view.disabled;
    button.title = view.tooltip;
    button.setAttribute('aria-label', view.tooltip || view.label);
    button.dataset.status = view.status;
    button.replaceChildren();
    if (view.icon) {
      const icon = document.createElement('span');
      icon.className = `codicon ${view.icon}`;
      icon.setAttribute('aria-hidden', 'true');
      button.appendChild(icon);
    }
    const label = document.createElement('span');
    label.className = 'undisclosed-update-label';
    label.textContent = view.label;
    button.appendChild(label);
  }

  protected updateButtonView(): UpdateButtonView {
    const state = this.updaterState;
    if (!state || !state.supported) {
      return {
        visible: false,
        label: '',
        tooltip: '',
        disabled: true,
        status: 'hidden',
      };
    }
    const version = state.latestVersion ? `v${state.latestVersion}` : '';
    switch (state.status) {
      case 'checking':
        return {
          visible: true,
          label: 'Checking…',
          tooltip: 'Checking for updates',
          disabled: true,
          status: 'checking',
        };
      case 'available':
        return {
          visible: true,
          label: version ? `Update to ${version}` : 'Update',
          tooltip: `Download Undisclosed ${version} and install it in place`,
          disabled: false,
          status: 'available',
        };
      case 'downloading':
        return {
          visible: true,
          label: `Updating ${state.progress ?? 0}%`,
          tooltip: `Downloading Undisclosed ${version}`,
          disabled: true,
          status: 'downloading',
        };
      case 'ready':
        return {
          visible: true,
          label: 'Restart to update',
          tooltip: `Restart Undisclosed to finish installing ${version}`,
          disabled: false,
          status: 'ready',
        };
      case 'installing':
        return {
          visible: true,
          label: 'Restarting…',
          tooltip: 'Restarting Undisclosed to install the update',
          disabled: true,
          status: 'installing',
        };
      case 'error':
        return {
          visible: true,
          label: 'Update failed',
          tooltip: state.message || 'Could not check for updates',
          disabled: false,
          status: 'error',
        };
      case 'idle':
        return {
          visible: true,
          label: 'Check for updates',
          icon: 'codicon-refresh',
          tooltip: `You are on v${state.currentVersion}. Click to check for updates.`,
          disabled: false,
          status: 'idle',
        };
      case 'up-to-date':
        if (!this.userChecked) {
          return {
            visible: true,
            label: 'Check for updates',
            icon: 'codicon-refresh',
            tooltip: `You are on v${state.currentVersion}. Click to check for updates.`,
            disabled: false,
            status: 'idle',
          };
        }
        return {
          visible: true,
          label: 'Up to date',
          icon: 'codicon-check',
          tooltip: `Undisclosed v${state.currentVersion} is up to date. Click to check again.`,
          disabled: false,
          status: 'up-to-date',
        };
      default:
        return {
          visible: true,
          label: 'Up to date',
          icon: 'codicon-check',
          tooltip: `Undisclosed v${state.currentVersion} is up to date. Click to check again.`,
          disabled: false,
          status: 'up-to-date',
        };
    }
  }

  protected injectStyles(): void {
    if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) {
      return;
    }
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      :root {
        --undisclosed-titlebar-height: ${TITLEBAR_HEIGHT}px;
      }

      #${TITLEBAR_ID} {
        --undisclosed-titlebar-side: 78px;
        position: fixed;
        top: 0;
        left: 0;
        right: 0;
        height: var(--undisclosed-titlebar-height);
        z-index: 4000;
        display: flex;
        align-items: center;
        box-sizing: border-box;
        /* Whole strip drags the window, like the native title bar. */
        -webkit-app-region: drag;
        -webkit-user-select: none;
        user-select: none;
        /* Dark glassy look: a translucent wash of the activity-bar (left rail)
           colour, blurred so whatever sits behind reads through. The first
           background is the opaque fallback for engines without color-mix;
           the second overrides it with an alpha-blended, theme-aware tint. */
        background: var(--theia-activityBar-background, #1e1e1e);
        background: color-mix(in srgb,
          var(--theia-activityBar-background, #1e1e1e) 70%, transparent);
        -webkit-backdrop-filter: saturate(180%) blur(24px);
        backdrop-filter: saturate(180%) blur(24px);
        color: var(--theia-titleBar-activeForeground, var(--theia-foreground, #cccccc));
        /* border-bottom: 1px solid var(--theia-titleBar-border,
           var(--theia-panel-border, rgba(128, 128, 128, 0.35))); */
        /* Faint top highlight: reads as a light "glass" edge in both themes. */
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.06);
        font-family: var(--theia-ui-font-family);
        font-size: var(--theia-ui-font-size1, 13px);
        line-height: 1;
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-spacer {
        flex: 0 0 auto;
        width: var(--undisclosed-titlebar-side);
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-center {
        position: relative;
        flex: 1 1 auto;
        min-width: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-label {
        flex: 0 1 auto;
        min-width: 0;
        padding: 0 4px;
        text-align: center;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }

      .undisclosed-update-button {
        -webkit-app-region: no-drag;
        position: absolute;
        top: 4px;
        right: 152px;
        z-index: 1001;
        box-sizing: border-box;
        height: 24px;
        max-width: calc(50% - 16px);
        padding: 0 10px;
        border-radius: 999px;
        border: 1px solid var(--theia-panel-border, rgba(128, 128, 128, 0.35));
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: var(--theia-ui-font-size0, 12px);
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
      }

      .undisclosed-update-button[hidden] {
        display: none;
      }

      .undisclosed-update-button .codicon {
        flex: 0 0 auto;
        font-size: 12px;
      }

      .undisclosed-update-button .undisclosed-update-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .undisclosed-update-button:hover:not(:disabled) {
        background: var(--theia-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
      }

      .undisclosed-update-button:focus-visible {
        outline: 1px solid var(--theia-focusBorder, #007fd4);
        outline-offset: 1px;
      }

      .undisclosed-update-button:disabled {
        opacity: 0.75;
        cursor: default;
      }

      .undisclosed-update-button[data-status='available'],
      .undisclosed-update-button[data-status='ready'] {
        border-color: transparent;
        background: var(--theia-button-background, #0e639c);
        color: var(--theia-button-foreground, #ffffff);
      }

      .undisclosed-update-button[data-status='available']:hover,
      .undisclosed-update-button[data-status='ready']:hover {
        background: var(--theia-button-hoverBackground, #1177bb);
      }

      .undisclosed-update-button[data-status='error'] {
        border-color: var(--theia-errorForeground, #f48771);
        color: var(--theia-errorForeground, #f48771);
      }

      html.undisclosed-custom-titlebar .undisclosed-update-button {
        top: 50%;
        right: 8px;
        z-index: auto;
        height: 22px;
        transform: translateY(-50%);
      }

      /* Reserve the strip at the top of the shell so the activity bar + editor
         start BELOW the native traffic lights instead of under them. */
      html.undisclosed-custom-titlebar .theia-ApplicationShell {
        top: var(--undisclosed-titlebar-height) !important;
        height: auto !important;
      }
    `;
    document.head.appendChild(style);
  }
}
