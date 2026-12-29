// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import { injectable } from '@theia/core/shared/inversify';
import {
  ElectronMainApplication,
  ElectronMainApplicationContribution,
} from '@theia/core/lib/electron-main/electron-main-application';
import { OPEN_PATH_CHANNEL } from '../electron-common/system-open';

interface SystemOpenElectron {
  ipcMain: {
    handle(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => unknown
    ): void;
  };
  shell: {
    // resolves with an error message, empty on success
    openPath(path: string): Promise<string>;
  };
}

@injectable()
export class SystemOpenContribution
  implements ElectronMainApplicationContribution {
  onStart(_application: ElectronMainApplication): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as SystemOpenElectron;
    electron.ipcMain.handle(OPEN_PATH_CHANNEL, (_event, raw) => {
      if (typeof raw !== 'string' || !raw) {
        return Promise.resolve('invalid path');
      }
      return electron.shell.openPath(raw);
    });
  }
}
