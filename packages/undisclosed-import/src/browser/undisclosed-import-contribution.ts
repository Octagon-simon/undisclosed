// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 Simon Ugorji

import { inject, injectable } from '@theia/core/shared/inversify';
import {
  Command,
  CommandContribution,
  CommandRegistry,
  MessageService,
} from '@theia/core/lib/common';
import { PreferenceScope } from '@theia/core/lib/common/preferences/preference-scope';
import { PreferenceService } from '@theia/core/lib/common/preferences/preference-service';
import { ProgressService } from '@theia/core/lib/common/progress-service';
import { CancellationTokenSource } from '@theia/core/lib/common/cancellation';
import { KeySequence } from '@theia/core/lib/common/keys';
import { VSXExtensionsModel } from '@theia/vsx-registry/lib/browser/vsx-extensions-model';
import { KeymapsService } from '@theia/keymaps/lib/browser/keymaps-service';
import { KeymapsCommands } from '@theia/keymaps/lib/browser/keymaps-frontend-contribution';
import { backendUrl } from './backend-url';
import {
  VSCODE_IMPORT_ROUTE,
  VscodeImportData,
  VscodeKeybinding,
} from '../common/protocol';

export type VscodeImportKind = 'extensions' | 'keybindings' | 'settings';

/** Result handed back to the settings panel that started the import. */
export interface VscodeImportOutcome {
  kind: VscodeImportKind;
  /** False when no VS Code install was detected. */
  found: boolean;
  cancelled: boolean;
  total: number;
  applied: number;
  skipped: number;
  unavailable: string[];
  error?: string;
}

export interface VscodeImportOptions {
  /** The settings panel renders the result itself, so it skips the toast. */
  notify?: boolean;
}

export const IMPORT_VSCODE_EXTENSIONS_COMMAND: Command = {
  id: 'undisclosed.import.vscode.extensions',
  label: 'Undisclosed: Import Extensions from VS Code',
};

export const IMPORT_VSCODE_KEYBINDINGS_COMMAND: Command = {
  id: 'undisclosed.import.vscode.keybindings',
  label: 'Undisclosed: Import Keyboard Shortcuts from VS Code',
};

export const IMPORT_VSCODE_SETTINGS_COMMAND: Command = {
  id: 'undisclosed.import.vscode.settings',
  label: 'Undisclosed: Import Settings from VS Code',
};

export const IMPORT_VSCODE_COMMANDS: Record<VscodeImportKind, Command> = {
  extensions: IMPORT_VSCODE_EXTENSIONS_COMMAND,
  keybindings: IMPORT_VSCODE_KEYBINDINGS_COMMAND,
  settings: IMPORT_VSCODE_SETTINGS_COMMAND,
};

type ImportResult = Omit<VscodeImportOutcome, 'kind' | 'found' | 'error'>;

@injectable()
export class UndisclosedImportContribution implements CommandContribution {
  @inject(PreferenceService)
  protected readonly preferences!: PreferenceService;

  @inject(MessageService)
  protected readonly messages!: MessageService;

  @inject(ProgressService)
  protected readonly progressService!: ProgressService;

  @inject(VSXExtensionsModel)
  protected readonly extensions!: VSXExtensionsModel;

  @inject(CommandRegistry)
  protected readonly commands!: CommandRegistry;

  @inject(KeymapsService)
  protected readonly keymaps!: KeymapsService;

  registerCommands(registry: CommandRegistry): void {
    for (const [kind, command] of Object.entries(IMPORT_VSCODE_COMMANDS) as [
      VscodeImportKind,
      Command,
    ][]) {
      registry.registerCommand(command, {
        execute: (options?: VscodeImportOptions) =>
          this.runImport(kind, options),
      });
    }
  }

  protected async runImport(
    kind: VscodeImportKind,
    options: VscodeImportOptions = {}
  ): Promise<VscodeImportOutcome> {
    let data: VscodeImportData;
    try {
      data = await this.fetchData();
    } catch (err) {
      return {
        kind,
        found: false,
        cancelled: false,
        total: 0,
        applied: 0,
        skipped: 0,
        unavailable: [],
        error: (err as Error).message,
      };
    }
    if (!data.found) {
      return {
        kind,
        found: false,
        cancelled: false,
        total: 0,
        applied: 0,
        skipped: 0,
        unavailable: [],
      };
    }

    const result =
      kind === 'extensions'
        ? await this.importExtensions(data.extensions)
        : kind === 'keybindings'
          ? await this.importKeybindings(data.keybindings ?? [])
          : await this.importSettings(data.settings ?? {});

    const outcome: VscodeImportOutcome = { kind, found: true, ...result };
    if (options.notify !== false) {
      this.report(outcome);
    }
    return outcome;
  }

  protected async importExtensions(ids: string[]): Promise<ImportResult> {
    let installed = 0;
    let already = 0;
    let cancelled = false;
    const unavailable: string[] = [];
    if (ids.length === 0) {
      return {
        cancelled,
        total: 0,
        applied: installed,
        skipped: already,
        unavailable,
      };
    }
    const source = new CancellationTokenSource();
    let settled = false;

    try {
      await this.progressService.withProgress(
        `Importing ${ids.length} extensions from Open VSX`,
        'notification',
        async () => {
          for (const id of ids) {
            if (source.token.isCancellationRequested) {
              cancelled = true;
              break;
            }
            if (this.extensions.isInstalled(id)) {
              already++;
              continue;
            }
            try {
              const extension = await this.extensions.resolve(id);
              //the resolve can take a registry round-trip; stop before installing
              if (source.token.isCancellationRequested) {
                cancelled = true;
                break;
              }
              await extension.install();
              installed++;
            } catch {
              unavailable.push(id);
            }
          }
          settled = true;
        },
        () => {
          if (!settled) {
            source.cancel();
          }
        }
      );
    } finally {
      source.dispose();
    }

    return {
      cancelled,
      total: ids.length,
      applied: installed,
      skipped: already,
      unavailable,
    };
  }

  protected async importKeybindings(
    bindings: VscodeKeybinding[]
  ): Promise<ImportResult> {
    let applied = 0;
    let skipped = 0;
    let cancelled = false;
    if (bindings.length === 0) {
      return { cancelled, total: 0, applied, skipped, unavailable: [] };
    }

    const source = new CancellationTokenSource();
    let settled = false;
    try {
      await this.progressService.withProgress(
        `Importing ${bindings.length} keyboard shortcuts`,
        'notification',
        async () => {
          for (const binding of bindings) {
            if (source.token.isCancellationRequested) {
              cancelled = true;
              break;
            }
            const commandId = binding.command.startsWith('-')
              ? binding.command.slice(1)
              : binding.command;
            //a binding whose command does not exist here would eat the key
            if (
              !this.commands.getCommand(commandId) ||
              KeySequence.parse(binding.key).length === 0
            ) {
              skipped++;
              continue;
            }
            try {
              await this.keymaps.setKeybinding(
                {
                  command: binding.command,
                  keybinding: binding.key,
                  when: binding.when,
                  args: binding.args,
                },
                undefined
              );
              applied++;
            } catch {
              skipped++;
            }
          }
          settled = true;
        },
        () => {
          if (!settled) {
            source.cancel();
          }
        }
      );
    } finally {
      source.dispose();
    }

    return {
      cancelled,
      total: bindings.length,
      applied,
      skipped,
      unavailable: [],
    };
  }

  protected async importSettings(
    settings: Record<string, unknown>
  ): Promise<ImportResult> {
    const entries = Object.entries(settings);
    let applied = 0;
    let skipped = 0;
    let cancelled = false;
    if (entries.length === 0) {
      return { cancelled, total: 0, applied, skipped, unavailable: [] };
    }

    const source = new CancellationTokenSource();
    let settled = false;
    try {
      await this.progressService.withProgress(
        `Applying ${entries.length} settings`,
        'notification',
        async () => {
          for (const [key, value] of entries) {
            if (source.token.isCancellationRequested) {
              cancelled = true;
              break;
            }
            try {
              await this.preferences.set(key, value, PreferenceScope.User);
              applied++;
            } catch {
              skipped++;
            }
          }
          settled = true;
        },
        () => {
          if (!settled) {
            source.cancel();
          }
        }
      );
    } finally {
      source.dispose();
    }

    return {
      cancelled,
      total: entries.length,
      applied,
      skipped,
      unavailable: [],
    };
  }

  protected report(outcome: VscodeImportOutcome): void {
    const prefix = outcome.cancelled ? 'Import cancelled. ' : '';
    if (outcome.error) {
      void this.messages.error(`${prefix}${outcome.error}`);
      return;
    }
    if (outcome.kind === 'keybindings') {
      const summary =
        `${prefix}${outcome.applied}/${outcome.total} keyboard shortcuts imported` +
        (outcome.skipped ? ` (${outcome.skipped} skipped)` : '') +
        '.';
      if (outcome.applied > 0) {
        void this.messages
          .info(summary, 'Review Keyboard Shortcuts')
          .then((action) => {
            if (action === 'Review Keyboard Shortcuts') {
              void this.commands.executeCommand(KeymapsCommands.OPEN_KEYMAPS.id);
            }
          });
      } else {
        void this.messages.info(summary);
      }
      return;
    }
    if (outcome.kind === 'extensions') {
      const parts = [
        `${outcome.applied} installed`,
        `${outcome.skipped} already present`,
      ];
      if (outcome.unavailable.length) {
        parts.push(`${outcome.unavailable.length} not on Open VSX`);
      }
      void this.messages.info(
        `${prefix}VS Code extensions: ${parts.join(', ')}.`
      );
      return;
    }
    void this.messages.info(
      `${prefix}${outcome.applied}/${outcome.total} settings applied` +
        (outcome.skipped ? ` (${outcome.skipped} skipped)` : '') +
        '.'
    );
  }

  protected async fetchData(): Promise<VscodeImportData> {
    const res = await fetch(backendUrl(VSCODE_IMPORT_ROUTE), {
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`import endpoint returned ${res.status}`);
    }
    return (await res.json()) as VscodeImportData;
  }
}
