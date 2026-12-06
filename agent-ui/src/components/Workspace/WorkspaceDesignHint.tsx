// Copyright (c) 2026 Simon Ugorji
// SPDX-License-Identifier: Apache-2.0

import { Palette } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * Replaces the agent cards in design mode: one line on what Juice will produce.
 */
export function WorkspaceDesignHint() {
  const { t } = useTranslation();

  return (
    <div className="flex w-full max-w-[420px] items-start gap-3 rounded-xl bg-ds-bg-neutral-strong-default px-4 py-3 text-left">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-ds-bg-neutral-default-default">
        <Palette
          className="size-4 text-ds-text-neutral-default-default"
          strokeWidth={2}
          aria-hidden
        />
      </span>
      <p className="text-body-sm leading-snug text-ds-text-neutral-muted-default">
        {t('layout.workspace-design-hint', {
          defaultValue:
            'Juice turns your brief into one self-contained HTML design, usually in about two minutes.',
        })}
      </p>
    </div>
  );
}
