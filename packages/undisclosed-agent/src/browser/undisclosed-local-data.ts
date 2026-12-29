// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import { inject, injectable } from '@theia/core/shared/inversify';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { WindowService } from '@theia/core/lib/browser/window/window-service';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { FileService } from '@theia/filesystem/lib/browser/file-service';
import URI from '@theia/core/lib/common/uri';
import { OPEN_PATH_BRIDGE_KEY } from '../electron-common/system-open';

export type LocalDataFolderId =
  | 'memory'
  | 'chats'
  | 'workspace'
  | 'skills'
  | 'logs'
  | 'root';

export interface LocalDataFolder {
  id: LocalDataFolderId;
  label: string;
  description: string;
  /** Absolute path on disk. */
  path: string;
  /** Same path with the home directory collapsed to `~`, for display. */
  displayPath: string;
}

//must match the brain's on-disk layout (brain/app/memory/paths.py, chat_history_controller.py)
const FOLDERS: {
  id: LocalDataFolderId;
  label: string;
  description: string;
  segments: string[];
}[] = [
  {
    id: 'memory',
    label: 'Memory',
    description: 'What the agent remembers about you and your projects.',
    segments: ['memory'],
  },
  {
    id: 'chats',
    label: 'Chats',
    description: 'Every conversation, one folder per chat.',
    segments: ['turns'],
  },
  {
    id: 'workspace',
    label: 'Workspace',
    description: 'The folder agents run commands and write files in.',
    segments: ['workspace'],
  },
  {
    id: 'skills',
    label: 'Skills',
    description: 'Skills installed on this machine, available to the agent.',
    segments: ['skills'],
  },
  {
    id: 'logs',
    label: 'Logs',
    description: 'Local logs for troubleshooting.',
    segments: ['logs'],
  },
  {
    id: 'root',
    label: 'All app data',
    description: 'Everything Undisclosed stores on this machine.',
    segments: [],
  },
];

/**
 * Resolves where Undisclosed keeps its local data and opens those folders in
 * the OS file manager, so the "your data stays local" claim is verifiable.
 */
@injectable()
export class LocalDataService {
  @inject(EnvVariablesServer) protected readonly envVariables!: EnvVariablesServer;
  @inject(FileService) protected readonly fileService!: FileService;
  @inject(WindowService) protected readonly windowService!: WindowService;

  protected cached: LocalDataFolder[] | undefined;

  async folders(): Promise<LocalDataFolder[]> {
    if (!this.cached) {
      const homeUri = new URI(await this.envVariables.getHomeDirUri());
      const root = await this.resolveRoot(homeUri);
      const homePath = homeUri.path.toString();
      this.cached = FOLDERS.map(({ id, label, description, segments }) => {
        const uri = segments.length ? root.resolve(segments.join('/')) : root;
        const path = FileUri.fsPath(uri);
        return {
          id,
          label,
          description,
          path,
          displayPath:
            homePath &&
            (path === homePath || path.startsWith(`${homePath}/`))
              ? `~${path.slice(homePath.length)}`
              : path,
        };
      });
    }
    return this.cached;
  }

  /** Opens the folder in the OS file manager, creating it when missing. */
  async open(id: LocalDataFolderId): Promise<void> {
    const folder = (await this.folders()).find((f) => f.id === id);
    if (!folder) {
      return;
    }
    const uri = FileUri.create(folder.path);
    try {
      if (!(await this.fileService.exists(uri))) {
        await this.fileService.createFolder(uri, { fromUserGesture: false });
      }
    } catch (err) {
      console.warn(`[undisclosed-agent] could not create ${folder.path}`, err);
    }
    const bridge = (
      window as unknown as Record<
        string,
        { openPath?(path: string): Promise<string> } | undefined
      >
    )[OPEN_PATH_BRIDGE_KEY];
    if (bridge?.openPath) {
      const error = await bridge.openPath(folder.path);
      if (!error) {
        return;
      }
      console.warn(`[undisclosed-agent] could not open ${folder.path}`, error);
    }
    this.windowService.openNewWindow(uri.toString(), { external: true });
  }

  /**
   * `~/.undisclosed`, unless a pre-rebrand `~/eigent` install is the one that
   * still holds the data: same preference as the brain's get_storage_root().
   */
  protected async resolveRoot(homeUri: URI): Promise<URI> {
    const preferred = homeUri.resolve('.undisclosed');
    if (await this.exists(preferred)) {
      return preferred;
    }
    const legacy = homeUri.resolve('eigent');
    if (await this.exists(legacy)) {
      return legacy;
    }
    return preferred;
  }

  protected async exists(uri: URI): Promise<boolean> {
    try {
      return await this.fileService.exists(uri);
    } catch {
      return false;
    }
  }
}
