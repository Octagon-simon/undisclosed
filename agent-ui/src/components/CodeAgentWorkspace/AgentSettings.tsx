// ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========
// Portions Copyright 2026 Simon Ugorji. All Rights Reserved.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========

/**
 * Compact, panel-native settings for the embedded agent. Language plus the
 * three independent VS Code import actions (extensions, shortcuts, settings),
 * each routed through the host so the editor does the actual work.
 */

import {
  useHost,
  type LocalDataFolder,
  type LocalDataFolderId,
  type VscodeImportKind,
  type VscodeImportOutcome,
} from '@/host';
import { LocaleEnum, switchLanguage } from '@/i18n';
import { useAuthStore } from '@/store/authStore';
import {
  FolderOpen,
  Keyboard,
  Loader2,
  Package,
  SlidersHorizontal,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

const LANGUAGES: { value: LocaleEnum; label: string }[] = [
  { value: LocaleEnum.English, label: 'English' },
  { value: LocaleEnum.SimplifiedChinese, label: '简体中文' },
  { value: LocaleEnum.TraditionalChinese, label: '繁體中文' },
  { value: LocaleEnum.German, label: 'Deutsch' },
  { value: LocaleEnum.French, label: 'Français' },
  { value: LocaleEnum.Spanish, label: 'Español' },
  { value: LocaleEnum.Italian, label: 'Italiano' },
  { value: LocaleEnum.Russian, label: 'Русский' },
  { value: LocaleEnum.Japanese, label: '日本語' },
  { value: LocaleEnum.Korean, label: '한국어' },
  { value: LocaleEnum.Arabic, label: 'العربية' },
];

const IMPORT_ACTIONS: {
  kind: VscodeImportKind;
  titleKey: string;
  title: string;
  descriptionKey: string;
  description: string;
  actionKey: string;
  action: string;
  icon: typeof Package;
}[] = [
  {
    kind: 'extensions',
    titleKey: 'setting.import-extensions-title',
    title: 'Extensions',
    descriptionKey: 'setting.import-extensions-description',
    description:
      'Install the extensions from your VS Code profile through Open VSX.',
    actionKey: 'setting.import-extensions-action',
    action: 'Import extensions',
    icon: Package,
  },
  {
    kind: 'keybindings',
    titleKey: 'setting.import-keybindings-title',
    title: 'Keyboard shortcuts',
    descriptionKey: 'setting.import-keybindings-description',
    description:
      'Copy your keybindings.json shortcuts into the editor keymap.',
    actionKey: 'setting.import-keybindings-action',
    action: 'Import shortcuts',
    icon: Keyboard,
  },
  {
    kind: 'settings',
    titleKey: 'setting.import-settings-title',
    title: 'Settings',
    descriptionKey: 'setting.import-settings-description',
    description: 'Apply the values from your VS Code settings.json.',
    actionKey: 'setting.import-settings-action',
    action: 'Import settings',
    icon: SlidersHorizontal,
  },
];

export default function AgentSettings() {
  const { t, i18n } = useTranslation();
  const host = useHost();
  const current = i18n.language;
  const clearBackupsAfterTurn = useAuthStore((s) => s.clearBackupsAfterTurn);
  const setClearBackupsAfterTurn = useAuthStore(
    (s) => s.setClearBackupsAfterTurn
  );
  const [busy, setBusy] = useState<VscodeImportKind | null>(null);
  const [results, setResults] = useState<
    Partial<Record<VscodeImportKind, VscodeImportOutcome>>
  >({});
  const [folders, setFolders] = useState<LocalDataFolder[]>([]);
  const [openedFolder, setOpenedFolder] = useState<LocalDataFolderId | null>(
    null
  );

  useEffect(() => {
    if (!host?.getLocalDataFolders) {
      return;
    }
    let cancelled = false;
    void host
      .getLocalDataFolders()
      .then((list) => {
        if (!cancelled) {
          setFolders(list);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [host]);

  const openFolder = async (id: LocalDataFolderId) => {
    if (!host?.openLocalDataFolder) {
      return;
    }
    setOpenedFolder(id);
    try {
      await host.openLocalDataFolder(id);
    } finally {
      setOpenedFolder(null);
    }
  };

  const describeResult = (outcome: VscodeImportOutcome): string => {
    if (outcome.error) {
      return t('setting.import-failed', {
        defaultValue: 'Failed: {{message}}',
        message: outcome.error,
      });
    }
    if (!outcome.found) {
      return t('setting.import-no-vscode', {
        defaultValue: 'No VS Code installation was found.',
      });
    }
    const prefix = outcome.cancelled
      ? t('setting.import-cancelled-prefix', { defaultValue: 'Cancelled. ' })
      : '';
    const skipped = outcome.skipped
      ? ', ' +
        t('setting.import-skipped', {
          defaultValue: '{{count}} skipped',
          count: outcome.skipped,
        })
      : '';
    switch (outcome.kind) {
      case 'extensions': {
        const base = t('setting.import-extensions-result', {
          defaultValue: '{{installed}} installed, {{already}} already present',
          installed: outcome.applied,
          already: outcome.skipped,
        });
        const unavailable = outcome.unavailable.length
          ? ', ' +
            t('setting.import-unavailable-result', {
              defaultValue: '{{count}} not on Open VSX',
              count: outcome.unavailable.length,
            })
          : '';
        return `${prefix}${base}${unavailable}.`;
      }
      case 'keybindings':
        return (
          prefix +
          t('setting.import-keybindings-result', {
            defaultValue: '{{applied}} of {{total}} shortcuts imported',
            applied: outcome.applied,
            total: outcome.total,
          }) +
          `${skipped}.`
        );
      case 'settings':
        return (
          prefix +
          t('setting.import-settings-result', {
            defaultValue: '{{applied}} of {{total}} settings applied',
            applied: outcome.applied,
            total: outcome.total,
          }) +
          `${skipped}.`
        );
    }
  };

  const runImport = async (kind: VscodeImportKind) => {
    if (!host?.importFromVSCode || busy) {
      return;
    }
    setBusy(kind);
    try {
      const outcome = await host.importFromVSCode(kind);
      setResults((prev) => ({ ...prev, [kind]: outcome }));
    } catch (err) {
      setResults((prev) => ({
        ...prev,
        [kind]: {
          kind,
          found: true,
          cancelled: false,
          total: 0,
          applied: 0,
          skipped: 0,
          unavailable: [],
          error: (err as Error).message,
        },
      }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto px-3 py-2">
      <div className="text-body-sm font-semibold text-ds-text-neutral-default-default">
        {t('setting.settings', { defaultValue: 'Settings' })}
      </div>

      <label className="mt-3 flex flex-col gap-1">
        <span className="text-label-xs text-ds-text-neutral-subtle-default">
          {t('setting.language', { defaultValue: 'Language' })}
        </span>
        <select
          value={current}
          onChange={(e) => switchLanguage(e.target.value as LocaleEnum)}
          className="rounded-md border border-solid border-ds-border-neutral-subtle-default bg-ds-bg-neutral-subtle-default px-2 py-1.5 text-body-sm text-ds-text-neutral-default-default outline-none"
        >
          {LANGUAGES.map((l) => (
            <option key={l.value} value={l.value}>
              {l.label}
            </option>
          ))}
        </select>
        <span className="text-label-xs text-ds-text-neutral-subtle-default">
          {t('setting.changes-panel-language-immediately', {
            defaultValue: "Changes the agent panel's language immediately.",
          })}
        </span>
      </label>

      <div className="mt-3 flex items-start justify-between gap-3 rounded-xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-3">
        <div className="min-w-0">
          <div className="text-label-sm font-medium text-ds-text-neutral-default-default">
            {t('setting.clear-backups', {
              defaultValue: 'Clear backups after every turn',
            })}
          </div>
          <div className="mt-0.5 text-label-xs leading-relaxed text-ds-text-neutral-subtle-default">
            {t('setting.clear-backups-description', {
              defaultValue:
                'Delete the timestamped .bak copies the agent writes, old ones included, at the end of every turn. Off keeps them so edits stay restorable.',
            })}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={clearBackupsAfterTurn}
          onClick={() => setClearBackupsAfterTurn(!clearBackupsAfterTurn)}
          //same pinned colors as the memory switch: the ds brand token is unmapped in the embed theme
          style={{
            backgroundColor: clearBackupsAfterTurn ? '#22c55e' : '#6b7280',
          }}
          className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition-colors"
        >
          <span
            className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-all ${
              clearBackupsAfterTurn ? 'left-[18px]' : 'left-0.5'
            }`}
          />
        </button>
      </div>

      <div className="my-4 border-t border-solid border-ds-border-neutral-subtle-default" />

      <div className="text-label-sm font-semibold text-ds-text-neutral-default-default">
        {t('setting.import-from-vscode', {
          defaultValue: 'Import from VS Code',
        })}
      </div>
      <div className="mt-0.5 text-label-xs leading-relaxed text-ds-text-neutral-subtle-default">
        {t('setting.import-from-vscode-description', {
          defaultValue:
            'Each action runs on its own, so you can bring over only what you want.',
        })}
      </div>

      {host?.importFromVSCode ? (
        <div className="mt-3 flex flex-col gap-2" aria-live="polite">
          {IMPORT_ACTIONS.map(
            ({
              kind,
              titleKey,
              title,
              descriptionKey,
              description,
              actionKey,
              action,
              icon: Icon,
            }) => {
              const outcome = results[kind];
              const running = busy === kind;
              return (
                <div
                  key={kind}
                  className="rounded-xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-3"
                >
                  <div className="flex items-start gap-2">
                    <Icon
                      size={15}
                      aria-hidden
                      className="mt-0.5 shrink-0 text-ds-icon-neutral-subtle-default"
                    />
                    <div className="min-w-0">
                      <div className="text-label-sm font-medium text-ds-text-neutral-default-default">
                        {t(titleKey, { defaultValue: title })}
                      </div>
                      <div className="mt-0.5 text-label-xs leading-relaxed text-ds-text-neutral-subtle-default">
                        {t(descriptionKey, { defaultValue: description })}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void runImport(kind)}
                    disabled={busy !== null}
                    aria-busy={running}
                    className="mt-2.5 inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-md border border-solid border-ds-border-neutral-strong-default bg-ds-bg-neutral-default-default px-3 text-label-sm font-semibold text-ds-text-neutral-default-default transition-colors hover:bg-ds-bg-neutral-default-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {running && (
                      <Loader2 size={13} className="animate-spin" aria-hidden />
                    )}
                    {running
                      ? t('setting.importing', { defaultValue: 'Importing…' })
                      : t(actionKey, { defaultValue: action })}
                  </button>
                  {outcome && (
                    <div
                      className={`mt-1.5 text-label-xs leading-relaxed ${
                        outcome.error
                          ? 'text-ds-text-error-default-default'
                          : outcome.cancelled
                            ? 'text-ds-text-warning-strong-default'
                            : 'text-ds-text-neutral-subtle-default'
                      }`}
                    >
                      {describeResult(outcome)}
                    </div>
                  )}
                </div>
              );
            }
          )}
        </div>
      ) : (
        <div className="mt-3 rounded-xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-3 text-label-xs text-ds-text-neutral-subtle-default">
          {t('setting.import-host-unavailable', {
            defaultValue: 'Importing from VS Code is available in the editor.',
          })}
        </div>
      )}

      {folders.length > 0 && host?.openLocalDataFolder && (
        <>
          <div className="my-4 border-t border-solid border-ds-border-neutral-subtle-default" />

          <div className="text-label-sm font-semibold text-ds-text-neutral-default-default">
            {t('setting.local-data', { defaultValue: 'Local data' })}
          </div>
          <div className="mt-0.5 text-label-xs leading-relaxed text-ds-text-neutral-subtle-default">
            {t('setting.local-data-description', {
              defaultValue:
                'Chats, memory, and project files are stored on this machine. Open any folder to check for yourself.',
            })}
          </div>

          <div className="mt-2 flex flex-col gap-2">
            {folders.map((folder) => (
              <button
                key={folder.id}
                type="button"
                onClick={() => void openFolder(folder.id)}
                title={folder.path}
                className="flex min-h-11 items-center justify-between gap-2 rounded-lg border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-2.5 py-2 text-left transition-colors hover:bg-ds-bg-neutral-default-hover"
              >
                <span className="min-w-0">
                  <span className="block text-label-sm font-medium text-ds-text-neutral-default-default">
                    {folder.label}
                  </span>
                  <span className="block truncate font-mono text-label-xs text-ds-text-neutral-subtle-default">
                    {folder.displayPath}
                  </span>
                </span>
                <FolderOpen
                  size={14}
                  aria-hidden
                  className="shrink-0 text-ds-icon-neutral-subtle-default"
                />
                {openedFolder === folder.id && (
                  <span className="sr-only">
                    {t('setting.local-data-opened', {
                      defaultValue: 'Opened {{folder}}',
                      folder: folder.label,
                    })}
                  </span>
                )}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
