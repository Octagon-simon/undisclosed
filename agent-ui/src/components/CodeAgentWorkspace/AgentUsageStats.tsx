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
 * Agent overview / usage screen for the embedded panel. Aggregates the user's
 * LLM activity from the chat-history grouped endpoint — total tokens, number of
 * conversations and runs, completion — plus a per-conversation breakdown. A
 * lightweight "how much am I using" surface (the Antigravity-style overview).
 */

import {
  DEFAULT_PROXY_READ_TIMEOUT_MS,
  proxyFetchGetWithTimeout,
} from '@/api/http';
import { ensureProjectLoaded } from '@/components/ProjectPageSidebar/projectNav';
import { useFeedbackStore } from '@/store/feedbackStore';
import { useProjectRuntimeStore } from '@/store/projectRuntimeStore';
import { useSpaceStore } from '@/store/spaceStore';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  Layers,
  Loader2,
  MessagesSquare,
  ThumbsDown,
  ThumbsUp,
  Zap,
} from 'lucide-react';
import { useEffect, useState } from 'react';

interface GroupedProject {
  project_id: string;
  project_name?: string;
  last_prompt?: string;
  total_tokens?: number;
  task_count?: number;
  total_completed_tasks?: number;
  /** ISO timestamp of the most recent task — server sorts by this. */
  latest_task_date?: string;
  space_id?: string;
  /** Present when the request asks for tasks; tasks[0] is the opening turn. */
  tasks?: Array<{ question?: string | null }>;
}

type UsageSort = 'recent' | 'tokens' | 'runs';

const SORT_OPTIONS: { value: UsageSort; label: string }[] = [
  { value: 'recent', label: 'Recent' },
  { value: 'tokens', label: 'Tokens' },
  { value: 'runs', label: 'Runs' },
];

/**
 * A meaningful label for a conversation. The server names untitled conversations
 * "Project <id>" (unhelpful). Fall back to the conversation's OPENING prompt
 * (tasks[0].question) — the same thing the history sidebar titles it by — so a
 * row here matches what the user sees there. Last prompt is a final fallback.
 */
function conversationLabel(p: GroupedProject): string {
  const name = (p.project_name ?? '').trim();
  const isPlaceholder =
    !name || /^project\s+[\d-]+$/i.test(name) || /^new project$/i.test(name);
  if (!isPlaceholder) return name;
  const firstPrompt = (p.tasks?.[0]?.question ?? '').trim();
  const lastPrompt = (p.last_prompt ?? '').trim();
  return firstPrompt || lastPrompt || 'Untitled conversation';
}
interface GroupedResponse {
  projects?: GroupedProject[];
  total_projects?: number;
  total_tasks?: number;
  total_tokens?: number;
}

function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

function StatCard({
  icon: Icon,
  label,
  value,
}: {
  icon: typeof Zap;
  label: string;
  value: string;
}) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-3">
      <div className="flex items-center gap-1.5 text-ds-text-neutral-subtle-default">
        <Icon size={14} aria-hidden className="shrink-0" />
        <span className="text-label-xs">{label}</span>
      </div>
      <span className="text-heading-h5 font-bold tabular-nums text-ds-text-neutral-default-default">
        {value}
      </span>
    </div>
  );
}

/**
 * Aggregate thumbs-up/down the user gave to agent answers — a "how well did the
 * agent do" read-out. Derived live from the feedback store (same source the
 * per-answer thumbs write to), so voting anywhere updates this immediately.
 */
function FeedbackSummary() {
  const map = useFeedbackStore((s) => s.map);
  const hydrate = useFeedbackStore((s) => s.hydrate);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  const entries = Object.values(map);
  let up = 0;
  let down = 0;
  for (const e of entries) {
    if (e.rating === 'up') up++;
    else if (e.rating === 'down') down++;
  }
  const total = up + down;
  const satisfaction = total > 0 ? Math.round((up / total) * 100) : null;

  return (
    <div className="mt-4">
      <div className="mb-1.5 text-label-xs font-medium uppercase tracking-wide text-ds-text-neutral-subtle-default">
        Agent feedback
      </div>
      <div className="flex flex-col gap-2 rounded-xl border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-3">
        {total === 0 ? (
          <div className="text-label-xs text-ds-text-neutral-subtle-default">
            No ratings yet. Use 👍 / 👎 under an agent answer.
          </div>
        ) : (
          <>
            <div className="flex items-baseline justify-between">
              <span className="text-heading-h5 font-bold tabular-nums text-ds-text-neutral-default-default">
                {satisfaction}% positive
              </span>
              <span className="text-label-xs tabular-nums text-ds-text-neutral-subtle-default">
                {total} rated
              </span>
            </div>
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1 text-label-sm tabular-nums text-ds-text-neutral-default-default">
                <ThumbsUp
                  size={14}
                  aria-hidden
                  className="text-ds-text-success-default-default"
                />
                {up}
              </span>
              <span className="flex items-center gap-1 text-label-sm tabular-nums text-ds-text-neutral-default-default">
                <ThumbsDown
                  size={14}
                  aria-hidden
                  className="text-ds-text-error-default-default"
                />
                {down}
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export default function AgentUsageStats({
  onOpenConversation,
}: {
  /** Open a conversation (switch the panel back to the chat view). */
  onOpenConversation?: () => void;
} = {}) {
  // Scope the overview to the CURRENT workspace, matching the History sidebar
  // (which filters by the active folder Space). Without space_id the grouped
  // endpoint returns every conversation across all folders.
  const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
  const projectStore = useProjectRuntimeStore();
  const [sort, setSort] = useState<UsageSort>('recent');

  // Open the clicked conversation — same path the History panel uses
  // (setActiveProject → pin last-visited → ensure loaded → switch to chat view).
  const handleOpenConversation = async (projectId: string) => {
    projectStore.setActiveProject(projectId);
    if (activeSpaceId) {
      useSpaceStore.getState().setLastVisitedProject(activeSpaceId, projectId);
    }
    try {
      await ensureProjectLoaded(projectStore, projectId);
    } catch (error) {
      console.warn(
        `[AgentUsageStats] Failed to load conversation ${projectId}:`,
        error
      );
    }
    onOpenConversation?.();
  };

  const { data, isLoading, isError, error, refetch, isFetching } =
    useQuery<GroupedResponse>({
      queryKey: ['agent-usage-grouped', activeSpaceId ?? null],
      queryFn: () =>
        proxyFetchGetWithTimeout('/api/v1/chat/histories/grouped', {
          page: 1,
          size: 200,
          // Need tasks[0].question to title auto-named conversations by their
          // opening prompt (matching the history sidebar).
          include_tasks: true,
          ...(activeSpaceId ? { space_id: activeSpaceId } : {}),
        }),
      staleTime: 30_000,
      // the request is already deadline-bound, so a silent retry chain would
      // only stretch the wait; the Refresh button is the retry
      retry: false,
    });

  const projects = (data?.projects ?? []).slice().sort((a, b) => {
    if (sort === 'tokens') return (b.total_tokens ?? 0) - (a.total_tokens ?? 0);
    if (sort === 'runs') return (b.task_count ?? 0) - (a.task_count ?? 0);
    // 'recent' — newest activity first (server already returns this order, but
    // sort defensively in case the payload order changes).
    return (b.latest_task_date ?? '').localeCompare(a.latest_task_date ?? '');
  });
  const totalTokens =
    data?.total_tokens ??
    projects.reduce((s, p) => s + (p.total_tokens ?? 0), 0);
  const totalRuns =
    data?.total_tasks ?? projects.reduce((s, p) => s + (p.task_count ?? 0), 0);
  const totalProjects = data?.total_projects ?? projects.length;
  const completed = projects.reduce(
    (s, p) => s + (p.total_completed_tasks ?? 0),
    0
  );

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto px-3 py-3">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-body-sm font-bold text-ds-text-neutral-default-default">
          Usage overview
        </h2>
        <button
          type="button"
          onClick={() => refetch()}
          className="flex items-center gap-1 rounded-md px-2 py-1 text-label-xs text-[var(--theia-descriptionForeground,var(--theia-foreground))] outline-none transition-colors hover:bg-[var(--theia-list-hoverBackground)]"
        >
          {isFetching ? (
            <Loader2 size={12} className="animate-spin" aria-hidden />
          ) : null}
          Refresh
        </button>
      </div>

      {isLoading ? (
        <div className="flex flex-1 items-center justify-center">
          <Loader2
            className="h-5 w-5 animate-spin text-ds-icon-neutral-subtle-default"
            aria-hidden
          />
        </div>
      ) : isError ? (
        <div className="flex flex-1 items-center justify-center p-6 text-center text-label-xs text-ds-text-neutral-subtle-default">
          {(error as { name?: string } | null)?.name === 'TimeoutError'
            ? `The brain did not answer in ${Math.round(
                DEFAULT_PROXY_READ_TIMEOUT_MS / 1000
              )} s. Try refreshing.`
            : `Couldn't load usage. Try refreshing.`}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">
            <StatCard
              icon={Zap}
              label="Tokens used"
              value={formatCompact(totalTokens)}
            />
            <StatCard
              icon={Activity}
              label="Runs"
              value={formatCompact(totalRuns)}
            />
            <StatCard
              icon={MessagesSquare}
              label="Conversations"
              value={formatCompact(totalProjects)}
            />
            <StatCard
              icon={Layers}
              label="Completed"
              value={formatCompact(completed)}
            />
          </div>

          <FeedbackSummary />

          <div className="mt-4">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-label-xs font-medium uppercase tracking-wide text-ds-text-neutral-subtle-default">
                By conversation
              </span>
              <label className="flex items-center gap-1 text-label-xs text-ds-text-neutral-subtle-default">
                <span>Sort</span>
                <select
                  value={sort}
                  onChange={(e) => setSort(e.target.value as UsageSort)}
                  className="rounded-md border border-solid border-ds-border-neutral-subtle-default bg-ds-bg-neutral-subtle-default px-1.5 py-0.5 text-label-xs text-ds-text-neutral-default-default outline-none"
                >
                  {SORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {projects.length === 0 ? (
              <div className="rounded-lg border border-solid border-ds-border-neutral-default-default bg-ds-bg-neutral-muted-default px-3 py-4 text-center text-label-xs text-ds-text-neutral-subtle-default">
                No activity yet.
              </div>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {projects.slice(0, 40).map((p) => (
                  <li key={p.project_id}>
                    <button
                      type="button"
                      onClick={() => void handleOpenConversation(p.project_id)}
                      title={conversationLabel(p)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none transition-colors hover:bg-ds-bg-neutral-muted-default focus-visible:ring-2 focus-visible:ring-ds-ring-neutral-subtle-default"
                    >
                      <span className="min-w-0 flex-1 truncate text-label-sm text-ds-text-neutral-default-default">
                        {conversationLabel(p)}
                      </span>
                      <span className="shrink-0 text-label-xs tabular-nums text-ds-text-neutral-subtle-default">
                        {formatCompact(p.total_tokens ?? 0)} tok
                      </span>
                      <span className="shrink-0 rounded-full bg-ds-bg-neutral-subtle-default px-1.5 py-0.5 text-label-xs tabular-nums text-ds-text-neutral-subtle-default">
                        {p.task_count ?? 0} run{(p.task_count ?? 0) === 1 ? '' : 's'}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </div>
  );
}
