// ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========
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
// ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/http', () => ({ proxyFetchGet: vi.fn() }));
vi.mock('@/lib/replay', () => ({
  buildTaskQuestionsById: () => ({}),
  computeProjectFreshnessAnchor: () => 1,
}));
vi.mock('@/lib/sessionNavLead', () => ({
  getSessionNavLeadFromHistoryProject: () => ({ kind: 'idle' }),
  resolveProjectNavLeadPresentation: () => ({ kind: 'idle' }),
}));

import { proxyFetchGet } from '@/api/http';
import { ensureProjectLoaded } from './projectNav';

const groupedResponse = {
  project_id: 'project-1',
  project_name: 'Test conversation',
  last_prompt: 'hello',
  tasks: [
    {
      task_id: 'project-1',
      id: 1,
      question: 'hello',
      status: 2,
      created_at: '2026-12-29T00:00:00Z',
    },
  ],
};

const makeStore = (tasks: Array<{ messages?: unknown[] }>) => ({
  getProjectById: () => ({ id: 'project-1', metadata: {} }),
  peekActiveChatStore: () => ({ getState: () => ({ tasks }) }),
  appendInitChatStore: vi.fn(),
  setProjectNavLead: vi.fn(),
  loadProjectFromHistory: vi.fn(async () => 'project-1'),
  updateProject: vi.fn(),
});

describe('ensureProjectLoaded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(proxyFetchGet).mockResolvedValue(groupedResponse);
  });

  it('reloads a project whose chat store is still empty', async () => {
    const store = makeStore([{ messages: [] }]);

    await ensureProjectLoaded(store as never, 'project-1');

    expect(proxyFetchGet).toHaveBeenCalledWith(
      '/api/v1/chat/histories/grouped/project-1',
      { include_tasks: true }
    );
    expect(store.loadProjectFromHistory).toHaveBeenCalledTimes(1);
  });

  it('skips loading when the conversation is already rendered', async () => {
    const store = makeStore([{ messages: [{ id: 'm1' }] }]);

    await ensureProjectLoaded(store as never, 'project-1');

    expect(proxyFetchGet).not.toHaveBeenCalled();
    expect(store.loadProjectFromHistory).not.toHaveBeenCalled();
  });

  it('does not append another chat store when history is empty', async () => {
    vi.mocked(proxyFetchGet).mockResolvedValue({ tasks: [] });
    const store = makeStore([{ messages: [] }]);

    await ensureProjectLoaded(store as never, 'project-1');

    expect(store.appendInitChatStore).not.toHaveBeenCalled();
  });
});
