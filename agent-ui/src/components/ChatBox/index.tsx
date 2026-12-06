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
  fetchDelete,
  fetchPost,
  proxyFetchDelete,
  proxyFetchGet,
  uploadFileToBrain,
} from '@/api/http';
import { isWeb } from '@/client/platform';
import useChatStoreAdapter from '@/hooks/useChatStoreAdapter';
import { useModelConfigCheck } from '@/hooks/useModelConfigCheck';
import { useHost } from '@/host';
import { requestEmbedScreen } from '@/agent-embed/embedNav';
import { useComposerDraft } from '@/agent-embed/composerDraft';
import { generateUniqueId, SITE_URL } from '@/lib';
import {
  buildSelectionPrompt,
  selectionLabel,
} from '@/lib/selectionPrompt';
import {
  isProjectAchieved,
  setProjectAchievedState,
} from '@/lib/projectAchievement';
import {
  isSessionAgentAvailable,
  resolveSessionAgent,
  resolveSessionMode,
  resolveSessionRunMode,
  toSessionMode,
} from '@/lib/sessionMode';
import { inferSessionModeFromTask } from '@/lib/sessionMode';
import {
  estimateContextTokens,
  evaluateContextWindow,
  formatTokenCount,
  resolveContextWindow,
} from '@/lib/contextWindow';
import { Gauge } from 'lucide-react';
import { exportActiveConversationHandoff } from '@/lib/handoff';
import { proxyUpdateTriggerExecution } from '@/service/triggerApi';
import { useAuthStore } from '@/store/authStore';
import {
  buildProjectContinuationContext,
  hasLiveSessionStream,
  resolveChatModelForProject,
} from '@/store/chatStore';
import { usePageTabStore } from '@/store/pageTabStore';
import { useSpaceStore } from '@/store/spaceStore';
import { ExecutionStatus } from '@/types';
import {
  AgentStep,
  ChatTaskStatus,
  SessionMode,
  type SessionAgentType,
  type SessionModeType,
  type SessionRunModeType,
} from '@/types/constants';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import BottomBox from './BottomBox';
import { ContextWindowNotice } from './ContextWindowNotice';
import { ConversationWelcome } from './ConversationWelcome';
import { ApprovalRequestCard } from './MessageItem/ApprovalRequestCard';
import { ProjectChatContainer } from './ProjectChatContainer';
import { PLAN_OVERLAY_SLOT_ID } from './TaskBox/PlanTaskBox';

/** Minimum scroll padding under messages (matches previous ~8rem floor). */
const CHAT_SCROLL_BOTTOM_MIN_PX = 128;
/** Small gap between last message and BottomBox top. */
const CHAT_SCROLL_BOTTOM_GAP_PX = 8;

const USAGE_WARNING_RATIO = 0.75;
const FREE_STARTING_CREDITS = 500;

interface SubscriptionLimitInfo {
  plan_key?: string | null;
  is_trialing?: boolean | null;
  monthly_credits?: number | null;
  trial_daily_credits_limit?: number | null;
  trial_daily_credits_used?: number | null;
  trial_daily_credits_remaining?: number | null;
  trial_total_credits_limit?: number | null;
  trial_total_credits_used?: number | null;
  trial_total_credits_remaining?: number | null;
}

interface UsageLimitBannerState {
  id: string;
  message: string;
  actionLabel: string;
  severity: 'warning' | 'danger';
}

const toFiniteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const usagePercent = (used: number, limit: number) =>
  Math.min(100, Math.max(0, Math.round((used / limit) * 100)));

const buildUsageLimitBannerState = (
  subscription: SubscriptionLimitInfo | null,
  currentCredits: number | null,
  t: (key: string, options?: Record<string, unknown>) => string
): UsageLimitBannerState | null => {
  const actionLabel = t('chat.usage-limit-action');

  if (subscription?.is_trialing) {
    const trialCandidates = [
      {
        id: 'trial-daily',
        warningKey: 'chat.usage-limit-trial-daily-warning',
        exhaustedKey: 'chat.usage-limit-trial-daily-exhausted',
        limit: toFiniteNumber(subscription.trial_daily_credits_limit),
        used: toFiniteNumber(subscription.trial_daily_credits_used),
        remaining: toFiniteNumber(subscription.trial_daily_credits_remaining),
      },
      {
        id: 'trial-total',
        warningKey: 'chat.usage-limit-trial-total-warning',
        exhaustedKey: 'chat.usage-limit-trial-total-exhausted',
        limit: toFiniteNumber(subscription.trial_total_credits_limit),
        used: toFiniteNumber(subscription.trial_total_credits_used),
        remaining: toFiniteNumber(subscription.trial_total_credits_remaining),
      },
    ]
      .map((candidate) => {
        if (!candidate.limit || candidate.limit <= 0 || candidate.used === null)
          return null;

        const remaining =
          candidate.remaining ?? Math.max(candidate.limit - candidate.used, 0);
        const ratio = candidate.used / candidate.limit;
        const exhausted = remaining <= 0 || candidate.used >= candidate.limit;

        if (!exhausted && ratio < USAGE_WARNING_RATIO) return null;

        const percent = usagePercent(candidate.used, candidate.limit);
        return {
          id: `${candidate.id}:${exhausted ? 'exhausted' : 'warning'}`,
          message: t(
            exhausted ? candidate.exhaustedKey : candidate.warningKey,
            {
              percent,
            }
          ),
          actionLabel,
          severity: exhausted ? ('danger' as const) : ('warning' as const),
          ratio,
          exhausted,
        };
      })
      .filter(Boolean)
      .sort((a, b) => {
        if (a!.exhausted !== b!.exhausted) {
          return a!.exhausted ? -1 : 1;
        }
        return b!.ratio - a!.ratio;
      });

    if (trialCandidates[0]) {
      const {
        ratio: _ratio,
        exhausted: _exhausted,
        ...banner
      } = trialCandidates[0];
      return banner;
    }
  }

  if (currentCredits === null) return null;

  if (currentCredits <= 0) {
    const planKey = subscription?.plan_key?.toLowerCase() || 'free';
    return {
      id: `credits-exhausted:${planKey}`,
      message: t(
        planKey === 'free'
          ? 'chat.usage-limit-free-exhausted'
          : 'chat.usage-limit-monthly-exhausted'
      ),
      actionLabel,
      severity: 'danger',
    };
  }

  const planKey = subscription?.plan_key?.toLowerCase() || 'free';
  const limit =
    planKey === 'free'
      ? FREE_STARTING_CREDITS
      : toFiniteNumber(subscription?.monthly_credits);

  if (!limit || limit <= 0) return null;

  const remainingRatio = currentCredits / limit;
  if (remainingRatio > 1 - USAGE_WARNING_RATIO) return null;

  const percent = usagePercent(limit - currentCredits, limit);
  return {
    id: `${planKey === 'free' ? 'free' : 'monthly'}-credits:warning`,
    message: t(
      planKey === 'free'
        ? 'chat.usage-limit-free-warning'
        : 'chat.usage-limit-monthly-warning',
      { percent }
    ),
    actionLabel,
    severity: 'warning',
  };
};
export default function ChatBox(): JSX.Element {
  const [message, setMessage] = useState<string>('');
  const host = useHost();

  // Consume a one-shot composer prefill from the welcome/empty state (embed).
  const composerDraft = useComposerDraft((s) => s.draft);
  const clearComposerDraft = useComposerDraft((s) => s.clearDraft);
  const composerSelection = useComposerDraft((s) => s.selection);
  const clearComposerSelection = useComposerDraft((s) => s.clearSelection);
  const composerFocusRequestId = useComposerDraft((s) => s.focusRequestId);
  useEffect(() => {
    if (composerDraft != null) {
      setMessage(composerDraft);
      clearComposerDraft();
    }
  }, [composerDraft, clearComposerDraft]);

  //Get Chatstore for the active project's task
  const { chatStore, projectStore } = useChatStoreAdapter();

  const { t } = useTranslation();
  const textareaRef = useRef<HTMLDivElement>(null);
  const workspaceChatFocusRequestId = usePageTabStore(
    (s) => s.workspaceChatFocusRequestId
  );
  const activeProjectId = projectStore.activeProjectId;
  const activeProjectMeta = useSpaceStore((s) =>
    activeProjectId ? s.getProjectMeta(activeProjectId) : null
  );
  const updateProjectMeta = useSpaceStore((s) => s.updateProjectMeta);
  const activeProject = activeProjectId
    ? projectStore.getProjectById(activeProjectId)
    : null;
  const activeTask = chatStore?.activeTaskId
    ? chatStore.tasks[chatStore.activeTaskId]
    : undefined;
  // The card subscribes to the vanilla store (`subscribe`/`getState`), not the
  // adapter's snapshot object.
  const approvalChatStore = projectStore.getActiveChatStore();
  // Sending a message starts a new turn, which would discard the pending
  // approval. Block the composer until the card is approved, denied, or
  // dismissed.
  const hasPendingApproval = Boolean(activeTask?.activeApproval);
  // Project mode in three forms: `inferred` is a legacy Run fallback;
  // `effective` always resolves to a concrete mode; `display` stays nullable
  // so a still-loading Project renders empty instead of the wrong mode.
  const inferredSessionMode = inferSessionModeFromTask(activeTask, null);
  const activeProjectMode = activeProjectMeta?.mode ?? activeProject?.mode;
  // Fall back to SINGLE_AGENT (not undefined) so the input footer — and with it
  // the model selector — still renders on reloaded conversations that predate
  // persisted session modes. Without a fallback the whole footer was hidden and
  // users couldn't pick a model on old chats.
  const requestedSessionMode =
    activeProjectMode ?? inferredSessionMode ?? SessionMode.SINGLE_AGENT;
  // Workforce is build-gated. With the flag off a Project persisted as
  // workforce still opens in single-agent mode, so the mode shown is the mode
  // the send path uses. Design mode is always available.
  const effectiveSessionMode = resolveSessionMode(requestedSessionMode);
  // The agent and the run mode are separate choices. The wire mode still holds
  // both: "design" for a design pass, otherwise the chosen agent.
  const sessionAgent = resolveSessionAgent(
    activeProjectMeta?.metadata?.agent,
    requestedSessionMode
  );
  const sessionRunMode = resolveSessionRunMode(requestedSessionMode);
  const ensureActiveProjectMode = useCallback(() => {
    const projectId = projectStore.activeProjectId;
    if (!projectId || activeProjectMode) return;
    updateProjectMeta(projectId, {
      mode: effectiveSessionMode,
      metadata: { agent: sessionAgent },
    });
  }, [
    activeProjectMode,
    effectiveSessionMode,
    sessionAgent,
    projectStore,
    updateProjectMeta,
  ]);
  // Picking an agent keeps the mode; picking a mode keeps the agent.
  const handleAgentChange = useCallback(
    (agent: SessionAgentType) => {
      if (!isSessionAgentAvailable(agent)) return;
      const projectId = projectStore.activeProjectId;
      if (!projectId) return;
      updateProjectMeta(projectId, {
        mode: toSessionMode(agent, sessionRunMode),
        metadata: { agent },
      });
    },
    [projectStore, updateProjectMeta, sessionRunMode]
  );
  const handleRunModeChange = useCallback(
    (mode: SessionRunModeType) => {
      const projectId = projectStore.activeProjectId;
      if (!projectId) return;
      updateProjectMeta(projectId, {
        mode: toSessionMode(sessionAgent, mode),
      });
    },
    [projectStore, updateProjectMeta, sessionAgent]
  );
  const { hasModel, isConfigLoaded, cloudUsageLimitReached } =
    useModelConfigCheck();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const bottomBoxOverlayRef = useRef<HTMLDivElement>(null);
  const [scrollBottomInsetPx, setScrollBottomInsetPx] = useState(
    CHAT_SCROLL_BOTTOM_MIN_PX
  );
  const scrollTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const { modelType, token } = useAuthStore();
  const [subscriptionUsage, setSubscriptionUsage] =
    useState<SubscriptionLimitInfo | null>(null);
  const [currentCredits, setCurrentCredits] = useState<number | null>(null);
  const [dismissedUsageLimitBannerId, setDismissedUsageLimitBannerId] =
    useState<string | null>(null);

  const refreshUsageLimits = useCallback(async () => {
    setSubscriptionUsage(null);
    setCurrentCredits(null);
  }, []);

  const scheduleUsageRefresh = useCallback(() => {
    window.setTimeout(refreshUsageLimits, 2000);
    window.setTimeout(refreshUsageLimits, 15000);
  }, [refreshUsageLimits]);

  const usageLimitBannerState = useMemo(
    () => buildUsageLimitBannerState(subscriptionUsage, currentCredits, t),
    [subscriptionUsage, currentCredits, t]
  );

  const cloudUsageLimitMessage = useMemo(() => {
    if (modelType !== 'cloud' || !cloudUsageLimitReached) return null;
    return [
      usageLimitBannerState?.message ||
        t('chat.usage-limit-trial-daily-exhausted'),
      t('chat.usage-limit-switch-model-hint'),
    ].join(' ');
  }, [modelType, cloudUsageLimitReached, usageLimitBannerState, t]);

  const effectiveUsageLimitBannerState = useMemo(() => {
    if (!cloudUsageLimitMessage) return usageLimitBannerState;

    return {
      id: 'cloud-usage-limit-blocked',
      message: cloudUsageLimitMessage,
      actionLabel:
        usageLimitBannerState?.actionLabel || t('chat.usage-limit-action'),
      severity: 'danger' as const,
    };
  }, [cloudUsageLimitMessage, usageLimitBannerState, t]);

  const usageLimitBanner = useMemo(() => {
    if (
      !effectiveUsageLimitBannerState ||
      effectiveUsageLimitBannerState.id === dismissedUsageLimitBannerId
    ) {
      return null;
    }

    return {
      ...effectiveUsageLimitBannerState,
      onAction: () => {
        window.location.href = `${SITE_URL}/pricing`;
      },
      onDismiss: () => {
        setDismissedUsageLimitBannerId(effectiveUsageLimitBannerState.id);
      },
    };
  }, [effectiveUsageLimitBannerState, dismissedUsageLimitBannerId]);

  useEffect(() => {
    refreshUsageLimits();

    if (modelType !== 'cloud' || !token) return;

    const intervalId = window.setInterval(refreshUsageLimits, 60000);
    window.addEventListener('focus', refreshUsageLimits);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', refreshUsageLimits);
    };
  }, [modelType, token, refreshUsageLimits]);

  const [useCloudModelInDev, setUseCloudModelInDev] = useState(false);

  useEffect(() => {
    // Only show warning message, don't block functionality
    if (
      import.meta.env.VITE_USE_LOCAL_PROXY === 'true' &&
      modelType === 'cloud'
    ) {
      setUseCloudModelInDev(true);
    } else {
      setUseCloudModelInDev(false);
    }
  }, [modelType]);
  useEffect(() => {
    if (workspaceChatFocusRequestId === 0 && composerFocusRequestId === 0) {
      return;
    }
    const focusTimer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 180);
    return () => clearTimeout(focusTimer);
  }, [workspaceChatFocusRequestId, composerFocusRequestId]);

  useEffect(() => {
    proxyFetchGet('/api/v1/configs').catch((err) =>
      console.error('Failed to fetch configs:', err)
    );
  }, []);
  const [searchParams, setSearchParams] = useSearchParams();
  const share_token = searchParams.get('share_token');
  const skill_prompt = searchParams.get('skill_prompt');

  const handleSendRef = useRef<
    ((messageStr?: string, taskId?: string) => Promise<void>) | null
  >(null);
  const autoReplyAttemptRef = useRef<string | null>(null);

  const navigate = useNavigate();

  const handleSelectModel = useCallback(() => {
    // Embedded panel has no app router → request the Models screen explicitly.
    requestEmbedScreen('models');
    navigate('/history?tab=agents');
  }, [navigate]);

  // Task time tracking
  const [, setTaskTime] = useState(
    chatStore?.getFormattedTaskTime(chatStore?.activeTaskId as string) ||
      '00:00'
  );

  const [loading, setLoading] = useState(false);
  const [isPauseResumeLoading, setIsPauseResumeLoading] = useState(false);

  const activeTaskId = chatStore?.activeTaskId;
  const activeAskTask = chatStore?.tasks[activeTaskId as string];
  const activeAsk = activeAskTask?.activeAsk;
  const activeAskMessageId = activeAskTask?.messages.findLast(
    (item) => item.step === AgentStep.ASK
  )?.id;
  const isInteractiveHumanReply =
    activeAskTask?.type !== 'replay' &&
    activeAskTask?.type !== 'share' &&
    activeAskTask?.status !== ChatTaskStatus.FINISHED;
  const activeHumanReplyKey =
    activeTaskId && activeAsk && isInteractiveHumanReply
      ? `${activeTaskId}:${activeAskMessageId || activeAsk}`
      : null;

  // ---- Context-window nudge -------------------------------------------------
  // The gauge is the LATEST request's size (`lastRequestTokens`), not the
  // cumulative `tokens` accumulator: a long chat can pass 1M billed while any
  // single request is tiny, and the window only cares about the live context.
  // The window is resolved per model from the cached provider catalog, with a
  // 1M fallback. This never blocks sending; it points at the token-cheap exit.
  const activeModel = useMemo(() => {
    const selection = activeProjectId
      ? projectStore.getProjectModel(activeProjectId)
      : null;
    // BYOK/local only: the pinned custom/local provider row's `model_type` is the
    // model whose window we resolve, scoped to its provider (`model_platform` ===
    // the per-provider cache key). (The cloud/codex ids are being retired.)
    return {
      modelId: selection?.model_type || null,
      providerId: selection?.model_platform || null,
    };
  }, [activeProjectId, projectStore]);

  const contextWindowTokens = useMemo(
    () =>
      resolveContextWindow(activeModel.modelId, {
        providerId: activeModel.providerId,
      }),
    [activeModel.modelId, activeModel.providerId]
  );

  // Context "used" must be STABLE across a multi-turn conversation. Each turn is
  // its own task, and `lastRequestTokens` (Brain request_usage) is per-task and
  // resets to 0 when a fresh follow-up task starts — so reading only the active
  // task made the gauge jump (e.g. 120K -> 66.7K -> …) as turns switched. Use the
  // PEAK reported request size across ALL tasks in the conversation (context only
  // grows, so the largest request so far is the right proxy and never drops), and
  // fall back to a transcript estimate only when nothing has been reported yet
  // (e.g. a reopened conversation before its first turn runs).
  const usedTokens = useMemo(() => {
    const tasks = Object.values(chatStore?.tasks || {}) as Array<{
      lastRequestTokens?: number;
    }>;
    let maxReported = 0;
    for (const tk of tasks) {
      const r = tk?.lastRequestTokens ?? 0;
      if (r > maxReported) maxReported = r;
    }
    if (maxReported > 0) return maxReported;
    return estimateContextTokens(activeTask);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatStore?.tasks, activeTask]);

  const contextEval = useMemo(
    () => evaluateContextWindow(usedTokens, contextWindowTokens),
    [usedTokens, contextWindowTokens]
  );

  // Cumulative tokens SPENT in this whole conversation (a Cline-style running
  // total for the sticky pill) — the sum of every task's `tokens` accumulator
  // (each turn's input+output added up in the SSE handler). This differs from
  // `usedTokens` above, which is the current CONTEXT size (peak single request):
  // spend grows unbounded across turns, context is capped by the window. On a
  // freshly reopened conversation nothing has run yet so the sum is 0 — fall
  // back to the transcript estimate so the pill is never a bare 0.
  const conversationTokens = useMemo(() => {
    const tasks = Object.values(chatStore?.tasks || {}) as Array<{
      tokens?: number;
    }>;
    const sum = tasks.reduce((acc, t) => acc + (t?.tokens || 0), 0);
    return sum > 0 ? sum : usedTokens;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatStore?.tasks, usedTokens]);

  const [contextWindowNotice, setContextWindowNotice] = useState<{
    id: string;
    used: number;
    window: number;
    level: 'warn' | 'critical';
  } | null>(null);
  // The last `task:level:window` combo we surfaced, so the nudge fires once per
  // threshold crossing (and re-arms only when it escalates) instead of on every
  // token update.
  const contextNoticeShownRef = useRef<string | null>(null);

  useEffect(() => {
    const level = contextEval.level;
    if (!activeTaskId || level === 'ok') {
      if (level === 'ok') contextNoticeShownRef.current = null;
      return;
    }
    const key = `${activeTaskId}:${level}:${contextWindowTokens}`;
    if (contextNoticeShownRef.current === key) return;
    contextNoticeShownRef.current = key;
    setContextWindowNotice({
      id: key,
      used: contextEval.used,
      window: contextEval.window,
      level,
    });
  }, [activeTaskId, contextEval, contextWindowTokens]);

  const handleGenerateHandoffFromNotice = useCallback(async () => {
    setContextWindowNotice(null);
    const ok = await exportActiveConversationHandoff();
    if (ok) {
      toast.success(
        t('chat.context-window-handoff-ready', {
          defaultValue:
            'Handoff exported. Paste it at the start of a new chat to continue with far fewer tokens.',
        })
      );
    } else {
      toast.info(
        t('chat.context-window-handoff-empty', {
          defaultValue: 'Nothing to hand off yet.',
        })
      );
    }
  }, [t]);

  const handleStartNewChatFromNotice = useCallback(() => {
    setContextWindowNotice(null);
    if (activeProjectId) {
      projectStore.appendInitChatStore(activeProjectId);
    }
  }, [activeProjectId, projectStore]);

  const contextWindowNoticeNode = contextWindowNotice ? (
    <ContextWindowNotice
      id={contextWindowNotice.id}
      used={contextWindowNotice.used}
      windowTokens={contextWindowNotice.window}
      level={contextWindowNotice.level}
      onGenerateHandoff={handleGenerateHandoffFromNotice}
      onStartNewChat={handleStartNewChatFromNotice}
      onDismiss={() => setContextWindowNotice(null)}
    />
  ) : null;

  useEffect(() => {
    if (!chatStore?.activeTaskId) return;
    const interval = setInterval(() => {
      if (chatStore.activeTaskId) {
        setTaskTime(chatStore.getFormattedTaskTime(chatStore.activeTaskId));
      }
    }, 500);
    return () => clearInterval(interval);
  }, [chatStore?.activeTaskId, chatStore]);

  // Ask-human is a genuine "wait for the user" moment: the backend blocks
  // indefinitely on the reply (no tool/step timeout on this path) and keeps the
  // browser/session state alive. We used to auto-send "skip" after 30s, which
  // silently abandoned the question when the user simply hadn't looked yet.
  // That's removed — the prompt now stays until the user actually answers.
  useEffect(() => {
    if (!activeHumanReplyKey || !activeTaskId) {
      autoReplyAttemptRef.current = null;
    }
  }, [activeHumanReplyKey, activeTaskId]);

  const getAllChatStoresMemoized = useMemo(() => {
    if (!projectStore.activeProjectId) return [];
    return projectStore.getAllChatStores(projectStore.activeProjectId);
  }, [projectStore]);

  // Check if any chat store in the project has messages
  const hasAnyMessages = useMemo(() => {
    const hasMessages = (store: typeof chatStore) =>
      !!store &&
      Object.values(store.tasks).some(
        (task) => (task.messages?.length || 0) > 0 || task.hasMessages
      );

    if (hasMessages(chatStore)) return true;

    // Then check all other chat stores in the project
    return getAllChatStoresMemoized.some(({ chatStore: store }) => {
      const state = store.getState();
      return Object.values(state.tasks).some(
        (task) => (task.messages?.length || 0) > 0 || task.hasMessages
      );
    });
  }, [chatStore, getAllChatStoresMemoized]);

  useLayoutEffect(() => {
    if (!chatStore?.activeTaskId || !hasAnyMessages) return;

    const el = bottomBoxOverlayRef.current;
    if (!el) return;

    const measure = () => {
      // Reserve space for the WHOLE bottom cluster, not just the input row.
      // The queued-messages box (and usage banner / picker panels) float
      // above the input via `bottom-full` and are absolutely positioned, so
      // they don't count toward `el`'s own bounding-rect height — measuring
      // only `el` left them covering the latest commands. Span from the top
      // of the floating cluster (when present) down to the input's bottom.
      const wrapperRect = el.getBoundingClientRect();
      const floating = el.querySelector(
        '[data-bottom-floating]'
      ) as HTMLElement | null;
      const top = floating
        ? floating.getBoundingClientRect().top
        : wrapperRect.top;
      const raw = wrapperRect.bottom - top;
      setScrollBottomInsetPx(
        Math.max(
          CHAT_SCROLL_BOTTOM_MIN_PX,
          Math.round(raw) + CHAT_SCROLL_BOTTOM_GAP_PX
        )
      );
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);

    // The floating cluster mounts/unmounts (queued box appears, banner shows)
    // and resizes (queued box expand/collapse) without changing `el` itself.
    // A MutationObserver picks up its mount/unmount; we (re)attach the
    // ResizeObserver to it so those size changes re-trigger the measurement.
    let observedFloating: Element | null = null;
    const syncFloating = () => {
      const floating = el.querySelector('[data-bottom-floating]');
      if (floating !== observedFloating) {
        if (observedFloating) ro.unobserve(observedFloating);
        if (floating) ro.observe(floating);
        observedFloating = floating;
      }
      measure();
    };
    syncFloating();
    const mo = new MutationObserver(syncFloating);
    mo.observe(el, { childList: true, subtree: true });

    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [chatStore?.activeTaskId, hasAnyMessages]);

  const isTaskBusy = useMemo(() => {
    if (!chatStore?.activeTaskId || !chatStore.tasks[chatStore.activeTaskId])
      return false;
    const task = chatStore.tasks[chatStore.activeTaskId];

    return (
      // running or paused
      task.status === ChatTaskStatus.RUNNING ||
      task.status === ChatTaskStatus.PAUSE ||
      // splitting phase
      task.messages.some(
        (m) => m.step === AgentStep.TO_SUB_TASKS && !m.isConfirm
      ) ||
      // skeleton/computing phase
      ((task.status as string) !== ChatTaskStatus.FINISHED &&
        (task.status as string) !== ChatTaskStatus.RUNNING &&
        !task.messages.find((m) => m.step === AgentStep.TO_SUB_TASKS) &&
        !task.hasWaitComfirm &&
        task.messages.length > 0) ||
      task.isTakeControl
    );
  }, [chatStore?.activeTaskId, chatStore?.tasks]);

  const isCloudUsageLimited = modelType === 'cloud' && cloudUsageLimitReached;

  const isInputDisabled = useMemo(() => {
    if (!chatStore?.activeTaskId || !chatStore.tasks[chatStore.activeTaskId])
      return true;

    const task = chatStore.tasks[chatStore.activeTaskId];

    // If ask human is active, allow input
    if (task.activeAsk) return false;

    // A pending command approval owns the run. Any new message would start a
    // fresh turn and throw the approval away.
    if (task.activeApproval) return true;

    if (isCloudUsageLimited) return true;
    if (!hasModel) return true;
    if (useCloudModelInDev) return true;
    if (task.isContextExceeded) return true;

    // Accept follow-up messages while a run is in progress in BOTH modes
    // (queueing). Both backend paths handle it sequentially: single-agent
    // defers the follow-up and runs it as the next turn (emitting a "notice"
    // acknowledgement); workforce's inline streaming loop only pulls the next
    // queued item once the current run finishes. The only case we still block
    // is an active ask-human prompt, which is a different (blocking) flow.
    const canSendWhileBusy = !task.activeAsk;
    if (!canSendWhileBusy && isTaskBusy) return true;

    return false;
  }, [
    chatStore?.activeTaskId,
    chatStore?.tasks,
    isCloudUsageLimited,
    hasModel,
    useCloudModelInDev,
    isTaskBusy,
  ]);

  const handleSendShare = useCallback(
    async (token: string) => {
      if (!chatStore) return;
      if (!token) return;
      if (!projectStore.activeProjectId) {
        console.warn("Can't send share due to no active projectId");
        return;
      }

      // Check model configuration before starting task
      if (!hasModel) {
        if (isCloudUsageLimited) {
          toast.error(
            cloudUsageLimitMessage ||
              t('chat.usage-limit-trial-daily-exhausted')
          );
          return;
        }
        toast.error('Please select a model first.');
        requestEmbedScreen('models');
        navigate('/history?tab=agents');
        return;
      }

      let _token: string = token.split('__')[0];
      let taskId: string = token.split('__')[1];
      chatStore.create(taskId, 'share');
      chatStore.setHasMessages(taskId, true);
      const res = await proxyFetchGet(`/api/v1/chat/share/info/${_token}`);
      if (res?.question) {
        chatStore.addMessages(taskId, {
          id: generateUniqueId(),
          role: 'user',
          content: res.question.split('|')[0],
        });
        try {
          await chatStore.startTask(taskId, 'share', _token, 0.1);
          chatStore.setActiveTaskId(taskId);
          chatStore.handleConfirmTask(
            projectStore.activeProjectId,
            taskId,
            'share'
          );
        } catch (err: any) {
          console.error('Failed to start shared task:', err);
          toast.error(
            err?.message ||
              'Failed to start task. Please check your model configuration.'
          );
        }
      }
    },
    [
      chatStore,
      projectStore.activeProjectId,
      hasModel,
      isCloudUsageLimited,
      cloudUsageLimitMessage,
      navigate,
      t,
    ]
  );

  // Handle skill_prompt from URL - pre-fill message when navigating from Skills page
  useEffect(() => {
    if (skill_prompt) {
      setMessage(skill_prompt);
      // Clear the skill_prompt param from URL after setting the message
      const newSearchParams = new URLSearchParams(searchParams);
      newSearchParams.delete('skill_prompt');
      setSearchParams(newSearchParams, { replace: true });
    }
  }, [skill_prompt, searchParams, setSearchParams]);

  const scrollToBottom = useCallback(() => {
    if (scrollContainerRef.current) {
      setTimeout(() => {
        scrollContainerRef.current!.scrollTo({
          top: scrollContainerRef.current!.scrollHeight + 20,
          behavior: 'smooth',
        });
      }, 200);
    }
  }, []);

  // Handle scrollbar visibility on scroll
  useEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const handleScroll = () => {
      // Add scrolling class
      scrollContainer.classList.add('scrolling');

      // Clear existing timeout
      if (scrollTimeoutRef.current) {
        clearTimeout(scrollTimeoutRef.current);
      }

      // Remove scrolling class after 1 second of no scrolling
      scrollTimeoutRef.current = setTimeout(() => {
        scrollContainer.classList.remove('scrolling');
      }, 1000);
    };

    scrollContainer.addEventListener('scroll', handleScroll);

    return () => {
      scrollContainer.removeEventListener('scroll', handleScroll);
      if (scrollTimeoutRef.current) {
        clearTimeout(scrollTimeoutRef.current);
      }
    };
  }, []);

  const handleSend = async (
    messageStr?: string,
    taskId?: string,
    executionId?: string
  ) => {
    const _taskId = taskId || chatStore.activeTaskId;
    if (message.trim() === '' && !messageStr && !composerSelection) return;

    // Belt and braces with the disabled composer: Enter/queued sends must not
    // reset a turn that is waiting on an approval.
    if (_taskId && chatStore.tasks[_taskId]?.activeApproval) {
      toast.error('Approve or deny the pending command first.');
      return;
    }

    if (!hasModel) {
      if (isCloudUsageLimited) {
        toast.error(
          cloudUsageLimitMessage || t('chat.usage-limit-trial-daily-exhausted')
        );
        return;
      }
      toast.error('Please select a model first.');
      requestEmbedScreen('models');
      navigate('/history?tab=agents');
      return;
    }

    const targetProjectId = projectStore.activeProjectId;
    if (!targetProjectId) {
      toast.error('No active Project selected.');
      return;
    }

    const targetProjectMeta = useSpaceStore
      .getState()
      .getProjectMeta(targetProjectId);
    const shouldResumeProject = isProjectAchieved(targetProjectMeta?.metadata);

    const rawMessageContent = messageStr || message;
    const sentSelections =
      !messageStr && composerSelection ? [{ ...composerSelection }] : undefined;
    let tempMessageContent = rawMessageContent;
    const displayContent = rawMessageContent;
    // The brain gets the path + line range; the transcript shows the same
    // reference as a pill (rendered from `sentSelections`).
    if (!messageStr && composerSelection) {
      const instruction =
        rawMessageContent.trim().length > 0
          ? rawMessageContent
          : 'Read those lines.';
      tempMessageContent =
        buildSelectionPrompt(composerSelection) + instruction;
    }

    if (executionId && targetProjectId) {
      const project = projectStore.getProjectById(targetProjectId);
      const isInQueue = project?.queuedMessages?.some(
        (m) => m.executionId === executionId
      );
      if (isInQueue) {
        console.warn(
          `[handleSend] Skipping message with executionId ${executionId} - already in queue, will be processed by useBackgroundTaskProcessor`
        );
        return;
      }
    }
    chatStore.setHasMessages(_taskId as string, true);
    if (!_taskId) return;

    // Multi-turn support: Check if task is running or planning (splitting/confirm)
    const task = chatStore.tasks[_taskId];
    const requiresHumanReply = Boolean(task?.activeAsk);
    // Both modes queue follow-ups sent while busy: single-agent defers and runs
    // it as the next turn (with a "notice"); workforce's sequential loop pulls
    // it once the current run finishes. Only an active ask-human prompt is a
    // hard block. Mirrors isInputDisabled so the composer and send agree.
    const canSendWhileBusy = !requiresHumanReply;
    const isTaskBusy =
      (task.status === ChatTaskStatus.RUNNING && task.hasMessages) ||
      task.status === ChatTaskStatus.PAUSE ||
      // splitting phase: has to_sub_tasks not confirmed OR skeleton computing
      task.messages.some(
        (m) => m.step === AgentStep.TO_SUB_TASKS && !m.isConfirm
      ) ||
      (!task.messages.find((m) => m.step === AgentStep.TO_SUB_TASKS) &&
        !task.hasWaitComfirm &&
        task.messages.length > 0 &&
        task.status !== ChatTaskStatus.FINISHED) ||
      (!canSendWhileBusy && task.isTakeControl) ||
      // explicit confirm wait while task is pending but card not confirmed yet
      (!!task.messages.find(
        (m) => m.step === AgentStep.TO_SUB_TASKS && !m.isConfirm
      ) &&
        task.status === ChatTaskStatus.PENDING);
    const _isTaskInProgress = ['running', 'pause'].includes(task?.status || '');
    const isReplayChatStore = task?.type === 'replay';
    if (
      !requiresHumanReply &&
      isTaskBusy &&
      !isReplayChatStore &&
      !canSendWhileBusy
    ) {
      toast.error(
        'Current task is in progress. Please wait for it to finish before sending a new request.',
        {
          closeButton: true,
        }
      );
      return;
    }

    if (shouldResumeProject) {
      void setProjectAchievedState({
        projectStore,
        projectId: targetProjectId,
        achieved: false,
      }).catch((error) => {
        console.error('[handleSend] Failed to resume achieved Project:', error);
        toast.error('Failed to persist resumed Project state.');
      });
    }

    if (textareaRef.current) textareaRef.current.style.height = '60px';
    try {
      if (requiresHumanReply) {
        if (activeHumanReplyKey) {
          autoReplyAttemptRef.current = activeHumanReplyKey;
        }
        chatStore.addMessages(_taskId, {
          id: generateUniqueId(),
          role: 'user',
          content: displayContent,
          attaches:
            JSON.parse(JSON.stringify(chatStore.tasks[_taskId]?.attaches)) ||
            [],
        });
        setMessage('');
        clearComposerSelection();

        // Scroll to bottom after adding user message
        setTimeout(() => {
          scrollToBottom();
        }, 200);

        chatStore.setIsPending(_taskId, true);

        const replyResult = await fetchPost(
          `/chat/${targetProjectId}/human-reply`,
          {
            agent: chatStore.tasks[_taskId].activeAsk,
            reply: tempMessageContent,
          }
        );
        if (replyResult?.code === 1) {
          chatStore.setIsPending(_taskId, false);
          chatStore.setActiveAskList(_taskId, []);
          chatStore.setActiveAsk(_taskId, '');
          toast.error(
            replyResult.text || 'This task is no longer waiting for a reply.'
          );
          return;
        }
        chatStore.setAttaches(_taskId, []);
        if (chatStore.tasks[_taskId].askList.length === 0) {
          chatStore.setActiveAsk(_taskId, '');
        } else {
          let activeAskList = chatStore.tasks[_taskId].askList;
          let message = activeAskList.shift();
          chatStore.setActiveAskList(_taskId, [...activeAskList]);
          chatStore.setActiveAsk(
            _taskId,
            message?.agent_name || '',
            message?.content
          );
          chatStore.setIsPending(_taskId, false);
          chatStore.addMessages(_taskId, message!);
        }
      } else {
        // Check if we should continue the conversation or start a new task
        const hasMessages =
          chatStore.tasks[_taskId as string].messages.length > 0;
        const isFinished =
          chatStore.tasks[_taskId as string].status === 'finished';
        const hasWaitComfirm =
          chatStore.tasks[_taskId as string]?.hasWaitComfirm;

        // Check if this task was manually stopped (finished but without natural completion)
        const wasTaskStopped =
          isFinished &&
          !chatStore.tasks[_taskId as string].messages.some(
            (m) => m.step === 'end' // Natural completion has an "end" step message
          );

        // Continue conversation if:
        // 1. Has wait confirm (simple query response) - but not if task was stopped
        // 2. Task is naturally finished (complex task completed) - but not if task was stopped
        // 3. Has any messages but pending (ongoing conversation)
        // 4. Single-agent task currently running - follow-up is injected
        //    into the live agent by the backend (POST /chat/{id})
        const shouldContinueConversation =
          (hasWaitComfirm && !wasTaskStopped) ||
          (isFinished && !wasTaskStopped) ||
          (hasMessages &&
            chatStore.tasks[_taskId as string].status ===
              ChatTaskStatus.PENDING) ||
          // Queue a follow-up during ANY busy phase (running, pausing,
          // splitting, computing), not only exact status===RUNNING — otherwise
          // the send silently no-ops whenever the task is busy but not in the
          // narrow RUNNING state.
          (canSendWhileBusy && hasMessages && isTaskBusy);

        if (shouldContinueConversation) {
          // Check if this is the very first message and task hasn't started
          const hasSimpleResponse = chatStore.tasks[
            _taskId as string
          ].messages.some((m) => m.step === 'wait_confirm');
          const hasComplexTask = chatStore.tasks[
            _taskId as string
          ].messages.some((m) => m.step === 'to_sub_tasks');
          const hasErrorMessage = chatStore.tasks[
            _taskId as string
          ].messages.some(
            (m) => m.role === 'agent' && m.content.startsWith('❌ **Error**:')
          );

          // Only start a new task if: pending, no messages processed yet
          // OR while or after replaying a project
          if (
            // A busy task must be steered/queued, never restarted. This
            // PENDING branch also matches the pre-RUNNING window (messages
            // exist, no todo_state yet); taking it then called startTask,
            // which opened a new stream and superseded (killed) the live turn.
            (!isTaskBusy &&
              chatStore.tasks[_taskId as string].status ===
                ChatTaskStatus.PENDING &&
              !hasSimpleResponse &&
              !hasComplexTask &&
              !isFinished) ||
            chatStore.tasks[_taskId].type === 'replay' ||
            (!isTaskBusy && hasErrorMessage)
          ) {
            setMessage('');
            clearComposerSelection();
            // Pass the message content to startTask instead of adding it to current chatStore
            const attachesToSend =
              JSON.parse(JSON.stringify(chatStore.tasks[_taskId]?.attaches)) ||
              [];
            try {
              ensureActiveProjectMode();
              await chatStore.startTask(
                _taskId,
                undefined,
                undefined,
                undefined,
                tempMessageContent,
                attachesToSend,
                executionId,
                targetProjectId,
                effectiveSessionMode,
                { displayContent, selections: sentSelections }
              );
              chatStore.setAttaches(_taskId, []);
              // If activeTaskId changed (new task created), clear its draft too
              const newActiveId = chatStore.activeTaskId;
              if (newActiveId && newActiveId !== _taskId) {
                chatStore.setAttaches(newActiveId, []);
              }
            } catch (err: any) {
              console.error('Failed to start task:', err);
              toast.error(
                err?.message ||
                  'Failed to start task. Please check your model configuration.'
              );
              return;
            }
            // keep hasWaitComfirm as true so that follow-up improves work as usual
          } else {
            // Continue conversation: simple response, complex task, or finished task
            const attachesForThisTurn = JSON.parse(
              JSON.stringify(chatStore.tasks[_taskId]?.attaches || [])
            );
            const improveAttaches =
              attachesForThisTurn.map(
                (f: { filePath: string }) => f.filePath
              ) || [];

            //Generate nextId in case new chatStore is created to sync with the backend beforehand
            const nextTaskId = generateUniqueId();
            chatStore.setNextTaskId(nextTaskId);
            chatStore.setNextExecutionId(_taskId as string, executionId);
            // Stable id for THIS follow-up's user turn. Recorded on the source
            // task and reused when the turn is (re)placed, so a duplicated
            // `confirmed`/`wait_confirm` can recognise and skip a second copy
            // instead of rendering the same user bubble twice.
            const turnUserId = generateUniqueId();
            chatStore.setNextUserId(_taskId as string, turnUserId);

            // Use improve endpoint (POST /chat/{id}) - {id} is project_id.
            // Resolve the currently selected model so a mid-conversation switch
            // (e.g. model A -> model B) is honored on this follow-up turn.
            const improveModel =
              await resolveChatModelForProject(targetProjectId);

            // Make sure a live consumer exists before enqueuing the turn. After
            // a brain restart or a long idle drop the session's SSE stream is
            // gone; without a consumer the improve POST lands in a queue nobody
            // drains and the agent appears to "stop responding". Re-open a
            // resume stream (attach WITHOUT re-running a turn) so the queued
            // follow-up has somewhere to land.
            // Never re-attach while the task is busy: a resume supersedes the
            // backend consumer, and that cancels the in-flight turn. A running
            // task still has a consumer even when the client registry lost
            // track of it; the steer POST below is enough.
            if (!isTaskBusy && !hasLiveSessionStream(targetProjectId)) {
              try {
                console.debug(
                  '[handleSend] no live session stream; re-attaching before follow-up',
                  { targetProjectId, _taskId }
                );
                await chatStore.startTask(
                  _taskId,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  executionId,
                  targetProjectId,
                  effectiveSessionMode,
                  { preserveTaskId: true, resume: true }
                );
              } catch (reAttachErr) {
                console.error(
                  '[handleSend] failed to re-attach session stream:',
                  reAttachErr
                );
              }
            }

            // The follow-up POST was fire-and-forget: if it rejected (4xx/5xx,
            // network, backend not consuming), the failure was SILENT and the
            // queued pill got stuck forever with no send ever happening — the
            // "message never reaches the agent, stays queued until I retype" bug.
            // Surface failures and drop the stuck pill so a retry is possible.
            fetchPost(`/chat/${targetProjectId}`, {
              question: tempMessageContent,
              task_id: nextTaskId,
              attaches: improveAttaches,
              keep_browser_warm: useAuthStore.getState().keepBrowserWarm,
              project_context: buildProjectContinuationContext(
                targetProjectId,
                nextTaskId
              ),
              target: undefined,
              ...(improveModel
                ? {
                    model_platform: improveModel.model_platform,
                    model_type: improveModel.model_type,
                    api_key: improveModel.api_key,
                    api_url: improveModel.api_url,
                    auth_source: improveModel.auth_source,
                    model_config_dict: improveModel.model_config_dict,
                    extra_params: improveModel.extra_params,
                  }
                : {}),
            })
              .then((res) => {
                console.debug('[handleSend] follow-up (improve) queued', {
                  targetProjectId,
                  nextTaskId,
                  res,
                });
              })
              .catch((err) => {
                console.error(
                  '[handleSend] follow-up (improve) POST failed',
                  err
                );
                toast.error(
                  'Could not send your message to the running task. Please try again.'
                );
                // Remove the stuck "queued" pill so the user isn't blocked.
                try {
                  projectStore.removeQueuedMessage(targetProjectId, nextTaskId);
                } catch {
                  /* pill may not exist (task was idle) */
                }
              });
            chatStore.setIsPending(_taskId, true);
            // Only insert the user message inline when the task is IDLE (its
            // turn starts now). For a QUEUED follow-up (task still busy), adding
            // it here would render it BEFORE the current turn's response —
            // stacking two user messages. Instead we surface it in the pending
            // QueuedBox (a distinct "queued" section below the chat) and let the
            // backend's deferred "confirmed" event insert it into the stream in
            // order when its turn actually runs.
            if (!isTaskBusy) {
              // Fresh turn: wipe any stale live reasoning left over from a
              // previous turn that stalled/was stopped and never fired its
              // "end" event — otherwise the new thinking block would append to
              // the old thoughts.
              chatStore.clearLiveReasoning(_taskId);
              chatStore.clearAcknowledgement(_taskId);
              chatStore.addMessages(_taskId, {
                id: turnUserId,
                role: 'user',
                content: displayContent,
                attaches: attachesForThisTurn,
                selections: sentSelections,
              });
            } else {
              // Display-only queue entry (no executionId, so the background
              // processor ignores it — the direct POST above does the send).
              // Keyed by nextTaskId so we can drop it when its turn starts.
              // The queue row is plain text, so spell the reference out there.
              const queuedContent = composerSelection
                ? [selectionLabel(composerSelection), displayContent]
                    .filter((part) => part.trim().length > 0)
                    .join('\n')
                : displayContent;
              projectStore.addQueuedMessage(
                targetProjectId,
                queuedContent,
                [],
                nextTaskId
              );
            }
            chatStore.setAttaches(_taskId, []);
            setMessage('');
            clearComposerSelection();
          }
        } else {
          setTimeout(() => {
            scrollToBottom();
          }, 200);

          // For the very first message, add it to the current chatStore first, then call startTask
          const attachesToSend =
            JSON.parse(JSON.stringify(chatStore.tasks[_taskId]?.attaches)) ||
            [];
          setMessage('');
          clearComposerSelection();
          try {
            ensureActiveProjectMode();
            await chatStore.startTask(
              _taskId,
              undefined,
              undefined,
              undefined,
              tempMessageContent,
              attachesToSend,
              executionId,
              targetProjectId,
              effectiveSessionMode,
              { displayContent, selections: sentSelections }
            );
            chatStore.setHasWaitComfirm(_taskId as string, true);
            chatStore.setAttaches(_taskId, []);
            // If activeTaskId changed (new task created), clear its draft too
            const newActiveId2 = chatStore.activeTaskId;
            if (newActiveId2 && newActiveId2 !== _taskId) {
              chatStore.setAttaches(newActiveId2, []);
            }
          } catch (err: any) {
            console.error('Failed to start task:', err);
            toast.error(
              err?.message ||
                'Failed to start task. Please check your model configuration.'
            );
            return;
          }
        }
      }
    } catch (error) {
      console.error('error:', error);
    } finally {
      scheduleUsageRefresh();
    }
  };

  // eslint-disable-next-line react-hooks/refs
  handleSendRef.current = handleSend;

  // Reactive queuedMessages for the active project
  const queuedMessages = useMemo(() => {
    const pid = projectStore.activeProjectId;
    if (!pid) return [];
    const project = projectStore.getProjectById(pid);
    return (project?.queuedMessages || []).map((m) => ({
      id: m.task_id,
      content: m.content,
      timestamp: m.timestamp,
    }));
  }, [projectStore]);

  useEffect(() => {
    if (share_token && isConfigLoaded) {
      handleSendShare(share_token);
    }
  }, [share_token, isConfigLoaded, handleSendShare]);

  if (!chatStore) {
    return <div>Loading...</div>;
  }

  const handleConfirmTask = async (taskId?: string) => {
    const _taskId = taskId || chatStore.activeTaskId;
    if (!_taskId || !projectStore.activeProjectId) {
      return;
    }
    setLoading(true);
    await chatStore.handleConfirmTask(projectStore.activeProjectId, _taskId);
    setLoading(false);
  };

  // File selection handler
  const handleFileSelect = async () => {
    try {
      const taskId = chatStore.activeTaskId as string;
      const existingFiles = chatStore.tasks[taskId].attaches || [];

      if (isWeb()) {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.onchange = async () => {
          if (!input.files?.length) {
            return;
          }

          const uploadedFiles: File[] = [];
          for (const selectedFile of Array.from(input.files)) {
            try {
              const result = await uploadFileToBrain(selectedFile);
              uploadedFiles.push({
                fileName: result.filename,
                filePath: result.file_id,
                fileId: result.file_id,
                source: 'upload',
              } as File);
            } catch (error) {
              console.error('Select File Upload Error:', error);
              toast.error(`Failed to upload ${selectedFile.name}`);
            }
          }

          if (uploadedFiles.length === 0) {
            return;
          }

          const files = [
            ...existingFiles,
            ...uploadedFiles.filter(
              (uploaded) =>
                !existingFiles.some(
                  (existing) => existing.filePath === uploaded.filePath
                )
            ),
          ];
          chatStore.setAttaches(taskId, files);
        };
        input.click();
        return;
      }

      const result = await host?.electronAPI?.selectFile({
        title: t('chat.select-file'),
        filters: [{ name: t('chat.all-files'), extensions: ['*'] }],
      });

      if (result?.success && result.files && result.files.length > 0) {
        const files = [
          ...existingFiles,
          ...result.files.filter(
            (r: File) =>
              !existingFiles.some((f: File) => f.filePath === r.filePath)
          ),
        ];
        chatStore.setAttaches(taskId, files);
      }
    } catch (error) {
      console.error('Select File Error:', error);
    }
  };

  // Stop task handler - triggers Action.skip_task which preserves context
  const handleSkip = async () => {
    const taskId = chatStore.activeTaskId as string;
    setIsPauseResumeLoading(true);

    try {
      // Call skip-task endpoint to trigger Action.skip_task
      // This will stop the task gracefully while preserving context for multi-turn
      await fetchPost(`/chat/${projectStore.activeProjectId}/skip-task`, {
        project_id: projectStore.activeProjectId,
      });

      // DO NOT call chatStore.stopTask here!
      // Keep SSE connection alive to receive "end" event from backend
      // The "end" event will set status to 'finished' and allow multi-turn conversation

      // Only set isPending to false so UI shows task is stopped
      chatStore.setIsPending(taskId, false);

      toast.success('Task stopped successfully', {
        closeButton: true,
      });

      // Fallback recovery: normally we keep the SSE alive and let the backend
      // `end` event flip the task to FINISHED (preserves multi-turn context).
      // But a deferred/stuck follow-up turn can hang on the brain so that `end`
      // never arrives — then the turn sits on "Preparing to execute" with a Stop
      // button that appears to do nothing (the "needs a brain restart" case). If
      // the task still isn't finished a few seconds after Stop, force it finished
      // locally so the UI unlocks. `stopTask` won't abort the shared SSE here (no
      // controller is keyed to a deferred turn's id), so other turns are safe.
      const stuckTaskId = taskId;
      const targetProjectId = projectStore.activeProjectId;
      window.setTimeout(() => {
        try {
          const vanilla = targetProjectId
            ? projectStore.getActiveChatStore(targetProjectId)
            : null;
          const live = vanilla?.getState();
          const task = live?.tasks?.[stuckTaskId];
          if (task && task.status !== ChatTaskStatus.FINISHED) {
            live?.stopTask(stuckTaskId);
            live?.setIsPending(stuckTaskId, false);
          }
        } catch {
          /* best-effort UI recovery */
        }
      }, 5000);
    } catch (error) {
      console.error('[STOP-BUTTON] ❌ Failed to stop task:', error);

      // If backend call failed, close SSE connection as fallback
      try {
        chatStore.stopTask(taskId);
        chatStore.setIsPending(taskId, false);
        toast.warning(
          'Task stopped locally, but backend notification failed. Backend task may continue running.',
          {
            closeButton: true,
            duration: 5000,
          }
        );
      } catch (localError) {
        console.error(
          '[STOP-BUTTON] ❌ Failed to stop task locally:',
          localError
        );
        toast.error(
          'Failed to stop task completely. Please refresh the page.',
          {
            closeButton: true,
          }
        );
      }
    } finally {
      setIsPauseResumeLoading(false);
    }
  };

  // Edit query handler
  const handleEditQuery = async () => {
    const taskId = chatStore.activeTaskId as string;
    const projectId = projectStore.activeProjectId;

    // Early validation
    if (!projectId) {
      console.error('No active project ID found for edit operation');
      return;
    }

    // Get question and attachments before any deletions
    const messageIndex = chatStore.tasks[taskId].messages.findLastIndex(
      (item) => item.step === 'to_sub_tasks'
    );
    const questionMessage = chatStore.tasks[taskId].messages[messageIndex - 2];
    const question = questionMessage.content;
    // Get the file attachments from the original user message (not from task.attaches which gets cleared after sending)
    const attachments = questionMessage.attaches || [];

    // Delete task from backend first
    try {
      await fetchDelete(`/chat/${projectId}`);
    } catch (error) {
      console.error('Failed to delete task from backend:', error);
      // Continue with local cleanup even if backend fails
    }

    // Delete chat history
    const history_id = projectStore.getHistoryId(projectId);
    if (history_id) {
      try {
        await proxyFetchDelete(`/api/v1/chat/history/${history_id}`);
      } catch (error) {
        console.error(
          `Failed to delete chat history (ID: ${history_id}) for project ${projectId}:`,
          error
        );
      }
    } else {
      console.warn(
        `No history ID found for project ${projectId} during edit operation`
      );
    }

    // Create new task and clean up locally
    let id = chatStore.create();
    chatStore.setHasMessages(id, true);
    // Copy the file attachments to the new task
    if (attachments.length > 0) {
      chatStore.setAttaches(id, attachments);
    }
    chatStore.removeTask(taskId);
    setMessage(question);
  };

  // Determine BottomBox state
  const getBottomBoxState = () => {
    if (!chatStore.activeTaskId) return 'input';
    const task = chatStore.tasks[chatStore.activeTaskId];

    // The plan-mode splitting UI now lives in PlanTaskBox, not BottomBox.
    // BottomBox surfaces the action for the unconfirmed plan: `save` if the
    // user has unsaved subtask edits, otherwise `confirm`.
    const toSubTasksMessage = task.messages.find(
      (m) => m.step === 'to_sub_tasks' && !m.isConfirm
    );

    if (
      toSubTasksMessage &&
      !toSubTasksMessage.isConfirm &&
      task.status === 'pending'
    ) {
      return task.planDirty ? 'save' : 'confirm';
    }
    if (toSubTasksMessage && !toSubTasksMessage.isConfirm) {
      return task.planDirty ? 'save' : 'confirm';
    }

    // Check task status
    if (task.status === ChatTaskStatus.PAUSE) {
      return 'running';
    }
    if (task.status === ChatTaskStatus.RUNNING) {
      const hasSubTasks = task.messages.some(
        (m) => m.step === AgentStep.TO_SUB_TASKS
      );
      const isDirectMode =
        !hasSubTasks && (task.taskAssigning?.length ?? 0) > 0;
      return isDirectMode ? 'input' : 'running';
    }

    if (task.status === 'finished' && task.type !== '') {
      return 'finished';
    }

    return 'input';
  };

  const handleRemoveTaskQueue = async (task_id: string) => {
    const project_id = projectStore.activeProjectId;
    if (!project_id) {
      console.error('No active project ID found');
      return;
    }

    // Remove from projectStore's queuedMessages
    const removed = projectStore.removeQueuedMessage(project_id, task_id);
    if (!removed || !removed.task_id) {
      console.error(`Task with id ${task_id} not found in project queue`);
      return;
    }

    try {
      // Update the backend execution status if it has an executionId
      if (removed.executionId) {
        await proxyUpdateTriggerExecution(
          removed.executionId,
          {
            status: ExecutionStatus.Cancelled,
            error_message: 'Task was removed from queue by user.',
          },
          {
            projectId: project_id,
          }
        );
      }
    } catch (error) {
      console.error(`[ChatBox] Failed to cancel task ${task_id}:`, error);
      // Restore the message if backend update failed
      projectStore.restoreQueuedMessage(project_id, removed);
      toast.error('Failed to cancel task', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  };

  const chatColumn = (
    <>
      {/* Main: scroll (scrollbar on panel edge) + BottomBox overlay when chatting */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <div
          ref={scrollContainerRef}
          className="scrollbar-always-visible min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden pl-2"
        >
          {hasAnyMessages && (
            /* Sticky running-total of tokens spent in THIS conversation, so the
               cost is always visible (grows 10K → 30K → 50K …). Right-aligned,
               click-through except the pill itself. */
            <div className="pointer-events-none sticky top-0 z-20 flex justify-end px-2 pt-1">
              <div
                role="status"
                aria-live="polite"
                aria-label={`≈ ${conversationTokens.toLocaleString()} tokens used in this conversation`}
                className="pointer-events-auto flex items-center gap-1 rounded-full border border-solid border-ds-border-neutral-subtle-default bg-ds-bg-neutral-subtle-default/90 px-2 py-0.5 text-label-xs tabular-nums text-ds-text-neutral-subtle-default backdrop-blur"
                title={`≈ ${conversationTokens.toLocaleString()} tokens used in this conversation`}
              >
                <Gauge className="h-3 w-3 shrink-0" aria-hidden />
                {formatTokenCount(conversationTokens)}
              </div>
            </div>
          )}
          {hasAnyMessages ? (
            <ProjectChatContainer
              scrollContainerRef={scrollContainerRef}
              scrollBottomInsetPx={scrollBottomInsetPx}
              onSkip={handleSkip}
              isPauseResumeLoading={isPauseResumeLoading}
              onRetryTurn={handleSend}
            />
          ) : (
            <div className="mx-auto flex min-h-full w-full max-w-[600px] flex-col">
              <ConversationWelcome onPick={setMessage} />

              {chatStore.activeTaskId && (
                <BottomBox
                  state="input"
                  queuedMessages={queuedMessages}
                  onRemoveQueuedMessage={(id) => handleRemoveTaskQueue(id)}
                  usageLimitBanner={usageLimitBanner}
                  noModelOverlay={!hasModel && !isCloudUsageLimited}
                  onSelectModel={handleSelectModel}
                  inputProps={{
                    value: message,
                    onChange: setMessage,
                    onSend: handleSend,
                    isRunning: isTaskBusy,
                    onStop: handleSkip,
                    selection: composerSelection,
                    onRemoveSelection: clearComposerSelection,
                    files:
                      chatStore.tasks[chatStore.activeTaskId]?.attaches?.map(
                        (f) => ({
                          fileName: f.fileName,
                          filePath: f.filePath,
                        })
                      ) || [],
                    onFilesChange: (files) =>
                      chatStore.setAttaches(
                        chatStore.activeTaskId as string,
                        files as any
                      ),
                    onAddFile: handleFileSelect,
                    disabled: isInputDisabled,
                    textareaRef: textareaRef,
                    allowDragDrop: true,
                    useCloudModelInDev: useCloudModelInDev,
                  }}
                  sessionAgent={sessionAgent}
                  onSessionAgentChange={handleAgentChange}
                  runMode={sessionRunMode}
                  onRunModeChange={handleRunModeChange}
                  sessionModeSelectInteractive={true}
                  modelSelectProjectId={activeProjectId}
                />
              )}
            </div>
          )}
        </div>

        {chatStore.activeTaskId && hasAnyMessages && (
          <div id={PLAN_OVERLAY_SLOT_ID} className="contents" />
        )}
        {chatStore.activeTaskId && hasAnyMessages && (
          <div
            ref={bottomBoxOverlayRef}
            data-bottom-box-overlay
            className="pointer-events-none absolute inset-x-0 bottom-0 z-30 flex flex-col items-center"
          >
            {hasPendingApproval &&
            chatStore.activeTaskId &&
            approvalChatStore ? (
              <ApprovalRequestCard
                chatStore={approvalChatStore}
                taskId={chatStore.activeTaskId}
              />
            ) : null}
            <div className="pointer-events-auto mx-auto w-full max-w-[600px] rounded-t-3xl bg-ds-bg-neutral-subtle-default px-2 pb-1">
              <BottomBox
                state={getBottomBoxState()}
                queuedMessages={queuedMessages}
                onRemoveQueuedMessage={(id) => handleRemoveTaskQueue(id)}
                usageLimitBanner={usageLimitBanner}
                contextWindowNotice={contextWindowNoticeNode}
                noModelOverlay={!hasModel && !isCloudUsageLimited}
                onSelectModel={handleSelectModel}
                subtitle={
                  getBottomBoxState() === 'confirm' ||
                  getBottomBoxState() === 'save'
                    ? (() => {
                        const messages =
                          chatStore.tasks[chatStore.activeTaskId]?.messages ||
                          [];
                        const lastUserMessage = messages
                          .slice()
                          .reverse()
                          .find((msg) => msg.role === 'user');
                        return (
                          lastUserMessage?.content ||
                          chatStore.tasks[chatStore.activeTaskId]?.summaryTask
                        );
                      })()
                    : chatStore.tasks[chatStore.activeTaskId]?.summaryTask
                }
                autoStartDeadline={
                  chatStore.tasks[chatStore.activeTaskId]?.autoConfirmDeadline
                }
                onStartTask={() => handleConfirmTask()}
                onSavePlan={async () => {
                  if (chatStore.activeTaskId) {
                    setLoading(true);
                    await chatStore.savePlan(chatStore.activeTaskId);
                    setLoading(false);
                  }
                }}
                onEdit={handleEditQuery}
                loading={loading}
                inputProps={{
                  value: message,
                  onChange: setMessage,
                  onSend: handleSend,
                  isRunning: isTaskBusy,
                  onStop: handleSkip,
                  selection: composerSelection,
                  onRemoveSelection: clearComposerSelection,
                  files:
                    chatStore.tasks[chatStore.activeTaskId]?.attaches?.map(
                      (f) => ({
                        fileName: f.fileName,
                        filePath: f.filePath,
                      })
                    ) || [],
                  onFilesChange: (files) =>
                    chatStore.setAttaches(
                      chatStore.activeTaskId as string,
                      files as any
                    ),
                  onAddFile: handleFileSelect,
                  placeholder: t('chat.follow-up-placeholder'),
                  disabled: isInputDisabled,
                  textareaRef: textareaRef,
                  allowDragDrop: true,
                  useCloudModelInDev: useCloudModelInDev,
                }}
                sessionAgent={sessionAgent}
                onSessionAgentChange={handleAgentChange}
                runMode={sessionRunMode}
                onRunModeChange={handleRunModeChange}
                sessionModeSelectInteractive={!isTaskBusy}
                modelSelectProjectId={activeProjectId}
              />
            </div>
          </div>
        )}
      </div>
    </>
  );

  return (
    <div className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden">
      {chatColumn}
    </div>
  );
}
