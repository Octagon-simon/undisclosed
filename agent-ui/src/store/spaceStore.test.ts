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

import { setOpenFolderRoot } from '@/lib/openFolder';
import type { ServerProject } from '@/service/spaceApi';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSessionPreviewSlice, usePageTabStore } from './pageTabStore';
import {
  SPACE_SCHEMA_VERSION,
  type Space,
  type SpaceSourceType,
  useSpaceStore,
} from './spaceStore';

const authStoreMock = vi.hoisted(() => ({
  state: {
    user_id: 2,
    email: 'new@example.com',
  },
}));

vi.mock('@/store/authStore', () => {
  const state = () => authStoreMock.state;
  return {
    getAuthStore: state,
    useAuthStore: Object.assign(state, {
      getState: state,
      persist: undefined,
    }),
  };
});

vi.mock('@/api/http', () => ({
  proxyFetchGet: vi.fn().mockResolvedValue({ projects: [] }),
  proxyFetchGetWithTimeout: vi.fn().mockResolvedValue({ projects: [] }),
}));

vi.mock('@/service/spaceApi', () => ({
  proxyCreateSpace: vi.fn(),
  proxyEnsureLegacySpace: vi.fn(),
  proxyFetchSpaceProjects: vi.fn(),
  proxyFetchSpaces: vi.fn(),
}));

vi.mock('@/service/workspaceApi', () => ({
  reconcileWorkspaceBindings: vi.fn().mockResolvedValue(undefined),
}));

const SPACE_STORE_KEY = 'eigent-space-store';

type StoredSpaceState = {
  activeSpaceId?: string | null;
  activeSpaceIdByWorkspaceRoot?: Record<string, string>;
  spaces?: Record<string, Space>;
  projectsBySpaceId?: Record<string, Record<string, { id: string }>>;
  projectIdIndex?: Record<string, string>;
};

const readStoredSpaceState = () =>
  (
    JSON.parse(localStorage.getItem(SPACE_STORE_KEY) ?? '{}') as {
      state?: StoredSpaceState;
    }
  ).state ?? {};

const makeSpace = (
  id: string,
  name: string,
  sourceType: SpaceSourceType,
  userId = '2',
  metadata?: Space['metadata']
): Space => ({
  id,
  name,
  userId,
  sourceType,
  rootPath: null,
  rootFingerprint: null,
  status: 'active',
  schemaVersion: SPACE_SCHEMA_VERSION,
  createdAt: 1,
  updatedAt: 1,
  metadata,
});

const makeServerProject = (
  id: string,
  spaceId: string,
  status: ServerProject['status'] = 'active'
): ServerProject => ({
  id,
  user_id: '2',
  space_id: spaceId,
  name: `Project ${id}`,
  status,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
});

describe('spaceStore user scoping', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    setOpenFolderRoot(undefined);
    localStorage.removeItem(SPACE_STORE_KEY);
    const spaceApi = await import('@/service/spaceApi');
    vi.mocked(spaceApi.proxyFetchSpaces).mockResolvedValue([]);
    vi.mocked(spaceApi.proxyFetchSpaceProjects).mockResolvedValue([]);
    vi.mocked(spaceApi.proxyCreateSpace).mockResolvedValue(
      makeSpace('space_created', 'Untitled Space', 'blank')
    );
    vi.mocked(spaceApi.proxyEnsureLegacySpace).mockResolvedValue(
      makeSpace('legacy_2', 'Legacy Space', 'legacy', '2', { legacy: true })
    );
    authStoreMock.state = {
      email: 'new@example.com',
      user_id: 2,
    };
    globalThis.electronAPI = {
      ...globalThis.electronAPI,
      terminalDispose: vi.fn().mockResolvedValue({ success: true }),
    };
    usePageTabStore.setState({
      sessionPreviewProjectId: null,
      sessionPreviewByProject: {},
    });
    useSpaceStore.setState({
      activeSpaceId: 'space_old_blank',
      activeSpaceIdByWorkspaceRoot: {},
      spaces: {
        space_old_blank: {
          id: 'space_old_blank',
          name: 'Untitled Space',
          userId: '1',
          sourceType: 'blank',
          status: 'active',
          schemaVersion: SPACE_SCHEMA_VERSION,
          createdAt: 1,
          updatedAt: 3,
        },
        legacy_1: {
          id: 'legacy_1',
          name: 'Legacy Space',
          userId: '1',
          sourceType: 'legacy',
          status: 'active',
          schemaVersion: SPACE_SCHEMA_VERSION,
          createdAt: 1,
          updatedAt: 2,
          metadata: { legacy: true },
        },
        space_new_blank: {
          id: 'space_new_blank',
          name: 'Untitled Space',
          userId: '2',
          sourceType: 'blank',
          status: 'active',
          schemaVersion: SPACE_SCHEMA_VERSION,
          createdAt: 1,
          updatedAt: 4,
        },
      },
      lastVisitedProjectBySpace: {
        space_old_blank: 'project_old',
        space_new_blank: 'project_new',
      },
      projectsBySpaceId: {
        space_old_blank: {
          project_old: {
            id: 'project_old',
            userId: '1',
            spaceId: 'space_old_blank',
            name: 'Old project',
            status: 'active',
            createdAt: 1,
            updatedAt: 1,
          },
        },
        space_new_blank: {
          project_new: {
            id: 'project_new',
            userId: '2',
            spaceId: 'space_new_blank',
            name: 'New project',
            status: 'active',
            createdAt: 1,
            updatedAt: 1,
          },
        },
      },
      projectIdIndex: {
        project_old: 'space_old_blank',
        project_new: 'space_new_blank',
      },
      projectsSyncedAt: {
        space_old_blank: 100,
        legacy_1: 100,
        space_new_blank: 200,
      },
    });
  });

  it('disposes project preview shells when their Space is deleted', () => {
    const pageTabs = usePageTabStore.getState();
    pageTabs.setSessionPreviewProject('project_old');
    pageTabs.toggleSessionPreview();
    pageTabs.choosePreviewTabType(
      getSessionPreviewSlice(usePageTabStore.getState()).activeTabId!,
      'terminal'
    );
    const terminal = getSessionPreviewSlice(usePageTabStore.getState()).tabs[0];
    const shellId = terminal.type === 'terminal' ? terminal.shellId : undefined;

    useSpaceStore.getState().deleteSpace('space_old_blank');

    expect(globalThis.electronAPI.terminalDispose).toHaveBeenCalledWith(
      shellId
    );
    expect(
      usePageTabStore.getState().sessionPreviewByProject.project_old
    ).toBeUndefined();
  });

  it('removes spaces and project metadata from the previous signed-in user', () => {
    useSpaceStore.getState().resetForUser(2);

    const state = useSpaceStore.getState();
    expect(Object.keys(state.spaces)).toEqual(['space_new_blank']);
    expect(state.activeSpaceId).toBe('space_new_blank');
    expect(Object.keys(state.projectsBySpaceId)).toEqual(['space_new_blank']);
    expect(state.projectIdIndex).toEqual({ project_new: 'space_new_blank' });
    expect(state.lastVisitedProjectBySpace).toEqual({
      space_new_blank: 'project_new',
    });
    expect(state.projectsSyncedAt).toEqual({ space_new_blank: 200 });
  });

  it('hydrates new accounts with one blank space and hides empty legacy rows', async () => {
    const spaceApi = await import('@/service/spaceApi');
    vi.mocked(spaceApi.proxyFetchSpaces).mockResolvedValue([
      makeSpace('legacy_2', 'Legacy Space', 'legacy', '2', { legacy: true }),
    ]);
    vi.mocked(spaceApi.proxyCreateSpace).mockResolvedValue(
      makeSpace('space_new_blank', 'Untitled Space', 'blank')
    );

    await useSpaceStore.getState().hydrateFromServer(2);

    const state = useSpaceStore.getState();
    expect(spaceApi.proxyFetchSpaceProjects).toHaveBeenCalledWith('legacy_2');
    expect(spaceApi.proxyCreateSpace).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Untitled Space',
        source_type: 'blank',
      })
    );
    expect(Object.keys(state.spaces)).toEqual(['space_new_blank']);
    expect(state.activeSpaceId).toBe('space_new_blank');
  });

  it('keeps the previously selected active space when hydrating existing spaces', async () => {
    const spaceApi = await import('@/service/spaceApi');
    vi.mocked(spaceApi.proxyFetchSpaces).mockResolvedValue([
      makeSpace('space_recent', 'Recent Space', 'blank', '2'),
      makeSpace('space_selected', 'Selected Space', 'blank', '2'),
    ]);
    useSpaceStore.setState({
      activeSpaceId: 'space_selected',
      projectsSyncedAt: {
        space_selected: Date.now(),
      },
    });

    await useSpaceStore.getState().hydrateFromServer(2);

    const state = useSpaceStore.getState();
    expect(spaceApi.proxyCreateSpace).not.toHaveBeenCalled();
    expect(Object.keys(state.spaces).sort()).toEqual([
      'space_recent',
      'space_selected',
    ]);
    expect(state.activeSpaceId).toBe('space_selected');
  });

  it('creates a blank space for legacy migrations and selects it on first hydrate', async () => {
    const spaceApi = await import('@/service/spaceApi');
    vi.mocked(spaceApi.proxyFetchSpaces).mockResolvedValue([
      makeSpace('legacy_2', 'Legacy Space', 'legacy', '2', { legacy: true }),
    ]);
    vi.mocked(spaceApi.proxyFetchSpaceProjects).mockImplementation(
      async (spaceId) =>
        spaceId === 'legacy_2'
          ? [makeServerProject('project_legacy', 'legacy_2')]
          : []
    );
    vi.mocked(spaceApi.proxyCreateSpace).mockResolvedValue(
      makeSpace('space_migration_blank', 'Untitled Space', 'blank')
    );
    useSpaceStore.setState({
      activeSpaceId: 'legacy_2',
    });

    await useSpaceStore.getState().hydrateFromServer(2);

    const state = useSpaceStore.getState();
    expect(spaceApi.proxyCreateSpace).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'Untitled Space',
        source_type: 'blank',
      })
    );
    expect(Object.keys(state.spaces).sort()).toEqual([
      'legacy_2',
      'space_migration_blank',
    ]);
    expect(state.activeSpaceId).toBe('space_migration_blank');
  });

  it('persists the active space per workspace root', () => {
    useSpaceStore.setState({
      activeSpaceId: null,
      activeSpaceIdByWorkspaceRoot: {},
      spaces: {
        space_alpha: makeSpace('space_alpha', 'Alpha', 'folder', '2'),
        space_beta: makeSpace('space_beta', 'Beta', 'folder', '2'),
      },
      projectsSyncedAt: {
        space_alpha: Date.now(),
        space_beta: Date.now(),
      },
    });

    setOpenFolderRoot('/workspace/alpha');
    useSpaceStore.getState().setActiveSpace('space_alpha');
    setOpenFolderRoot('/workspace/beta');
    useSpaceStore.getState().setActiveSpace('space_beta');

    const stored = readStoredSpaceState();
    expect(stored.activeSpaceIdByWorkspaceRoot).toEqual({
      '/workspace/alpha': 'space_alpha',
      '/workspace/beta': 'space_beta',
    });
    expect(stored.activeSpaceId).toBeUndefined();
  });

  it('merges shared maps from another window instead of replacing them', () => {
    const envKey = useSpaceStore.getState().storageEnvironmentKey;
    localStorage.setItem(
      SPACE_STORE_KEY,
      JSON.stringify({
        state: {
          storageEnvironmentKey: envKey,
          activeSpaceIdByWorkspaceRoot: { '/workspace/alpha': 'space_alpha' },
          spaces: {
            space_alpha: makeSpace('space_alpha', 'Alpha', 'folder', '2'),
          },
          projectsBySpaceId: {
            space_alpha: {
              project_alpha: {
                id: 'project_alpha',
                userId: '2',
                spaceId: 'space_alpha',
                name: 'Alpha project',
                status: 'active',
                createdAt: 1,
                updatedAt: 1,
              },
            },
          },
          projectIdIndex: { project_alpha: 'space_alpha' },
          lastVisitedProjectBySpace: { space_alpha: 'project_alpha' },
        },
        version: 3,
      })
    );
    setOpenFolderRoot('/workspace/beta');
    useSpaceStore.setState({
      activeSpaceId: null,
      activeSpaceIdByWorkspaceRoot: {},
      spaces: {
        space_beta: makeSpace('space_beta', 'Beta', 'folder', '2'),
      },
      projectsBySpaceId: {},
      projectIdIndex: {},
      lastVisitedProjectBySpace: {},
      projectsSyncedAt: { space_beta: Date.now() },
    });
    useSpaceStore.getState().setActiveSpace('space_beta');

    const stored = readStoredSpaceState();
    expect(Object.keys(stored.spaces ?? {}).sort()).toEqual([
      'space_alpha',
      'space_beta',
    ]);
    expect(stored.projectsBySpaceId?.space_alpha).toBeDefined();
    expect(stored.projectIdIndex).toEqual({ project_alpha: 'space_alpha' });
    expect(stored.activeSpaceIdByWorkspaceRoot).toEqual({
      '/workspace/alpha': 'space_alpha',
      '/workspace/beta': 'space_beta',
    });
  });

  it('restores the active space for the current workspace root on rehydrate', async () => {
    const envKey = useSpaceStore.getState().storageEnvironmentKey;
    localStorage.setItem(
      SPACE_STORE_KEY,
      JSON.stringify({
        state: {
          storageEnvironmentKey: envKey,
          activeSpaceIdByWorkspaceRoot: {
            '/workspace/alpha': 'space_alpha',
            '/workspace/beta': 'space_beta',
          },
          spaces: {
            space_alpha: makeSpace('space_alpha', 'Alpha', 'folder', '2'),
            space_beta: makeSpace('space_beta', 'Beta', 'folder', '2'),
          },
          projectsBySpaceId: {},
          projectIdIndex: {},
          lastVisitedProjectBySpace: {},
        },
        version: 3,
      })
    );

    setOpenFolderRoot('/workspace/alpha');
    await useSpaceStore.persist.rehydrate();
    expect(useSpaceStore.getState().activeSpaceId).toBe('space_alpha');

    setOpenFolderRoot('/workspace/beta');
    await useSpaceStore.persist.rehydrate();
    expect(useSpaceStore.getState().activeSpaceId).toBe('space_beta');
  });

  it('removes entries deleted in this window from the shared store', () => {
    useSpaceStore.getState().deleteSpace('space_old_blank');

    const stored = readStoredSpaceState();
    expect(stored.spaces?.space_old_blank).toBeUndefined();
    expect(stored.projectsBySpaceId?.space_old_blank).toBeUndefined();
    expect(stored.projectIdIndex?.project_old).toBeUndefined();
  });

  it('hydrates the folder space for the open workspace root as active', async () => {
    const spaceApi = await import('@/service/spaceApi');
    vi.mocked(spaceApi.proxyFetchSpaces).mockResolvedValue([
      {
        ...makeSpace('space_alpha', 'Alpha', 'folder', '2'),
        rootPath: '/workspace/alpha',
      },
      {
        ...makeSpace('space_beta', 'Beta', 'folder', '2'),
        rootPath: '/workspace/beta',
      },
    ]);
    setOpenFolderRoot('/workspace/alpha');
    useSpaceStore.setState({
      activeSpaceId: 'space_beta',
      activeSpaceIdByWorkspaceRoot: {},
      spaces: {},
      projectsSyncedAt: { space_alpha: Date.now() },
    });

    await useSpaceStore.getState().hydrateFromServer(2);

    const state = useSpaceStore.getState();
    expect(state.activeSpaceId).toBe('space_alpha');
    expect(
      state.activeSpaceIdByWorkspaceRoot['/workspace/alpha']
    ).toBe('space_alpha');
  });
});
