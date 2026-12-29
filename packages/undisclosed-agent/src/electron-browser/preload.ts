// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

// Preload bridges. The generated frontend preload (src-gen/frontend/preload.js)
// calls preload() from here because this package declares `preload` in its
// theiaExtensions entry.
//
// Only the calls the panel and title bar need are exposed. ipcRenderer itself
// never reaches the page.

import {
  ATTENTION_CLEAR_CHANNEL,
  ATTENTION_REQUEST_CHANNEL,
  AgentAttentionRequest,
} from '../electron-common/attention';
import {
  UPDATER_BRIDGE_KEY,
  UPDATER_COMMAND_CHANNEL,
  UPDATER_GET_CHANNEL,
  UPDATER_STATE_CHANNEL,
  UpdaterCommand,
  UpdaterState,
} from '../electron-common/updater';
import {
  OPEN_PATH_BRIDGE_KEY,
  OPEN_PATH_CHANNEL,
} from '../electron-common/system-open';

interface PreloadElectron {
  contextBridge: { exposeInMainWorld(key: string, api: unknown): void };
  ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => void
    ): void;
    removeListener(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => void
    ): void;
  };
}

// kept dynamic so the bundler never resolves electron at build time
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron') as PreloadElectron;

export const ATTENTION_BRIDGE_KEY = 'undisclosedAttention';

export function preload(): void {
  contextBridge.exposeInMainWorld(ATTENTION_BRIDGE_KEY, {
    request(request: AgentAttentionRequest): void {
      ipcRenderer.send(ATTENTION_REQUEST_CHANNEL, request);
    },
    clear(id: string): void {
      ipcRenderer.send(ATTENTION_CLEAR_CHANNEL, id);
    },
  });
  contextBridge.exposeInMainWorld(UPDATER_BRIDGE_KEY, {
    getState(): Promise<UpdaterState> {
      return ipcRenderer.invoke(UPDATER_GET_CHANNEL) as Promise<UpdaterState>;
    },
    sendCommand(command: UpdaterCommand): void {
      ipcRenderer.send(UPDATER_COMMAND_CHANNEL, command);
    },
    onState(listener: (state: UpdaterState) => void): () => void {
      const handler = (_event: unknown, state: unknown): void => {
        listener(state as UpdaterState);
      };
      ipcRenderer.on(UPDATER_STATE_CHANNEL, handler);
      return () => ipcRenderer.removeListener(UPDATER_STATE_CHANNEL, handler);
    },
  });
  contextBridge.exposeInMainWorld(OPEN_PATH_BRIDGE_KEY, {
    openPath(path: string): Promise<string> {
      return ipcRenderer.invoke(OPEN_PATH_CHANNEL, path) as Promise<string>;
    },
  });
}
