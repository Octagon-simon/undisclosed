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
 * History body for the editor-first agent panel: the conversation list (the
 * former left-nav "projects" list) that *replaces* the panel's conversation
 * view. Selecting a conversation activates + hydrates it and returns to the
 * conversation view. Reuses the same `ProjectNavList` + shared `projectNav`
 * derivation as the classic sidebar, so the two never drift.
 */

import SearchInput from '@/components/Dashboard/SearchInput';
import { ProjectNavList } from '@/components/ProjectPageSidebar/ProjectNavList';
import {
  buildNavProjects,
  ensureProjectLoaded,
} from '@/components/ProjectPageSidebar/projectNav';
import { useProjectNavActions } from '@/components/ProjectPageSidebar/useProjectNavActions';
import {
  searchConversationMessages,
  type ConversationSearchResult,
} from '@/service/historyApi';
import { useMessageScrollStore } from '@/store/chatScrollStore';
import { useProjectRuntimeStore } from '@/store/projectRuntimeStore';
import {
  getVisibleProjectMetasForSpace,
  useSpaceStore,
} from '@/store/spaceStore';
import { Loader2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

export default function AgentPanelHistory({
  onSelected,
  onNewProject,
}: {
  /** Called after a conversation is activated so the panel can leave History. */
  onSelected: () => void;
  /** Start a fresh conversation (same handler as the header `+ New`). */
  onNewProject: () => void;
}) {
  const { t } = useTranslation();
  const projectStore = useProjectRuntimeStore();
  const activeProjectId = useProjectRuntimeStore((s) => s.activeProjectId);
  const navLeadByProjectId = useProjectRuntimeStore(
    (s) => s.navLeadByProjectId
  );
  const historyLoadingProjectIds = useProjectRuntimeStore(
    (s) => s.historyLoadingProjectIds
  );
  const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
  const projectsBySpaceId = useSpaceStore((s) => s.projectsBySpaceId);
  const lastVisitedProjectBySpace = useSpaceStore(
    (s) => s.lastVisitedProjectBySpace
  );
  const {
    pinnedProjectIds,
    handlePinProject,
    requestDeleteProject,
    requestAchieveProject,
    requestRenameProject,
    dialogs,
  } = useProjectNavActions();

  // Titles are generated server-side a few seconds into a run (from the first
  // message), and single-agent runs don't push a live title event — so a fresh
  // conversation stays "New Project" in the store until something re-reads the
  // server. Opening History is exactly that moment: pull the latest project
  // names for the active folder so titles aren't stale.
  useEffect(() => {
    if (!activeSpaceId) return;
    void useSpaceStore.getState().syncProjectsFromServer(activeSpaceId);
  }, [activeSpaceId]);

  // Manual refresh: same server pull as on-open, for when a title/new run
  // landed after History was already open (mirrors the Usage overview button).
  const [isRefreshing, setIsRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      if (activeSpaceId) {
        await useSpaceStore.getState().syncProjectsFromServer(activeSpaceId);
      } else {
        // No active space (e.g. the brain was down at launch so bootstrap
        // failed). Re-run workspace bootstrap to resolve spaces + the active
        // project, then this panel re-renders with the recovered space.
        const reboot = (
          window as unknown as {
            __UNDISCLOSED_REBOOTSTRAP__?: () => Promise<void>;
          }
        ).__UNDISCLOSED_REBOOTSTRAP__;
        if (reboot) {
          await reboot();
        }
      }
    } finally {
      setIsRefreshing(false);
    }
  }, [activeSpaceId, isRefreshing]);

  // Order the conversation list by recency. `getVisibleProjectMetasForSpace`
  // returns creation order, which is wrong for a history list: a long-lived
  // chat you just sent a message in would sink below a fresh, empty one.
  // Float the folder's last-visited chat to the very top (that is the one the
  // user last opened), then order the rest newest-activity-first using the
  // server's project `updated_at` (bumped as turns land), falling back to
  // creation time when a project has no server timestamp yet.
  const projectMetas = useMemo(() => {
    const lastVisitedProjectId = activeSpaceId
      ? lastVisitedProjectBySpace[activeSpaceId]
      : undefined;
    return getVisibleProjectMetasForSpace(
      projectsBySpaceId,
      activeSpaceId
    ).sort((a, b) => {
      if (a.id === lastVisitedProjectId) return -1;
      if (b.id === lastVisitedProjectId) return 1;
      return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
    });
  }, [projectsBySpaceId, activeSpaceId, lastVisitedProjectBySpace]);

  const [searchQuery, setSearchQuery] = useState('');
  const [deepResults, setDeepResults] = useState<ConversationSearchResult[]>([]);
  const [resultsQuery, setResultsQuery] = useState('');

  const navProjects = useMemo(
    () =>
      buildNavProjects({
        projectMetas,
        navLeadByProjectId,
        historyLoadingProjectIds,
        pinnedProjectIds,
        projectStore,
        newProjectLabel: t('layout.new-project'),
      }),
    [
      projectMetas,
      navLeadByProjectId,
      historyLoadingProjectIds,
      pinnedProjectIds,
      projectStore,
      t,
    ]
  );

  const trimmedQuery = searchQuery.trim();
  const titleQuery = trimmedQuery.toLowerCase();

  // Titles filter instantly and locally; message bodies need the brain's index.
  const deepSearchActive = trimmedQuery.length >= 2;
  const searchPending = deepSearchActive && resultsQuery !== trimmedQuery;

  useEffect(() => {
    if (trimmedQuery.length < 2) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      if (cancelled) return;
      const results = await searchConversationMessages(
        trimmedQuery,
        activeSpaceId
      );
      if (cancelled) return;
      setDeepResults(results);
      setResultsQuery(trimmedQuery);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trimmedQuery, activeSpaceId]);

  const titleMatches = useMemo(
    () =>
      titleQuery
        ? navProjects.filter((project) =>
            project.title.toLowerCase().includes(titleQuery)
          )
        : navProjects,
    [navProjects, titleQuery]
  );

  // Only conversations the panel can actually show are worth rendering, and a
  // conversation that already has a message hit must not repeat as a title hit.
  const messageResults = useMemo(() => {
    const titleByProjectId = new Map(
      navProjects.map((project) => [project.id, project.title])
    );
    const seen = new Set<string>();
    if (!deepSearchActive || searchPending) return [];
    return deepResults.flatMap((result) => {
      const title = titleByProjectId.get(result.project_id);
      if (!title || seen.has(result.project_id)) return [];
      seen.add(result.project_id);
      return [{ ...result, title }];
    });
  }, [deepResults, navProjects, deepSearchActive, searchPending]);

  const titleOnlyMatches = useMemo(() => {
    const matchedIds = new Set(
      messageResults.map((result) => result.project_id)
    );
    return titleMatches.filter((project) => !matchedIds.has(project.id));
  }, [titleMatches, messageResults]);

  const hasSearchResults =
    messageResults.length > 0 || titleOnlyMatches.length > 0;

  const handleSelect = async (projectId: string, messageId?: string) => {
    // remember the matched message so the transcript can scroll to it once the
    // conversation has hydrated; a plain conversation pick clears any stale one
    if (messageId) {
      useMessageScrollStore.getState().request(projectId, messageId);
    } else {
      useMessageScrollStore.getState().clear();
    }
    projectStore.setActiveProject(projectId);
    // Pin this conversation as the folder's last-visited so a later folder
    // switch resumes THIS exact conversation (not just the most recent one).
    // setActiveProject records it too, but only when the project shell already
    // carries its spaceId — recording it here with the current active space is
    // an explicit guarantee.
    if (activeSpaceId) {
      useSpaceStore.getState().setLastVisitedProject(activeSpaceId, projectId);
    }
    await ensureProjectLoaded(projectStore, projectId);
    onSelected();
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="mb-2 flex items-center justify-between px-3 pt-3">
        <h2 className="text-body-sm font-bold text-ds-text-neutral-default-default">
          {t('layout.history', 'History')}
        </h2>
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isRefreshing}
          className="flex items-center gap-1 rounded-md px-2 py-1 text-label-xs text-[var(--theia-descriptionForeground,var(--theia-foreground))] outline-none transition-colors hover:bg-[var(--theia-list-hoverBackground)] disabled:opacity-50"
        >
          {isRefreshing ? (
            <Loader2 size={12} className="animate-spin" aria-hidden />
          ) : null}
          {t('layout.refresh', 'Refresh')}
        </button>
      </div>
      {navProjects.length > 0 ? (
        <div className="px-3 pb-3">
          <SearchInput
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={t(
              'layout.search-conversations',
              'Search conversations...'
            )}
          />
        </div>
      ) : null}
      {navProjects.length === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center">
          <div className="text-label-xs text-ds-text-neutral-subtle-default">
            No conversations yet. Start one with{' '}
            <span className="font-semibold text-ds-text-neutral-default-default">
              + New
            </span>
            .
          </div>
        </div>
      ) : !trimmedQuery ? (
        <ProjectNavList
          className="flex min-h-0 flex-1 flex-col"
          projects={navProjects}
          activeProjectId={activeProjectId}
          onProjectClick={handleSelect}
          onDeleteProject={requestDeleteProject}
          onAchieveProject={requestAchieveProject}
          onRenameProject={requestRenameProject}
          onPinProject={handlePinProject}
          onNewProject={onNewProject}
          folded={false}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {searchPending ? (
            <div className="flex items-center gap-1 px-3 pb-1 text-label-xs text-ds-text-neutral-subtle-default">
              <Loader2 size={12} className="animate-spin" aria-hidden />
              {t('layout.searching', 'Searching...')}
            </div>
          ) : null}
          {!searchPending && !hasSearchResults ? (
            <div className="flex flex-1 items-center justify-center p-6 text-center">
              <div className="text-label-xs text-ds-text-neutral-subtle-default">
                {t('layout.search-no-results')}
              </div>
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
              {messageResults.length > 0 ? (
                <div className="mb-2">
                  <div className="px-2 pb-1 pt-2 text-label-xs font-semibold uppercase tracking-wide text-ds-text-neutral-subtle-default">
                    {t('layout.search-message-matches', 'Matching messages')}
                  </div>
                  {messageResults.map((result) => (
                    <button
                      key={result.project_id}
                      type="button"
                      onClick={() =>
                        void handleSelect(
                          result.project_id,
                          result.matches[0]?.message_id
                        )
                      }
                      className="w-full rounded-md px-2 py-1.5 text-left outline-none transition-colors hover:bg-[var(--theia-list-hoverBackground)] focus-visible:bg-[var(--theia-list-hoverBackground)]"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 truncate text-label-xs font-semibold text-ds-text-neutral-default-default">
                          {result.title}
                        </span>
                        {result.match_count > 1 ? (
                          <span className="shrink-0 text-label-xs text-ds-text-neutral-subtle-default">
                            {result.match_count}
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 line-clamp-2 break-words text-label-xs leading-relaxed text-ds-text-neutral-subtle-default">
                        <HighlightedSnippet
                          text={result.matches[0]?.snippet ?? ''}
                        />
                      </div>
                    </button>
                  ))}
                </div>
              ) : null}
              {titleOnlyMatches.length > 0 ? (
                <div>
                  <div className="px-2 pb-1 pt-2 text-label-xs font-semibold uppercase tracking-wide text-ds-text-neutral-subtle-default">
                    {t('layout.search-title-matches', 'Matching titles')}
                  </div>
                  {titleOnlyMatches.map((project) => (
                    <button
                      key={project.id}
                      type="button"
                      onClick={() => void handleSelect(project.id)}
                      className="w-full truncate rounded-md px-2 py-1.5 text-left text-label-xs font-semibold text-ds-text-neutral-default-default outline-none transition-colors hover:bg-[var(--theia-list-hoverBackground)] focus-visible:bg-[var(--theia-list-hoverBackground)]"
                    >
                      {project.title}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
      {dialogs}
    </div>
  );
}

// the brain wraps matched terms in \u0002 / \u0003 so no markup has to be trusted
function HighlightedSnippet({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  let open = text.indexOf('\u0002');
  while (open !== -1) {
    const close = text.indexOf('\u0003', open + 1);
    if (close === -1) break;
    if (open > cursor) parts.push(text.slice(cursor, open));
    parts.push(
      <mark
        key={open}
        className="bg-transparent font-semibold text-ds-text-neutral-default-default"
      >
        {text.slice(open + 1, close)}
      </mark>
    );
    cursor = close + 1;
    open = text.indexOf('\u0002', cursor);
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return <>{parts}</>;
}
