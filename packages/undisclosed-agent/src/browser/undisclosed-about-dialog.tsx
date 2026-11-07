// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import * as React from 'react';
import { inject, injectable } from '@theia/core/shared/inversify';
import {
  ABOUT_CONTENT_CLASS,
  AboutDialog,
  AboutDialogProps,
} from '@theia/core/lib/browser/about-dialog';
import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
import {
  LocalDataFolder,
  LocalDataFolderId,
  LocalDataService,
} from './undisclosed-local-data';

/**
 * Help > About, extended with the local folders behind the "your data stays on
 * this machine" claim: the user can open each one and check for themselves.
 */
@injectable()
export class UndisclosedAboutDialog extends AboutDialog {
  @inject(LocalDataService) protected readonly localData!: LocalDataService;

  protected folders: LocalDataFolder[] = [];
  protected opened: LocalDataFolderId | undefined;

  constructor(@inject(AboutDialogProps) props: AboutDialogProps) {
    super(props);
  }

  protected override init(): void {
    super.init();
    void this.localData
      .folders()
      .then((folders) => {
        this.folders = folders;
        this.update();
      })
      .catch((err) => {
        console.warn('[undisclosed-agent] could not resolve local folders', err);
      });
  }

  protected override render(): React.ReactNode {
    return (
      <div className={ABOUT_CONTENT_CLASS} style={{ whiteSpace: 'normal' }}>
        {this.renderIntro()}
        {this.renderHeader()}
        {this.renderLocalData()}
        {this.renderExtensions()}
      </div>
    );
  }

  protected override renderExtensions(): React.ReactNode {
    //stock dialog prints an empty extensions heading in a fresh install
    if (!this.extensionsInfos.length) {
      return undefined;
    }
    return super.renderExtensions();
  }

  protected renderIntro(): React.ReactNode {
    const appName =
      FrontendApplicationConfigProvider.get().applicationName ?? 'Undisclosed';
    return (
      <div className="undisclosed-about-hero">
        <div className="undisclosed-about-mark" aria-hidden>
          {appName.slice(0, 1).toUpperCase()}
        </div>
        <div className="undisclosed-about-hero-text">
          <div className="undisclosed-about-app">{appName}</div>
          <p className="undisclosed-about-tagline">
            An editor-first AI workspace that keeps your work on this machine.
          </p>
        </div>
      </div>
    );
  }

  protected renderLocalData(): React.ReactNode {
    if (!this.folders.length) {
      return undefined;
    }
    return (
      <div className="undisclosed-about-local">
        <h3>Local data</h3>
        <p className="undisclosed-about-note">
          Chats, memory, and project files are written to your home folder. Open
          any of them to see for yourself.
        </p>
        <ul className="undisclosed-about-paths">
          {this.folders.map((folder) => (
            <li key={folder.id}>
              <button
                type="button"
                className="undisclosed-about-row"
                title={`${folder.description} Opens ${folder.path}`}
                aria-label={`Open the ${folder.label} folder: ${folder.path}`}
                onClick={() => void this.openFolder(folder.id)}
              >
                <span className="undisclosed-about-path">
                  <span className="undisclosed-about-path-label">
                    {folder.label}
                  </span>
                  <code className="undisclosed-about-path-value">
                    {folder.displayPath}
                  </code>
                </span>
                <span className="undisclosed-about-action">
                  {this.opened === folder.id ? 'Opened' : 'Open'}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  protected async openFolder(id: LocalDataFolderId): Promise<void> {
    this.opened = id;
    this.update();
    try {
      await this.localData.open(id);
    } finally {
      //the OS is in front now, so the label can reset
      setTimeout(() => {
        if (this.opened === id && !this.isDisposed) {
          this.opened = undefined;
          this.update();
        }
      }, 1500);
    }
  }
}
