// Copyright (c) 2026 Simon Ugorji
// SPDX-License-Identifier: Apache-2.0

import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import { ProjectModeToggle } from '@/components/Workspace/ProjectModeToggle';
import { WorkspaceDesignHint } from '@/components/Workspace/WorkspaceDesignHint';
import {
  SessionAgent,
  SessionRunMode,
  type SessionAgentType,
  type SessionRunModeType,
} from '@/types/constants';

const meta: Meta = {
  title: 'Workspace/SessionMode',
};

export default meta;

type Story = StoryObj;

function ToggleHarness({
  initialAgent,
  initialMode,
  compact = false,
}: {
  initialAgent: SessionAgentType;
  initialMode: SessionRunModeType;
  compact?: boolean;
}) {
  const [agent, setAgent] = useState<SessionAgentType>(initialAgent);
  const [runMode, setRunMode] = useState<SessionRunModeType>(initialMode);
  return (
    <div className="w-full max-w-[420px] rounded-xl bg-ds-bg-neutral-default-default p-3">
      <ProjectModeToggle
        agent={agent}
        runMode={runMode}
        onAgentChange={setAgent}
        onRunModeChange={setRunMode}
        compact={compact}
      />
    </div>
  );
}

export const SingleAgent: Story = {
  render: () => (
    <ToggleHarness
      initialAgent={SessionAgent.SINGLE_AGENT}
      initialMode={SessionRunMode.IMPLEMENT}
    />
  ),
};

export const Design: Story = {
  render: () => (
    <ToggleHarness
      initialAgent={SessionAgent.SINGLE_AGENT}
      initialMode={SessionRunMode.DESIGN}
    />
  ),
};

export const Compact: Story = {
  render: () => (
    <ToggleHarness
      initialAgent={SessionAgent.SINGLE_AGENT}
      initialMode={SessionRunMode.IMPLEMENT}
      compact
    />
  ),
};

export const MenuOpen: Story = {
  render: () => (
    <ToggleHarness
      initialAgent={SessionAgent.SINGLE_AGENT}
      initialMode={SessionRunMode.IMPLEMENT}
    />
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const trigger = await canvas.findByRole('button', { name: /Agent/i });
    await userEvent.click(trigger);
    const menu = await within(document.body).findByRole('menu');
    await expect(menu).toBeInTheDocument();
  },
};

export const DesignHint: Story = {
  render: () => (
    <div className="flex w-full max-w-[420px] justify-center p-3">
      <WorkspaceDesignHint />
    </div>
  ),
};
