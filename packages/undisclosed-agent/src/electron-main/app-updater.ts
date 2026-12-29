// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

// In-app updater for the packaged desktop app.
//
// The release workflow attaches electron-builder update feeds (`latest-mac.yml`,
// `latest.yml`, `latest-linux.yml`) to the latest GitHub Release. The main
// process reads that feed, compares its version with the running app, downloads
// the matching installer and verifies its sha512. Install is per platform:
// macOS unpacks the zip and swaps the bundle after the app quits (ad-hoc signed
// builds cannot pass Squirrel's signature check), Windows runs the NSIS
// installer silently, Linux replaces its own AppImage.

import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as https from 'https';
import * as os from 'os';
import * as path from 'path';
import { injectable } from '@theia/core/shared/inversify';
import {
  ElectronMainApplication,
  ElectronMainApplicationContribution,
} from '@theia/core/lib/electron-main/electron-main-application';
import {
  UPDATER_COMMAND_CHANNEL,
  UPDATER_GET_CHANNEL,
  UPDATER_STATE_CHANNEL,
  UpdaterState,
  isUpdaterCommand,
} from '../electron-common/updater';

const RELEASE_OWNER = 'Octagon-simon';
const RELEASE_REPO = 'undisclosed';
const RELEASES_URL = `https://github.com/${RELEASE_OWNER}/${RELEASE_REPO}/releases`;
const API_URL = `https://api.github.com/repos/${RELEASE_OWNER}/${RELEASE_REPO}`;
const USER_AGENT = 'undisclosed-updater';
const CHECK_DELAY_MS = 4000;
const FEED_TIMEOUT_MS = 20000;
const DOWNLOAD_STALL_MS = 60000;
const MAX_REDIRECTS = 5;
const WAIT_FOR_EXIT_TRIES = 300;

export interface UpdaterFile {
  url: string;
  sha512: string;
  size?: number;
}

export interface UpdaterFeed {
  version: string;
  files: UpdaterFile[];
}

interface PendingUpdate {
  version: string;
  file: UpdaterFile;
  url: string;
}

interface UpdaterWindow {
  isDestroyed(): boolean;
  webContents: { send(channel: string, ...args: unknown[]): void };
}

interface UpdaterElectron {
  app: {
    isPackaged: boolean;
    getVersion(): string;
    getPath(name: string): string;
    quit(): void;
  };
  ipcMain: {
    handle(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => unknown
    ): void;
    on(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => void
    ): void;
  };
  BrowserWindow: { getAllWindows(): UpdaterWindow[] };
}

export function parseFeed(text: string): UpdaterFeed {
  let version = '';
  const files: UpdaterFile[] = [];
  let current: Partial<UpdaterFile> | undefined;
  let inFiles = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    if (!inFiles) {
      const match = line.match(/^version:\s*(\S+)\s*$/);
      if (match) {
        version = match[1];
      }
      if (/^files:\s*$/.test(line)) {
        inFiles = true;
      }
      continue;
    }
    if (!/^\s/.test(line)) {
      inFiles = false;
      current = undefined;
      continue;
    }
    const url = line.match(/^\s*-\s+url:\s*(\S+)\s*$/);
    if (url) {
      current = { url: url[1], sha512: '' };
      files.push(current as UpdaterFile);
      continue;
    }
    if (!current) {
      continue;
    }
    const sha = line.match(/^\s+sha512:\s*(\S+)\s*$/);
    if (sha) {
      current.sha512 = sha[1];
      continue;
    }
    const size = line.match(/^\s+size:\s*(\d+)\s*$/);
    if (size) {
      current.size = Number(size[1]);
    }
  }
  if (!version || files.length === 0) {
    throw new Error('the update feed could not be read');
  }
  return { version, files };
}

function comparePrerelease(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (!a) {
    return 1;
  }
  if (!b) {
    return -1;
  }
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === undefined) {
      return -1;
    }
    if (right[i] === undefined) {
      return 1;
    }
    if (left[i] === right[i]) {
      continue;
    }
    const leftNumber = /^\d+$/.test(left[i]);
    const rightNumber = /^\d+$/.test(right[i]);
    if (leftNumber && rightNumber) {
      return Number(left[i]) > Number(right[i]) ? 1 : -1;
    }
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const split = (value: string): { core: number[]; pre: string } => {
    const [core, ...pre] = value.replace(/^v/, '').split('-');
    const numbers = core.split('.').map((part) => Number.parseInt(part, 10) || 0);
    while (numbers.length < 3) {
      numbers.push(0);
    }
    return { core: numbers, pre: pre.join('-') };
  };
  const next = split(candidate);
  const mine = split(current);
  for (let i = 0; i < 3; i++) {
    if (next.core[i] !== mine.core[i]) {
      return next.core[i] > mine.core[i];
    }
  }
  return comparePrerelease(next.pre, mine.pre) > 0;
}

export function selectFile(
  files: UpdaterFile[],
  platform: NodeJS.Platform,
  arch: string
): UpdaterFile | undefined {
  if (platform === 'darwin') {
    const zips = files.filter((file) => file.url.endsWith('-mac.zip'));
    if (arch === 'arm64') {
      return zips.find((file) => file.url.includes('-arm64-'));
    }
    return zips.find((file) => !file.url.includes('-arm64-'));
  }
  if (platform === 'win32') {
    return files.find((file) => file.url.endsWith('.exe'));
  }
  if (platform === 'linux') {
    return files.find((file) => file.url.endsWith('.AppImage'));
  }
  return undefined;
}

function feedName(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return 'latest-mac.yml';
  }
  if (platform === 'win32') {
    return 'latest.yml';
  }
  return 'latest-linux.yml';
}

function getText(url: string, redirects = MAX_REDIRECTS): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': USER_AGENT } },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location && redirects > 0) {
          response.resume();
          getText(new URL(location, url).toString(), redirects - 1).then(
            resolve,
            reject
          );
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`HTTP ${status}`));
          return;
        }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve(body));
        response.on('error', reject);
      }
    );
    request.setTimeout(FEED_TIMEOUT_MS, () =>
      request.destroy(new Error('the update service did not answer'))
    );
    request.on('error', reject);
  });
}

function downloadFile(
  url: string,
  dest: string,
  onProgress: (ratio: number) => void,
  redirects = MAX_REDIRECTS
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': USER_AGENT } },
      (response) => {
        const status = response.statusCode ?? 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location && redirects > 0) {
          response.resume();
          downloadFile(
            new URL(location, url).toString(),
            dest,
            onProgress,
            redirects - 1
          ).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          response.resume();
          reject(new Error(`HTTP ${status}`));
          return;
        }
        const total = Number(response.headers['content-length'] ?? 0);
        let received = 0;
        const output = fs.createWriteStream(dest);
        const fail = (error: Error): void => {
          response.destroy();
          output.destroy();
          fs.promises.rm(dest, { force: true }).catch(() => undefined);
          reject(error);
        };
        response.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (total > 0) {
            onProgress(received / total);
          }
        });
        response.on('error', fail);
        output.on('error', fail);
        output.on('finish', () => resolve());
        response.pipe(output);
      }
    );
    request.setTimeout(DOWNLOAD_STALL_MS, () =>
      request.destroy(new Error('the download stalled'))
    );
    request.on('error', reject);
  });
}

function sha512Base64(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    const input = fs.createReadStream(file);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolve(hash.digest('base64')));
  });
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 1024 * 1024 }, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

function updaterLogPath(): string {
  return path.join(os.homedir(), '.undisclosed', 'updater.log');
}

function normalizeAssetName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// GitHub turns spaces in an asset name into dots, so the feed's url can differ
// from the uploaded file name. Resolve the real download URL from the release.
async function resolveAssetUrl(
  version: string,
  file: UpdaterFile
): Promise<string> {
  const body = await getText(`${API_URL}/releases/tags/v${version}`);
  const release = JSON.parse(body) as {
    assets?: { name: string; browser_download_url: string }[];
  };
  const wanted = normalizeAssetName(file.url);
  const asset = (release.assets ?? []).find(
    (entry) => normalizeAssetName(entry.name) === wanted
  );
  if (!asset) {
    throw new Error(`release v${version} has no download for ${file.url}`);
  }
  return asset.browser_download_url;
}

async function installMac(zipPath: string): Promise<void> {
  const target = path.resolve(process.execPath, '..', '..', '..');
  if (!target.endsWith('.app')) {
    throw new Error('could not find the installed app bundle');
  }
  try {
    await fs.promises.access(path.dirname(target), fs.constants.W_OK);
  } catch (_error) {
    // running from a read-only DMG or a folder the user cannot write to
    throw new Error(
      `cannot write to ${path.dirname(target)}; move Undisclosed to Applications first`
    );
  }
  const tempRoot = path.join(
    os.tmpdir(),
    `undisclosed-update-${Date.now().toString(36)}`
  );
  await fs.promises.mkdir(tempRoot, { recursive: true });
  try {
    await run('ditto', ['-x', '-k', zipPath, tempRoot]);
  } catch (error) {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
    throw new Error(`could not unpack the update archive: ${messageOf(error)}`);
  }
  const bundleName = (await fs.promises.readdir(tempRoot)).find((name) =>
    name.endsWith('.app')
  );
  if (!bundleName) {
    await fs.promises.rm(tempRoot, { recursive: true, force: true });
    throw new Error('the update archive did not contain an app');
  }
  const incoming = path.join(tempRoot, bundleName);
  // Wait for this process to exit, then swap the bundle and reopen it.
  const script = [
    'pid="$1"; target="$2"; incoming="$3"; tmp="$4"; log="$5"',
    'mkdir -p "$(dirname "$log")" 2>/dev/null',
    'log() { printf "%s %s\\n" "$(date -u +%FT%TZ)" "$*" >> "$log"; }',
    'n=0',
    `while kill -0 "$pid" 2>/dev/null && [ "$n" -lt ${WAIT_FOR_EXIT_TRIES} ]; do sleep 0.2; n=$((n + 1)); done`,
    'if kill -0 "$pid" 2>/dev/null; then log "old app $pid did not exit, aborting"; exit 1; fi',
    'backup="$target.old"',
    'rm -rf "$backup"',
    'if ! mv "$target" "$backup"; then log "could not move the old app"; exit 1; fi',
    'if ! ditto "$incoming" "$target"; then log "copy failed, restoring"; mv "$backup" "$target" 2>/dev/null; exit 1; fi',
    'rm -rf "$backup" "$tmp"',
    'log "installed update into $target"',
    'open "$target" >/dev/null 2>&1 &',
  ].join('\n');
  const child = spawn(
    '/bin/bash',
    [
      '-c',
      script,
      'undisclosed-updater',
      String(process.pid),
      target,
      incoming,
      tempRoot,
      updaterLogPath(),
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
}

async function installLinux(appImage: string, target: string): Promise<void> {
  await fs.promises.chmod(appImage, 0o755);
  const script = [
    'pid="$1"; target="$2"; incoming="$3"',
    'n=0',
    `while kill -0 "$pid" 2>/dev/null && [ "$n" -lt ${WAIT_FOR_EXIT_TRIES} ]; do sleep 0.2; n=$((n + 1)); done`,
    'if kill -0 "$pid" 2>/dev/null; then exit 1; fi',
    'mv -f "$incoming" "$target" || exit 1',
    'chmod +x "$target"',
    'nohup "$target" >/dev/null 2>&1 &',
  ].join('\n');
  const child = spawn(
    '/bin/bash',
    ['-c', script, 'undisclosed-updater', String(process.pid), target, appImage],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

@injectable()
export class AppUpdaterContribution
  implements ElectronMainApplicationContribution
{
  private electron: UpdaterElectron | undefined;
  private state: UpdaterState = {
    status: 'idle',
    currentVersion: '',
    supported: false,
  };
  private pending: PendingUpdate | undefined;
  private downloadedPath: string | undefined;

  onStart(_application: ElectronMainApplication): void {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = require('electron') as UpdaterElectron;
    this.electron = electron;
    const supported =
      electron.app.isPackaged &&
      (process.platform === 'darwin' ||
        process.platform === 'win32' ||
        process.platform === 'linux');
    this.state = {
      status: 'idle',
      currentVersion: electron.app.getVersion(),
      supported,
    };
    electron.ipcMain.handle(UPDATER_GET_CHANNEL, () => this.state);
    electron.ipcMain.on(UPDATER_COMMAND_CHANNEL, (_event, raw) => {
      if (!isUpdaterCommand(raw)) {
        return;
      }
      if (raw === 'check') {
        void this.check();
      } else if (raw === 'download') {
        void this.download();
      } else {
        void this.install();
      }
    });
    if (supported) {
      setTimeout(() => void this.check(), CHECK_DELAY_MS);
    }
  }

  private patch(next: Partial<UpdaterState>): void {
    this.state = { ...this.state, ...next };
    for (const win of this.electron?.BrowserWindow.getAllWindows() ?? []) {
      if (win.isDestroyed()) {
        continue;
      }
      try {
        win.webContents.send(UPDATER_STATE_CHANNEL, this.state);
      } catch (_error) {
        // window is navigating or closing; the next state reaches the new page
      }
    }
  }

  private async check(): Promise<void> {
    const { status } = this.state;
    if (
      status === 'checking' ||
      status === 'downloading' ||
      status === 'installing' ||
      status === 'available' ||
      status === 'ready'
    ) {
      return;
    }
    this.patch({ status: 'checking', message: undefined });
    try {
      const feed = parseFeed(
        await getText(`${RELEASES_URL}/latest/download/${feedName(process.platform)}`)
      );
      if (!isNewerVersion(feed.version, this.state.currentVersion)) {
        this.patch({
          status: 'up-to-date',
          latestVersion: feed.version,
          message: undefined,
        });
        return;
      }
      const file = selectFile(feed.files, process.platform, process.arch);
      if (!file) {
        throw new Error(
          `release v${feed.version} has no ${process.platform}-${process.arch} download`
        );
      }
      this.pending = {
        version: feed.version,
        file,
        url: await resolveAssetUrl(feed.version, file),
      };
      this.patch({
        status: 'available',
        latestVersion: feed.version,
        message: undefined,
      });
    } catch (error) {
      this.patch({ status: 'error', message: messageOf(error) });
    }
  }

  private async download(): Promise<void> {
    const electron = this.electron;
    const update = this.pending;
    if (!electron || !update || this.state.status !== 'available') {
      return;
    }
    this.patch({ status: 'downloading', progress: 0, message: undefined });
    const dir = path.join(electron.app.getPath('temp'), 'undisclosed-update');
    const dest = path.join(dir, path.basename(update.file.url));
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      await downloadFile(update.url, dest, (ratio) => {
        const percent = Math.min(100, Math.round(ratio * 100));
        if (percent !== this.state.progress) {
          this.patch({ progress: percent });
        }
      });
      if (
        update.file.sha512 &&
        (await sha512Base64(dest)) !== update.file.sha512
      ) {
        await fs.promises.rm(dest, { force: true });
        throw new Error('the download did not match the release checksum');
      }
      this.downloadedPath = dest;
      this.patch({ status: 'ready', progress: 100 });
    } catch (error) {
      this.patch({ status: 'error', message: messageOf(error) });
    }
  }

  private async install(): Promise<void> {
    const electron = this.electron;
    const downloaded = this.downloadedPath;
    if (!electron || !downloaded || this.state.status !== 'ready') {
      return;
    }
    this.patch({ status: 'installing', message: undefined });
    try {
      if (process.platform === 'darwin') {
        await installMac(downloaded);
      } else if (process.platform === 'win32') {
        const child = spawn(downloaded, ['/S', '--updated', '--force-run'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
      } else {
        const target = process.env.APPIMAGE;
        if (!target) {
          throw new Error('in-app update only works for AppImage builds');
        }
        await installLinux(downloaded, target);
      }
      electron.app.quit();
    } catch (error) {
      this.patch({ status: 'error', message: messageOf(error) });
    }
  }
}
