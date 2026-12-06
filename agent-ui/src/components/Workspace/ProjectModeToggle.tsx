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

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { isSessionAgentAvailable } from '@/lib/sessionMode';
import { cn } from '@/lib/utils';
import type { SessionAgentType, SessionRunModeType } from '@/types/constants';
import { SessionAgent, SessionRunMode } from '@/types/constants';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Gamepad2,
  Hammer,
  Joystick,
  Palette,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

const ROLL = {
  initial: { y: 14, opacity: 0 },
  animate: {
    y: 0,
    opacity: 1,
    transition: {
      type: 'spring' as const,
      stiffness: 420,
      damping: 32,
      mass: 0.35,
    },
  },
  exit: {
    y: -14,
    opacity: 0,
    transition: { duration: 0.16, ease: [0.4, 0, 1, 1] as const },
  },
};

interface ControlOption<T extends string> {
  value: T;
  icon: typeof Joystick;
  labelKey: string;
  labelDefault: string;
  descKey: string;
  descDefault: string;
}

const AGENT_OPTIONS: ControlOption<SessionAgentType>[] = [
  {
    value: SessionAgent.SINGLE_AGENT,
    icon: Joystick,
    labelKey: 'layout.workspace-session-single-agent',
    labelDefault: 'Single Agent',
    descKey: 'layout.workspace-session-single-agent-desc',
    descDefault: 'One agent runs the whole task',
  },
  {
    value: SessionAgent.WORKFORCE,
    icon: Gamepad2,
    labelKey: 'layout.workspace-session-workforce',
    labelDefault: 'Workforce',
    descKey: 'layout.workspace-session-workforce-desc',
    descDefault: 'A team of agents splits the work',
  },
];

const RUN_MODE_OPTIONS: ControlOption<SessionRunModeType>[] = [
  {
    value: SessionRunMode.IMPLEMENT,
    icon: Hammer,
    labelKey: 'layout.workspace-run-mode-implement',
    labelDefault: 'Implement',
    descKey: 'layout.workspace-run-mode-implement-desc',
    descDefault: 'Go straight to the work and change files as it goes.',
  },
  {
    value: SessionRunMode.DESIGN,
    icon: Palette,
    labelKey: 'layout.workspace-session-design',
    labelDefault: 'Design',
    descKey: 'layout.workspace-session-design-desc',
    descDefault: 'Produce a Juice design direction, then build from it.',
  },
];

interface ControlPillProps<T extends string> {
  category: string;
  menuHint: string;
  menuNote: string;
  menuWidthClass: string;
  options: ControlOption<T>[];
  value: T;
  onChange?: (value: T) => void;
  compact?: boolean;
  className?: string;
}

function ControlPill<T extends string>({
  category,
  menuHint,
  menuNote,
  menuWidthClass,
  options,
  value,
  onChange,
  compact = false,
  className,
}: ControlPillProps<T>) {
  const { t } = useTranslation();
  const current = options.find((option) => option.value === value) ?? options[0];
  const Icon = current.icon;
  const label = t(current.labelKey, { defaultValue: current.labelDefault });
  const ariaLabel = `${category}: ${label}`;

  const shellClass = cn(
    'inline-flex min-w-0 items-center gap-1.5 rounded-xl px-2 py-1 text-label-xs font-semibold',
    'bg-ds-bg-neutral-default-default text-ds-text-neutral-default-default',
    compact && 'min-h-11',
    className
  );

  if (!onChange) {
    return (
      <div
        role="status"
        aria-label={ariaLabel}
        title={compact ? label : undefined}
        className={cn(shellClass, 'pointer-events-none bg-transparent')}
      >
        <span className="inline-flex min-h-[1.25rem] min-w-0 items-center gap-1.5 overflow-hidden">
          <Icon className="size-3.5 shrink-0" strokeWidth={2} aria-hidden />
          {!compact && <span className="truncate">{label}</span>}
        </span>
      </div>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={ariaLabel}
          aria-haspopup="menu"
          title={compact ? label : undefined}
          className={cn(
            shellClass,
            'cursor-pointer border-0 text-left',
            'hover:bg-ds-bg-neutral-subtle-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ds-border-neutral-strong-default focus-visible:ring-offset-2 focus-visible:ring-offset-ds-bg-neutral-default-default'
          )}
        >
          <AnimatePresence mode="wait" initial={false}>
            <motion.span
              key={value}
              className="inline-flex min-w-0 items-center gap-1.5"
              variants={ROLL}
              initial="initial"
              animate="animate"
              exit="exit"
            >
              <Icon className="size-3.5 shrink-0" strokeWidth={2} aria-hidden />
              {!compact && <span className="truncate">{label}</span>}
            </motion.span>
          </AnimatePresence>
          <span
            className="inline-flex shrink-0 flex-col items-center justify-center gap-0 leading-none opacity-80"
            aria-hidden
          >
            <ChevronUp className="-mb-1 size-3" strokeWidth={2} />
            <ChevronDown className="size-3" strokeWidth={2} />
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        collisionPadding={12}
        className={menuWidthClass}
      >
        <div className="px-2 pb-1 pt-1.5">
          <p className="text-body-sm font-semibold">{category}</p>
          <p className="mt-0.5 text-body-sm leading-snug text-ds-text-neutral-muted-default">
            {menuHint}
          </p>
        </div>
        <div
          className="mx-1 my-1 h-px bg-ds-border-neutral-default-default"
          aria-hidden
        />
        {options.map((option) => {
          const OptionIcon = option.icon;
          const active = option.value === value;
          return (
            <DropdownMenuItem
              key={option.value}
              aria-checked={active}
              className="items-start gap-2 py-2"
              onSelect={() => onChange(option.value)}
            >
              <OptionIcon
                className="mt-0.5 size-4 shrink-0 text-ds-icon-neutral-default-default"
                strokeWidth={2}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block text-body-sm font-semibold">
                  {t(option.labelKey, { defaultValue: option.labelDefault })}
                </span>
                <span className="mt-0.5 block text-body-sm leading-snug text-ds-text-neutral-muted-default">
                  {t(option.descKey, { defaultValue: option.descDefault })}
                </span>
              </span>
              {active && (
                <Check className="mt-0.5 size-4 shrink-0" aria-hidden />
              )}
            </DropdownMenuItem>
          );
        })}
        <div className="mt-1 border-0 border-t border-solid border-ds-border-neutral-default-default px-2 pb-1 pt-2">
          <p className="text-body-sm leading-snug text-ds-text-neutral-muted-default">
            {menuNote}
          </p>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface ProjectModeToggleProps {
  agent: SessionAgentType;
  runMode: SessionRunModeType;
  onAgentChange?: (agent: SessionAgentType) => void;
  onRunModeChange?: (mode: SessionRunModeType) => void;
  className?: string;
  /**
   * When true, both controls render as status pills (no switching). Used in the
   * Project chat input while a task is running.
   */
  readOnly?: boolean;
  /** When true, hides the labels and shows only the leading icons. */
  compact?: boolean;
}

/**
 * Agent and mode are two independent controls: the agent decides who works,
 * the mode decides how the next run works.
 */
export function ProjectModeToggle({
  agent,
  runMode,
  onAgentChange,
  onRunModeChange,
  className,
  readOnly = false,
  compact = false,
}: ProjectModeToggleProps) {
  const { t } = useTranslation();

  return (
    <div className={cn('inline-flex min-w-0 items-center gap-1', className)}>
      <ControlPill
        category={t('layout.workspace-agent-label', { defaultValue: 'Agent' })}
        menuHint={t('layout.workspace-agent-menu-hint', {
          defaultValue: 'Who does the work.',
        })}
        menuNote={t('layout.workspace-agent-menu-note', {
          defaultValue: 'Every mode runs on the agent you pick.',
        })}
        menuWidthClass="w-[268px]"
        options={AGENT_OPTIONS.filter(
          (option) =>
            option.value !== SessionAgent.WORKFORCE ||
            isSessionAgentAvailable(option.value)
        )}
        value={agent}
        onChange={readOnly ? undefined : onAgentChange}
        compact={compact}
      />
      <ArrowRight
        className="size-3 shrink-0 text-ds-text-neutral-subtle-default"
        strokeWidth={2}
        aria-hidden
      />
      <ControlPill
        category={t('layout.workspace-run-mode-label', {
          defaultValue: 'Mode',
        })}
        menuHint={t('layout.workspace-run-mode-menu-hint', {
          defaultValue: 'How the work runs.',
        })}
        menuNote={t('layout.workspace-run-mode-menu-note', {
          defaultValue: 'Switching mode keeps the same agent.',
        })}
        menuWidthClass="w-[280px]"
        options={RUN_MODE_OPTIONS}
        value={runMode}
        onChange={readOnly ? undefined : onRunModeChange}
        compact={compact}
      />
    </div>
  );
}

export type WorkspaceSessionModeToggleProps = ProjectModeToggleProps;
export const WorkspaceSessionModeToggle = ProjectModeToggle;
