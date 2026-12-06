// Copyright (c) 2026 Simon Ugorji
// SPDX-License-Identifier: Apache-2.0

import { FilePreview } from '@/components/Folder/FilePreview';
import { useProjectOutputFiles } from '@/components/Session/SidePanelSections/useProjectOutputFiles';
import useChatStoreAdapter from '@/hooks/useChatStoreAdapter';
import { useSelectedProjectTurn } from '@/hooks/useSelectedProjectTurn';
import { cn } from '@/lib/utils';
import { Palette } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Juice writes to designs/<name>.html by default. */
const DESIGN_PATH_PATTERN = /(^|\/)designs\/[^/]+\.html$/i;

/**
 * Design session surface: the HTML files Juice produced, with the selected one
 * rendered inline. Files are polled by the shared output hook while the task
 * runs, so a finished design appears without a manual refresh.
 */
export function DesignSidePanel() {
  const { t } = useTranslation();
  const { projectStore } = useChatStoreAdapter();
  const selectedTurn = useSelectedProjectTurn(projectStore.activeProjectId);
  const projectFiles = useProjectOutputFiles(
    projectStore.activeProjectId,
    selectedTurn.task,
    selectedTurn.taskId
  );

  const designs = useMemo(
    () =>
      projectFiles.filter((file) =>
        DESIGN_PATH_PATTERN.test(file.relativePath || file.name || '')
      ),
    [projectFiles]
  );

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const seenPaths = useRef<Set<string>>(new Set());

  // A newly written design is what the user just asked for — select it.
  useEffect(() => {
    const incoming = designs.find((file) => !seenPaths.current.has(file.path));
    designs.forEach((file) => seenPaths.current.add(file.path));
    if (incoming) setSelectedPath(incoming.path);
  }, [designs]);

  const selected =
    designs.find((file) => file.path === selectedPath) ?? designs[0] ?? null;

  const shortName = useCallback((name: string) => {
    const base = name.replace(/\.html$/i, '');
    return base.replace(/^juice-/, '');
  }, []);

  if (designs.length === 0) {
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-3 px-6 pb-6 text-center">
        <Palette
          className="size-8 text-ds-icon-neutral-muted-default"
          strokeWidth={1.5}
          aria-hidden
        />
        <p className="text-body-sm font-semibold text-ds-text-neutral-default-default">
          {t('layout.design-panel-empty-title', {
            defaultValue: 'No designs yet',
          })}
        </p>
        <p className="text-body-sm leading-snug text-ds-text-neutral-muted-default">
          {t('layout.design-panel-empty-body', {
            defaultValue:
              'Describe a screen in the chat. The finished design opens here.',
          })}
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden px-2 pb-2">
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto pb-2">
        {designs.map((file) => {
          const isActive = file.path === selected?.path;
          return (
            <button
              key={file.path}
              type="button"
              title={file.name}
              aria-pressed={isActive}
              onClick={() => setSelectedPath(file.path)}
              className={cn(
                'rounded-lg px-2 py-1 text-label-xs font-semibold whitespace-nowrap transition-colors',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ds-ring-neutral-default-focus',
                isActive
                  ? 'bg-ds-bg-neutral-strong-default text-ds-text-neutral-default-default'
                  : 'text-ds-text-neutral-muted-default hover:bg-ds-bg-neutral-subtle-hover'
              )}
            >
              {shortName(file.name)}
            </button>
          );
        })}
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-xl border border-solid border-ds-border-neutral-subtle-default">
        <FilePreview
          file={selected}
          embedded
          projectFiles={designs}
          surfaceClassName="bg-ds-bg-neutral-default-default"
        />
      </div>
    </div>
  );
}
