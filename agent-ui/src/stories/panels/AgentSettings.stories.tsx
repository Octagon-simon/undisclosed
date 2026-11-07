// Copyright (c) 2026 Simon Ugorji
// SPDX-License-Identifier: Apache-2.0

import type { Meta, StoryObj } from '@storybook/react-vite';

// Side-effect import: the panel uses `useTranslation`, which Storybook does not
// initialise on its own.
import '@/i18n';

import AgentSettings from '@/components/CodeAgentWorkspace/AgentSettings';
import { HostProvider, type AppHost } from '@/host';

const folders = [
  { id: 'memory', label: 'Memory', path: '/Users/you/.undisclosed/memory' },
  { id: 'chats', label: 'Chats', path: '/Users/you/.undisclosed/turns' },
  {
    id: 'workspace',
    label: 'Workspace',
    path: '/Users/you/.undisclosed/workspace',
  },
  { id: 'skills', label: 'Skills', path: '/Users/you/.undisclosed/skills' },
  { id: 'logs', label: 'Logs', path: '/Users/you/.undisclosed/logs' },
  { id: 'root', label: 'All app data', path: '/Users/you/.undisclosed' },
] as const;

const host: AppHost = {
  electronAPI: null,
  ipcRenderer: null,
  importFromVSCode: async (kind) => ({
    kind,
    found: true,
    cancelled: false,
    total: 0,
    applied: 0,
    skipped: 0,
    unavailable: [],
  }),
  getLocalDataFolders: async () =>
    folders.map((folder) => ({
      ...folder,
      description: '',
      displayPath: folder.path.replace('/Users/you', '~'),
    })),
  openLocalDataFolder: () => undefined,
};

/**
 * The settings screen as the editor mounts it in the agent panel: a ~400px
 * right rail. Check the local data rows wrap/truncate instead of pushing the
 * panel wider.
 */
const meta = {
  title: 'Panels/Agent Settings',
  component: AgentSettings,
  decorators: [
    (Story) => (
      <HostProvider host={host}>
        <div className="w-full max-w-[400px] bg-ds-bg-neutral-default-default">
          <Story />
        </div>
      </HostProvider>
    ),
  ],
} satisfies Meta<typeof AgentSettings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
