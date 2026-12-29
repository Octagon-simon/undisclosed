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
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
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

interface UpdaterBridge {
  getState(): Promise<UpdaterState>;
  sendCommand(command: UpdaterCommand): void;
  onState(listener: (state: UpdaterState) => void): () => void;
}

interface UpdateButtonView {
  visible: boolean;
  label: string;
  tooltip: string;
  disabled: boolean;
  status: string;
}

@injectable()
export class UndisclosedTitleBarContribution
  implements FrontendApplicationContribution
{
  @inject(WindowTitleService)
  protected readonly windowTitleService!: WindowTitleService;

  protected titleLabel: HTMLElement | undefined;
  protected updateButton: HTMLButtonElement | undefined;
  protected updaterState: UpdaterState | undefined;

  onStart(): void {
    if (!this.isElectronMac()) {
      return;
    }
    this.injectStyles();
    this.createBar();
    // Keep the strip in sync with the editor/folder title ("file - workspace").
    this.windowTitleService.onDidChangeTitle((title) => {
      if (this.titleLabel) {
        this.titleLabel.textContent = title || this.fallbackTitle();
        this.positionUpdateButton();
      }
    });
    this.connectUpdater();
  }

  protected isElectronMac(): boolean {
    if (!isOSX || typeof window === 'undefined') {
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

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'undisclosed-titlebar-update';
    button.hidden = true;
    button.addEventListener('click', () => this.onUpdateClick());

    const right = document.createElement('div');
    right.className = 'undisclosed-titlebar-spacer';

    center.append(label, button);
    bar.append(left, center, right);
    document.body.appendChild(bar);
    document.documentElement.classList.add('undisclosed-custom-titlebar');
    this.titleLabel = label;
    this.updateButton = button;
    this.renderUpdater();
    this.positionUpdateButton();
    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => this.positionUpdateButton()).observe(label);
    } else {
      window.addEventListener('resize', () => this.positionUpdateButton());
    }
  }

  // keep the title centered and anchor the button just past the title text
  protected positionUpdateButton(): void {
    const bar = document.getElementById(TITLEBAR_ID);
    const label = this.titleLabel;
    if (!bar || !label) {
      return;
    }
    const half = Math.round(label.getBoundingClientRect().width / 2);
    bar.style.setProperty('--undisclosed-title-offset', `${half}px`);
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

  protected onUpdateClick(): void {
    const bridge = this.updaterBridge();
    const state = this.updaterState;
    if (!bridge || !state) {
      return;
    }
    if (state.status === 'available') {
      bridge.sendCommand('download');
    } else if (state.status === 'ready') {
      bridge.sendCommand('install');
    } else if (
      state.status !== 'checking' &&
      state.status !== 'downloading' &&
      state.status !== 'installing'
    ) {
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
    button.textContent = view.label;
    button.title = view.tooltip;
    button.setAttribute('aria-label', view.tooltip || view.label);
    button.dataset.status = view.status;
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
          label: 'Update',
          tooltip: `You are on v${state.currentVersion}. Click to check for updates.`,
          disabled: false,
          status: 'idle',
        };
      case 'up-to-date':
      default:
        return {
          visible: true,
          label: 'Up to date',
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

      #${TITLEBAR_ID} .undisclosed-titlebar-update {
        -webkit-app-region: no-drag;
        position: absolute;
        top: 50%;
        left: calc(50% + var(--undisclosed-title-offset, 0px) + 8px);
        transform: translateY(-50%);
        max-width: calc(50% - var(--undisclosed-title-offset, 0px) - 8px + var(--undisclosed-titlebar-side));
        box-sizing: border-box;
        height: 22px;
        padding: 0 10px;
        border-radius: 999px;
        border: 1px solid var(--theia-panel-border, rgba(128, 128, 128, 0.35));
        background: transparent;
        color: inherit;
        font: inherit;
        font-size: var(--theia-ui-font-size0, 12px);
        line-height: 1;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        cursor: pointer;
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update:hover:not(:disabled) {
        background: var(--theia-toolbar-hoverBackground, rgba(90, 93, 94, 0.31));
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update:focus-visible {
        outline: 1px solid var(--theia-focusBorder, #007fd4);
        outline-offset: 1px;
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update:disabled {
        opacity: 0.75;
        cursor: default;
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update[data-status='available'],
      #${TITLEBAR_ID} .undisclosed-titlebar-update[data-status='ready'] {
        border-color: transparent;
        background: var(--theia-button-background, #0e639c);
        color: var(--theia-button-foreground, #ffffff);
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update[data-status='available']:hover,
      #${TITLEBAR_ID} .undisclosed-titlebar-update[data-status='ready']:hover {
        background: var(--theia-button-hoverBackground, #1177bb);
      }

      #${TITLEBAR_ID} .undisclosed-titlebar-update[data-status='error'] {
        border-color: var(--theia-errorForeground, #f48771);
        color: var(--theia-errorForeground, #f48771);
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
