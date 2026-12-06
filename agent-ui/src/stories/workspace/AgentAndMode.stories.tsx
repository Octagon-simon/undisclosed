// Copyright (c) 2026 Simon Ugorji
// SPDX-License-Identifier: Apache-2.0

import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState, type ReactNode } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ClipboardList,
  Gamepad2,
  Hammer,
  Joystick,
  Palette,
  Paperclip,
  Sparkles,
  WandSparkles,
  type LucideIcon,
} from 'lucide-react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useIsCompactWidth } from '@/hooks/useIsCompactWidth';
import { cn } from '@/lib/utils';

/**
 * Agent and mode are two independent controls: agent picks who works, mode
 * picks how it works. The shipped control is ProjectModeToggle; this story
 * keeps the wider review scenes. Plan is still a proposal, so the shipped
 * menu currently offers Implement and Design only.
 */

type AgentKind = 'single' | 'workforce';
type ModeKind = 'implement' | 'plan' | 'design';

interface ControlOption<T extends string> {
  value: T;
  label: string;
  shortLabel: string;
  description: string;
  icon: LucideIcon;
}

const AGENT_OPTIONS: ControlOption<AgentKind>[] = [
  {
    value: 'single',
    label: 'Single Agent',
    shortLabel: 'Single',
    description: 'One agent owns the task from start to finish.',
    icon: Joystick,
  },
  {
    value: 'workforce',
    label: 'Workforce',
    shortLabel: 'Workforce',
    description: 'A team of agents splits the work into parallel tasks.',
    icon: Gamepad2,
  },
];

const MODE_OPTIONS: ControlOption<ModeKind>[] = [
  {
    value: 'implement',
    label: 'Implement',
    shortLabel: 'Implement',
    description: 'Go straight to the work and change files as it goes.',
    icon: Hammer,
  },
  {
    value: 'plan',
    label: 'Plan',
    shortLabel: 'Plan',
    description: 'Investigate, propose a plan, and wait for your approval.',
    icon: ClipboardList,
  },
  {
    value: 'design',
    label: 'Design',
    shortLabel: 'Design',
    description: 'Produce a Juice design direction, then build from it.',
    icon: Palette,
  },
];

const PLACEHOLDERS: Record<AgentKind, Record<ModeKind, string>> = {
  single: {
    implement: 'Describe what you want built...',
    plan: 'Describe the task. The agent plans first, then waits for you.',
    design: 'Describe the screen. Juice designs it before any code.',
  },
  workforce: {
    implement: 'Describe the project. The team splits it into parallel work.',
    plan: 'Describe the project. The team plans first, then waits for your approval.',
    design: 'Describe the screen. One design pass, then the team builds it.',
  },
};

const COMBINATIONS: Array<{
  agent: AgentKind;
  mode: ModeKind;
  outcome: string;
}> = [
  {
    agent: 'single',
    mode: 'implement',
    outcome: 'One agent builds it. This is the default today.',
  },
  {
    agent: 'single',
    mode: 'plan',
    outcome:
      'One agent investigates and proposes a plan, waits for approval, then builds.',
  },
  {
    agent: 'single',
    mode: 'design',
    outcome: 'One agent produces the design, then builds from it.',
  },
  {
    agent: 'workforce',
    mode: 'implement',
    outcome: 'The team splits the work and builds in parallel.',
  },
  {
    agent: 'workforce',
    mode: 'plan',
    outcome:
      'The team plans first, you approve, then it splits the build across agents.',
  },
  {
    agent: 'workforce',
    mode: 'design',
    outcome:
      'One design pass first, then the team builds from it. The agent never changes.',
  },
];

const pillShell = cn(
  'inline-flex max-w-[190px] min-w-0 shrink items-center gap-1.5 rounded-xl px-2 py-1',
  'bg-ds-bg-neutral-default-default text-ds-text-neutral-default-default'
);

function optionOf<T extends string>(
  options: ControlOption<T>[],
  value: T
): ControlOption<T> {
  return options.find((option) => option.value === value) ?? options[0];
}

function PillContent<T extends string>({
  option,
  compact,
}: {
  option: ControlOption<T>;
  compact: boolean;
}) {
  const Icon = option.icon;
  return (
    <span className="inline-flex min-h-[1.25rem] min-w-0 items-center gap-1.5 overflow-hidden">
      <Icon
        className="size-3.5 shrink-0"
        strokeWidth={2}
        aria-hidden
      />
      <span className="truncate !text-label-xs font-semibold">
        {compact ? option.shortLabel : option.label}
      </span>
    </span>
  );
}

interface ControlPillProps<T extends string> {
  category: 'Agent' | 'Mode';
  options: ControlOption<T>[];
  value: T;
  onChange?: (value: T) => void;
  compact?: boolean;
  menuWidthClass?: string;
  menuNote?: string;
}

function ControlPill<T extends string>({
  category,
  options,
  value,
  onChange,
  compact = false,
  menuWidthClass = 'w-[268px]',
  menuNote,
}: ControlPillProps<T>) {
  const current = optionOf(options, value);
  const ariaLabel = `${category}: ${current.label}`;

  if (!onChange) {
    return (
      <div
        role="status"
        aria-label={ariaLabel}
        title={compact ? current.label : undefined}
        className={cn(pillShell, 'pointer-events-none', compact && 'min-h-11')}
      >
        <PillContent option={current} compact={compact} />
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
          title={compact ? current.label : undefined}
          className={cn(
            pillShell,
            compact && 'min-h-11',
            'cursor-pointer border-0 text-left',
            'hover:bg-ds-bg-neutral-subtle-default data-[state=open]:bg-ds-bg-neutral-subtle-default',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ds-border-neutral-strong-default focus-visible:ring-offset-2 focus-visible:ring-offset-ds-bg-neutral-default-default'
          )}
        >
          <PillContent option={current} compact={compact} />
          <ChevronDown
            className="size-3 shrink-0 opacity-60"
            strokeWidth={2}
            aria-hidden
          />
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
            {category === 'Agent' ? 'Who does the work.' : 'How it works.'}
          </p>
        </div>
        <div
          className="mx-1 my-1 h-px bg-ds-border-neutral-default-default"
          aria-hidden
        />
        {options.map((option) => {
          const Icon = option.icon;
          const active = option.value === value;
          return (
            <DropdownMenuItem
              key={option.value}
              aria-checked={active}
              className="items-start gap-2 py-2"
              onSelect={() => onChange(option.value)}
            >
              <Icon
                className="mt-0.5 size-4 shrink-0 text-ds-icon-neutral-default-default"
                strokeWidth={2}
                aria-hidden
              />
              <span className="min-w-0 flex-1">
                <span className="block text-body-sm font-semibold">
                  {option.label}
                </span>
                <span className="mt-0.5 block text-body-sm leading-snug text-ds-text-neutral-muted-default">
                  {option.description}
                </span>
              </span>
              {active && <Check className="mt-0.5 size-4 shrink-0" aria-hidden />}
            </DropdownMenuItem>
          );
        })}
        {menuNote && (
          <div className="mt-1 border-0 border-t border-solid border-ds-border-neutral-default-default px-2 pb-1 pt-2">
            <p className="text-body-sm leading-snug text-ds-text-neutral-muted-default">
              {menuNote}
            </p>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function RunArrow() {
  return (
    <ArrowRight
      className="size-3 shrink-0 text-ds-text-neutral-subtle-default"
      strokeWidth={2}
      aria-hidden
    />
  );
}

interface AgentModeControlProps {
  agent: AgentKind;
  mode: ModeKind;
  onAgentChange?: (agent: AgentKind) => void;
  onModeChange?: (mode: ModeKind) => void;
  compact?: boolean;
  className?: string;
}

function AgentModeControl({
  agent,
  mode,
  onAgentChange,
  onModeChange,
  compact = false,
  className,
}: AgentModeControlProps) {
  return (
    <div className={cn('inline-flex min-w-0 items-center gap-1', className)}>
      <ControlPill
        category="Agent"
        options={AGENT_OPTIONS}
        value={agent}
        onChange={onAgentChange}
        compact={compact}
        menuWidthClass="w-[268px]"
        menuNote="Every mode can run on either agent."
      />
      <RunArrow />
      <ControlPill
        category="Mode"
        options={MODE_OPTIONS}
        value={mode}
        onChange={onModeChange}
        compact={compact}
        menuWidthClass="w-[280px]"
        menuNote="A mode can change mid-run. The agent stays the same."
      />
    </div>
  );
}

function ComposerMock({
  initialAgent = 'single',
  initialMode = 'implement',
  className,
}: {
  initialAgent?: AgentKind;
  initialMode?: ModeKind;
  className?: string;
}) {
  const [agent, setAgent] = useState<AgentKind>(initialAgent);
  const [mode, setMode] = useState<ModeKind>(initialMode);
  const [footerRef, compact] = useIsCompactWidth<HTMLDivElement>(440);

  return (
    <div
      className={cn(
        'w-full rounded-2xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-subtle-default p-3',
        className
      )}
    >
      <p className="min-h-[56px] px-0.5 text-body-sm leading-relaxed text-ds-text-neutral-subtle-default">
        {PLACEHOLDERS[agent][mode]}
      </p>
      <div className="mt-1 flex items-center gap-1 text-ds-text-neutral-muted-default">
        {[Paperclip, Hammer, WandSparkles].map((Icon, index) => (
          <span
            key={index}
            className="flex size-7 items-center justify-center rounded-lg"
          >
            <Icon className="size-4" strokeWidth={1.75} aria-hidden />
          </span>
        ))}
      </div>
      <div
        ref={footerRef}
        className="mt-2 flex min-w-0 items-center justify-between gap-2"
      >
        <AgentModeControl
          agent={agent}
          mode={mode}
          onAgentChange={setAgent}
          onModeChange={setMode}
          compact={compact}
        />
        <span
          aria-label="Model: Sonnet 4.5"
          className="inline-flex min-w-0 shrink items-center gap-1.5 rounded-xl bg-ds-bg-neutral-default-default px-2 py-1 !text-label-xs font-semibold text-ds-text-neutral-muted-default"
        >
          <Sparkles className="size-3.5 shrink-0" strokeWidth={2} aria-hidden />
          {!compact && <span className="truncate">Sonnet 4.5</span>}
        </span>
      </div>
    </div>
  );
}

function Scene({
  children,
  widthClass = 'max-w-[680px]',
  className,
  align = 'center',
}: {
  children: ReactNode;
  widthClass?: string;
  className?: string;
  align?: 'center' | 'start';
}) {
  return (
    <div
      className={cn(
        'flex min-h-screen w-full flex-col bg-ds-bg-neutral-muted-default p-4 sm:p-6',
        align === 'center' ? 'justify-center' : 'justify-start'
      )}
    >
      <div className={cn('mx-auto w-full', widthClass, className)}>
        {children}
      </div>
    </div>
  );
}

function CombinationRow({
  agent,
  mode,
  outcome,
}: {
  agent: AgentKind;
  mode: ModeKind;
  outcome: string;
}) {
  return (
    <div className="rounded-xl border border-solid border-ds-border-neutral-subtle-default bg-ds-bg-neutral-default-default px-3 py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <ControlPill
          category="Agent"
          options={AGENT_OPTIONS}
          value={agent}
          compact={false}
        />
        <RunArrow />
        <ControlPill
          category="Mode"
          options={MODE_OPTIONS}
          value={mode}
          compact={false}
        />
      </div>
      <p className="mt-1.5 text-body-sm leading-snug text-ds-text-neutral-muted-default">
        {outcome}
      </p>
    </div>
  );
}

type Tone = 'done' | 'active' | 'queued';

function TimelineRow({
  icon: Icon,
  tone,
  title,
  meta,
  last = false,
}: {
  icon: LucideIcon;
  tone: Tone;
  title: string;
  meta: string;
  last?: boolean;
}) {
  return (
    <div className="relative flex gap-3 pb-4 last:pb-0">
      {!last && (
        <span
          className="absolute bottom-0 left-[13px] top-7 w-px bg-ds-bg-neutral-strong-default"
          aria-hidden
        />
      )}
      <span
        className={cn(
          'relative z-10 flex size-7 shrink-0 items-center justify-center rounded-full border border-solid',
          tone === 'done' &&
            'border-ds-border-neutral-default-default bg-ds-bg-success-subtle-default',
          tone === 'active' &&
            'border-ds-border-brand-default-default bg-ds-bg-brand-default-default',
          tone === 'queued' &&
            'border-ds-border-neutral-subtle-default bg-ds-bg-neutral-subtle-default'
        )}
      >
        <Icon
          className={cn(
            'size-3.5',
            tone === 'done' && 'text-ds-text-success-strong-default',
            tone === 'active' && 'text-ds-text-brand-inverse-default',
            tone === 'queued' && 'text-ds-text-neutral-subtle-default'
          )}
          strokeWidth={2}
          aria-hidden
        />
      </span>
      <div className="min-w-0 flex-1 pt-0.5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <p className="text-body-sm font-semibold text-ds-text-neutral-default-default">
            {title}
          </p>
          {tone === 'active' && (
            <span className="inline-flex items-center gap-1 !text-label-xs font-semibold text-ds-text-neutral-muted-default">
              <span
                className="size-1.5 rounded-full bg-ds-bg-brand-default-default"
                aria-hidden
              />
              In progress
            </span>
          )}
        </div>
        <p className="mt-0.5 text-body-sm leading-snug text-ds-text-neutral-muted-default">
          {meta}
        </p>
      </div>
    </div>
  );
}

const meta: Meta = {
  title: 'Workspace/AgentAndMode',
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
};

export default meta;

type Story = StoryObj;

export const Composer: Story = {
  render: () => (
    <Scene>
      <ComposerMock />
      <p className="mt-3 text-body-sm leading-snug text-ds-text-neutral-muted-default">
        Two controls: the agent on the left, the mode on the right. The arrow
        reads as “runs in”, so the pair reads as a sentence.
      </p>
    </Scene>
  ),
};

export const AgentMenu: Story = {
  render: () => (
    <Scene>
      <ComposerMock />
    </Scene>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole('button', {
      name: /Agent: Single Agent/i,
    });
    await userEvent.click(trigger);
    const menu = await within(document.body).findByRole('menu');
    await expect(
      within(menu).getByText('Every mode can run on either agent.')
    ).toBeInTheDocument();
  },
};

export const ModeMenu: Story = {
  render: () => (
    <Scene>
      <ComposerMock />
    </Scene>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole('button', {
      name: /Mode: Implement/i,
    });
    await userEvent.click(trigger);
    const menu = await within(document.body).findByRole('menu');
    await expect(
      within(menu).getByText(
        'A mode can change mid-run. The agent stays the same.'
      )
    ).toBeInTheDocument();
  },
};

export const WorkforcePlan: Story = {
  render: () => (
    <Scene>
      <p className="mb-3 text-body-sm leading-snug text-ds-text-neutral-muted-default">
        The case that broke the old menu: a workforce that plans first, waits
        for your approval, then designs and implements.
      </p>
      <ComposerMock initialAgent="workforce" initialMode="plan" />
    </Scene>
  ),
};

export const Combinations: Story = {
  render: () => (
    <Scene align="start">
      <div className="mb-4">
        <h2 className="text-body-md font-semibold text-ds-text-neutral-default-default">
          Agent picks who works. Mode picks how.
        </h2>
        <p className="mt-1 text-body-sm leading-snug text-ds-text-neutral-muted-default">
          Every agent can run every mode. A run can move through several modes
          without changing the agent.
        </p>
      </div>
      <div className="space-y-2">
        {COMBINATIONS.map(({ agent, mode, outcome }) => (
          <CombinationRow
            key={`${agent}-${mode}`}
            agent={agent}
            mode={mode}
            outcome={outcome}
          />
        ))}
      </div>
    </Scene>
  ),
};

export const ModeFlow: Story = {
  render: () => (
    <Scene widthClass="max-w-[560px]" align="start">
      <div className="rounded-2xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-default-default p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="!text-label-xs font-semibold uppercase tracking-wide text-ds-text-neutral-subtle-default">
              Run
            </p>
            <h2 className="mt-0.5 text-body-md font-semibold text-ds-text-neutral-default-default">
              Dream journal
            </h2>
          </div>
          <AgentModeControl agent="workforce" mode="design" compact />
        </div>

        <p className="mt-3 text-body-sm leading-snug text-ds-text-neutral-muted-default">
          Workforce throughout. Only the mode moved: Plan, approved, Design,
          Implement.
        </p>

        <div className="mt-4 border-t border-solid border-ds-border-neutral-subtle-default pt-4">
          <TimelineRow
            icon={ClipboardList}
            tone="done"
            title="Planned 4 steps"
            meta="Read 6 files and proposed 3 edits. Nothing written yet."
          />
          <TimelineRow
            icon={Check}
            tone="done"
            title="Plan approved"
            meta="You approved at 12:04. Scope stayed the same."
          />
          <TimelineRow
            icon={Palette}
            tone="active"
            title="Designing the journal screens"
            meta="Juice, one direction, about 2 minutes."
          />
          <TimelineRow
            icon={Hammer}
            tone="queued"
            title="Build from the plan and the design"
            meta="Starts when the design lands. Still the same workforce."
            last
          />
        </div>
      </div>
    </Scene>
  ),
};

export const Compact: Story = {
  render: () => (
    <Scene widthClass="max-w-[360px]">
      <ComposerMock initialAgent="workforce" initialMode="design" />
      <p className="mt-3 text-body-sm leading-snug text-ds-text-neutral-muted-default">
        Narrow composer: the model name drops first, then the agent label
        shortens. Both triggers keep their full name for screen readers and
        tooltips.
      </p>
    </Scene>
  ),
};
