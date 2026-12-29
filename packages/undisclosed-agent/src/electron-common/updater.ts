// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

// Contract shared by the renderer preload bridge and the Electron main process.
// Both bundles import this, so the channel names and the payload shape cannot
// drift apart.

/** Main -> renderer: the current updater state changed. */
export const UPDATER_STATE_CHANNEL = 'undisclosed:updater-state';
/** Renderer -> main (invoke): read the current updater state. */
export const UPDATER_GET_CHANNEL = 'undisclosed:updater-get';
/** Renderer -> main: run an updater command. */
export const UPDATER_COMMAND_CHANNEL = 'undisclosed:updater-command';
/** `window` key the preload bridge is exposed under. */
export const UPDATER_BRIDGE_KEY = 'undisclosedUpdater';

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'installing'
  | 'error';

export type UpdaterCommand = 'check' | 'download' | 'install';

export interface UpdaterState {
  status: UpdaterStatus;
  currentVersion: string;
  latestVersion?: string;
  /** Download progress, 0-100, while status is 'downloading'. */
  progress?: number;
  /** Short reason shown in the button tooltip when status is 'error'. */
  message?: string;
  /** False in dev builds and anywhere the updater cannot install. */
  supported: boolean;
}

export function isUpdaterCommand(value: unknown): value is UpdaterCommand {
  return value === 'check' || value === 'download' || value === 'install';
}
