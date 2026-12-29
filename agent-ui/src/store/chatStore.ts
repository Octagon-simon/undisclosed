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
  fetchPut,
  getBaseURL,
  proxyFetchGet,
  proxyFetchPost,
  proxyFetchPut,
  sseTransport,
  uploadFile,
  waitForBackendReady,
} from '@/api/http';
import { showCreditsToast } from '@/components/Toast/creditsToast';
import { showStorageToast } from '@/components/Toast/storageToast';
import {
  attentionPromptId,
  clearAgentAttention,
  previewText,
  requestAgentAttention,
} from '@/host/attention';
import type { AppHost } from '@/host/types';
import { generateUniqueId, uploadLog } from '@/lib';
import { feDebug } from '@/lib/debug';
import { runsSingleAgent } from '@/lib/sessionMode';
import { getConnectionConfig } from '@/store/connectionStore';
import {
  classifyError,
  classifyTaskCategory,
} from '@/lib/events/appEventClassifiers';
import {
  recordFeatureUsed,
  recordFileGenerated,
  recordTaskCompleted,
  recordTaskFailed,
  recordTaskStopped,
  recordTaskSubmitted,
} from '@/lib/events/appEvents';
import {
  buildAgentModelConfigFromProvider,
  splitProviderConfig,
} from '@/lib/modelConfig';
import {
  normalizeRemoteSubAgentProvider,
  REMOTE_SUB_AGENT_PROVIDER_ID,
  toRemoteSubAgentRuntimeConfig,
} from '@/lib/remoteSubAgent';
import { isLocalWorkspaceSpace } from '@/lib/spaceLabel';
import {
  collectTaskActivities,
  toPersistedActivities,
  type ActivityItem,
} from '@/lib/activityClassifier';
import {
  latestTestRun,
  type TestRunSnapshot,
} from '@/lib/testRunParser';
import { getOpenFolderRoot } from '@/lib/openFolder';
import { normalizeUserTurnContent } from '@/lib/dedupeUserTurns';
import {
  isReemittedUserTurn,
  placedUserTurns,
  resolveSourceUserTurnId,
} from '@/lib/userTurnPlacement';
import { deriveAttachFileName } from '@/lib/attachmentUrl';
import { proxyUpdateTriggerExecution } from '@/service/triggerApi';
import { ExecutionStatus } from '@/types';
import {
  AgentMessageStatus,
  AgentStatusValue,
  AgentStep,
  ChatTaskStatus,
  SessionMode,
  TaskStatus,
  type ChatTaskStatusType,
  type SessionModeType,
} from '@/types/constants';
import { FileText } from 'lucide-react';
import { toast } from 'sonner';
import { createStore } from 'zustand';
import { getAuthStore, getWorkerList } from './authStore';
import { getCloudModelStore } from './cloudModelStore';
import { usePageTabStore } from './pageTabStore';
import { useActiveEditorStore } from './activeEditorStore';
import { useProjectStore } from './projectStore';
import { getServerCapabilityStore } from './serverCapabilityStore';
import {
  canonicalUserId,
  legacySpaceIdForUser,
  useSpaceStore,
} from './spaceStore';

const API_CODE_TRIAL_LIMIT = '22';
const CONNECTOR_GATEWAY_MCP_NAME = 'connector_gateway';
const PROJECT_CONTEXT_MAX_CHARS = 24_000;
const PROJECT_CONTEXT_MAX_RUNS = 8;
// Approval outcome notices are transient acknowledgements. Clear them after a
// few seconds so a burst of gated actions can't stack up a wall of rows.
const APPROVAL_OUTCOME_TTL_MS = 5000;
const approvalOutcomeDismissTimers = new Map<
  string,
  ReturnType<typeof setTimeout>
>();
// chat_history.summary is a bounded database column; an over-long value
// makes the whole history update fail server-side, which also discards the
// status change carried by the same request (a completed run then stays
// "ongoing"). Clamp before sending; the full text still lives in the run's
// end step.
const MAX_CHAT_HISTORY_SUMMARY_LENGTH = 1024;
const clampHistorySummary = (
  value: string | undefined | null
): string | undefined =>
  typeof value === 'string'
    ? value.slice(0, MAX_CHAT_HISTORY_SUMMARY_LENGTH)
    : undefined;

type ConfirmedUserPromptSources = {
  lastMessageContent?: unknown;
  messageContent?: unknown;
  question?: unknown;
  isFollowUpConfirm: boolean;
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

// Only a live, user-driven run can block on a human. Replay/share transcripts
// and finished runs re-render asks visually, so alerting for them would bounce
// the Dock for a prompt nobody can answer.
function shouldAnnounceAttention(
  task: { type?: string; status?: string } | undefined
): boolean {
  return (
    !!task &&
    task.type !== 'replay' &&
    task.type !== 'share' &&
    task.status !== ChatTaskStatus.FINISHED
  );
}

export function resolveConfirmedUserMessageContent({
  lastMessageContent,
  messageContent,
  question,
  isFollowUpConfirm,
}: ConfirmedUserPromptSources): string {
  const optimisticMessage = nonEmptyString(lastMessageContent);
  if (optimisticMessage) return optimisticMessage;

  const capturedStartMessage = nonEmptyString(messageContent);
  const eventQuestion = nonEmptyString(question);

  if (isFollowUpConfirm) {
    return eventQuestion || capturedStartMessage || '';
  }

  return capturedStartMessage || eventQuestion || '';
}

const hasApiCode = (value: unknown, code: string) =>
  typeof value === 'object' &&
  value !== null &&
  String((value as { code?: unknown }).code) === code;

let _host: AppHost | null = null;

// Per-step request_usage tokens keyed by `${taskId}:${agentId}`; needed
// because deactivate_agent.tokens is zeroed under request-level reporting.
const requestUsageStepTokens = new Map<string, number>();

const clearRequestUsageStepTokens = (taskId: string) => {
  for (const key of requestUsageStepTokens.keys()) {
    if (key.startsWith(`${taskId}:`)) {
      requestUsageStepTokens.delete(key);
    }
  }
};

export function injectHost(host: AppHost | null): void {
  _host = host;
}

function normalizeServerApiBaseUrl(url?: string): string | undefined {
  if (!url) {
    return undefined;
  }

  const trimmed = url.replace(/\/$/, '');
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.endsWith('/api/v1')) {
    return trimmed;
  }

  return `${trimmed}/api/v1`;
}

function resolveSpaceIdForProject(
  projectId?: string | null
): string | undefined {
  const authStore = getAuthStore();
  const project = projectId
    ? useProjectStore.getState().getProjectById(projectId)
    : null;
  const spaceStore = useSpaceStore.getState();
  const activeSpace = spaceStore.getActiveSpace();
  const candidateSpaceId = project?.spaceId || activeSpace?.id || null;

  if (!candidateSpaceId) {
    return undefined;
  }

  if (
    candidateSpaceId === legacySpaceIdForUser('local') ||
    candidateSpaceId.startsWith('legacy_')
  ) {
    return undefined;
  }

  const candidateSpace = spaceStore.getSpaceById(candidateSpaceId);
  if (!candidateSpace) {
    return undefined;
  }

  const currentUserId = canonicalUserId(authStore.user_id);
  if (
    candidateSpace.userId &&
    canonicalUserId(candidateSpace.userId) !== currentUserId
  ) {
    return undefined;
  }

  return candidateSpaceId;
}

function getDirectServerApiBaseUrl(): string | undefined {
  if (import.meta.env.DEV) {
    return normalizeServerApiBaseUrl(
      import.meta.env.VITE_PROXY_URL || 'http://localhost:3001'
    );
  }

  return normalizeServerApiBaseUrl(import.meta.env.VITE_BASE_URL);
}

function hasMcpServers(config: any): boolean {
  return Boolean(
    config &&
    typeof config === 'object' &&
    config.mcpServers &&
    typeof config.mcpServers === 'object' &&
    Object.keys(config.mcpServers).length > 0
  );
}

function mergeMcpConfigs(...configs: any[]): {
  mcpServers: Record<string, any>;
} {
  const mcpServers: Record<string, any> = {};
  configs.forEach((config) => {
    if (!hasMcpServers(config)) {
      return;
    }
    Object.assign(mcpServers, config.mcpServers);
  });
  return { mcpServers };
}

async function buildConnectorGatewayMcpConfig(
  token?: string | null
): Promise<{ mcpServers: Record<string, any> } | null> {
  if (!token) {
    return null;
  }

  try {
    if (import.meta.env.VITE_USE_LOCAL_PROXY === 'true') {
      return null;
    }

    const capabilities =
      await getServerCapabilityStore().fetchCapabilities(false);
    if (capabilities.features.connector_gateway.enabled !== true) {
      return null;
    }
  } catch (error) {
    console.warn(
      'Failed to resolve Connector Gateway capability for MCP:',
      error
    );
    return null;
  }

  const serverApiBaseUrl = getDirectServerApiBaseUrl();
  if (!serverApiBaseUrl) {
    return null;
  }

  return {
    mcpServers: {
      [CONNECTOR_GATEWAY_MCP_NAME]: {
        type: 'streamable_http',
        url: `${serverApiBaseUrl}/connectors/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
        timeout: 180,
      },
    },
  };
}

function getHostElectronAPI() {
  return _host?.electronAPI ?? null;
}

function getHostIpcRenderer() {
  return _host?.ipcRenderer ?? null;
}

function includesBrowserAgent(workerList: Agent[]): boolean {
  return workerList.some((worker) => {
    if (worker.type === 'browser_agent' || worker.agent_id === 'browser_agent')
      return true;
    const tools = worker.workerInfo?.tools || worker.tools || [];
    return Array.isArray(tools) && tools.includes('Browser Toolkit');
  });
}

function shouldEnsureBrowserForRequest(
  workerList: Agent[],
  sessionMode: SessionModeType,
  messageContent?: string
): boolean {
  if (includesBrowserAgent(workerList)) return true;
  if (sessionMode !== SessionMode.SINGLE_AGENT) return false;

  const content = messageContent || '';
  const explicitBrowserIntent =
    /\b(?:browser agent|use\s+(?:the\s+)?browser|open\s+(?:the\s+)?(?:browser|url|page|website|site)|visit\s+(?:the\s+)?(?:url|page|website|site))\b/i;
  return /https?:\/\//i.test(content) || explicitBrowserIntent.test(content);
}

function getPersistedStepTimeMs(message: AgentMessage): number | null {
  if (
    typeof message.timestamp === 'number' &&
    Number.isFinite(message.timestamp)
  ) {
    return message.timestamp < 1_000_000_000_000
      ? message.timestamp * 1000
      : message.timestamp;
  }

  if (message.created_at) {
    const parsed = Date.parse(message.created_at);
    if (Number.isFinite(parsed)) return parsed;
  }

  return null;
}

async function resolveCdpBrowsersForRequest(
  shouldEnsureBrowser: boolean
): Promise<{
  browser_port?: number;
  cdp_browsers: any[];
}> {
  const ipc = getHostIpcRenderer();
  if (!ipc?.invoke) {
    return { cdp_browsers: [] };
  }

  const browser_port = await ipc.invoke('get-browser-port');
  let cdp_browsers = (await ipc.invoke('get-cdp-browsers')) ?? [];

  if (shouldEnsureBrowser && cdp_browsers.length === 0) {
    const launchResult = await ipc.invoke('launch-cdp-browser');
    if (launchResult?.success) {
      cdp_browsers = (await ipc.invoke('get-cdp-browsers')) ?? [];
      if (cdp_browsers.length === 0 && launchResult.port) {
        cdp_browsers = [
          {
            id: `launched-${launchResult.port}`,
            port: launchResult.port,
            isExternal: false,
            name: `Launched Browser (${launchResult.port})`,
          },
        ];
      }
    } else {
      console.warn(
        'Failed to launch managed CDP browser:',
        launchResult?.error || launchResult
      );
    }
  }

  return { browser_port, cdp_browsers };
}

/**
 * A pending governance approval surfaced via SSE `approval_request` (see
 * `ApprovalRequestPayload` in `backend/app/service/task.py`). Cleared on
 * `approval_resolved`, whether resolved from this client or elsewhere
 * (e.g. a beckon hook posting directly to `/chat/{id}/approval`).
 */
export interface ActiveApproval {
  approval_id: string;
  tool_name: string;
  detail: string;
  agent_name: string | null;
  /** Policy tier from the backend; absent on older payloads. */
  tier?: 'read_only' | 'workspace_write' | 'destructive';
  /** Backend tag for the tier, overridden per action (e.g. "Deletes files"). */
  tier_label?: string | null;
  /** Directory the call runs in, shown under the command. */
  working_directory?: string | null;
  /** Plain-language explanation of what the command does, shown under the title. */
  description?: string | null;
  /** Scopes the pending call touches (backend ids: file_reads, ...). */
  scopes?: string[];
  /** Scopes already suppressed for this task (backend ids). */
  allowed_scopes?: string[];
  /** Set when the approval timed out. The card stays visible with Retry
   *  instead of being replaced by a timeout notice. */
  expired?: boolean;
}

interface Task {
  source: 'user' | 'trigger';
  sessionMode?: SessionModeType;
  messages: Message[];
  type: string;
  summaryTask: string;
  taskInfo: TaskInfo[];
  attaches: File[];
  taskRunning: TaskInfo[];
  taskAssigning: Agent[];
  fileList: FileInfo[];
  webViewUrls: { url: string; processTaskId: string }[];
  activeAsk: string;
  askList: Message[];
  activeApproval: ActiveApproval | null;
  progressValue: number;
  isPending: boolean;
  activeWorkspace: string | null;
  hasMessages: boolean;
  activeAgent: string;
  status: ChatTaskStatusType;
  taskTime: number;
  elapsed: number;
  tokens: number;
  hasWaitComfirm: boolean;
  cotList: string[];
  hasAddWorker: boolean;
  nuwFileNum: number;
  delayTime: number;
  selectedFile: FileInfo | null;
  snapshots: any[];
  snapshotsTemp: any[];
  isTakeControl: boolean;
  planDirty: boolean;
  autoConfirmDeadline: number | null;
  isContextExceeded?: boolean;
  /**
   * Size of the LATEST single model request (input + output tokens), NOT the
   * cumulative billed total. This is the real gauge of how full the model's
   * context window is: each turn's prompt is roughly the previous request's
   * size plus the new turn. `tokens` (cumulative) grows super-linearly and
   * would false-alarm on ordinary chats — a 30-turn conversation can pass 1M
   * billed while any single request is only ~40k.
   */
  lastRequestTokens?: number;
  /** Live streamed reasoning ("thinking") deltas for the current turn. */
  liveReasoning?: string;
  /** One-time turn-start acknowledgement line (Action.acknowledge). */
  acknowledgement?: string;
  /** When the server accepted this run (SSE response headers), Unix ms. */
  acceptedAtMs?: number;
  // Streaming decompose text - stored separately to avoid frequent re-renders
  streamingDecomposeText: string;
  // Trigger execution ID for tracking trigger task completion
  executionId?: string;
  nextExecutionId?: string;
  /**
   * Stable id for THIS follow-up's user turn, minted in ChatBox.handleSend and
   * reused wherever the turn is (re)placed. It lets `confirmed`/`wait_confirm`
   * recognise an already-placed turn and skip a second copy instead of
   * rendering the same user bubble twice.
   */
  nextUserId?: string;
  /** Unix ms timestamp when this task was created — used for TurnTabs ordering. */
  createdAt: number;
}

type UploadFileSource = 'project_output' | 'camel_log' | 'user_attachment';

interface UploadCandidate {
  path: string;
  name: string;
  uploadName: string;
  source: UploadFileSource;
}

interface GeneratedUploadFile {
  path?: string;
  name?: string;
  isFolder?: boolean;
  relativePath?: string;
  source?: Exclude<UploadFileSource, 'user_attachment'>;
}

interface UploadOutcome {
  success: boolean;
  fileName: string;
  source: UploadFileSource;
  response?: unknown;
  error?: unknown;
}

function getFileNameFromPath(filePath: string): string {
  const segments = filePath.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) || 'file';
}

function isReadableLocalPath(filePath?: string): filePath is string {
  if (!filePath) return false;
  return !/^(https?:|file:|blob:|data:)/i.test(filePath);
}

function buildUploadName(
  fileName: string,
  source: UploadFileSource,
  taskId: string,
  attachmentIndex: number,
  relativePath?: string
): string {
  if (source === 'camel_log') {
    if (relativePath) {
      return `camel_log/${relativePath}/${fileName}`;
    }
    return `camel_log/${fileName}`;
  }

  if (source === 'user_attachment') {
    return `user_attachment/${fileName}`;
  }

  return `project_output/${fileName}`;
}

function syncProjectDisplayName(
  projectId: string | null | undefined,
  name?: string
) {
  const displayName = (name ?? '').trim();
  if (!projectId || !displayName) return;
  useSpaceStore.getState().updateProjectMeta(projectId, { name: displayName });
  useProjectStore.getState().updateProject(projectId, { name: displayName });
}

const compactContextText = (value?: string | null) =>
  (value ?? '').replace(/\s+/g, ' ').trim();

const stripSummaryTag = (value?: string | null) =>
  compactContextText(value?.replace(/<summary>.*?<\/summary>/gs, ''));

function taskContextResult(task: Task): string {
  const summaryParts = (task.summaryTask || '').split('|');
  const summary = compactContextText(summaryParts[1] || summaryParts[0]);
  if (summary) return summary;

  const endMessage = [...task.messages]
    .reverse()
    .find((message) => message.step === AgentStep.END && message.content);
  if (endMessage) return stripSummaryTag(endMessage.content);

  const agentMessage = [...task.messages]
    .reverse()
    .find((message) => message.role === 'agent' && message.content);
  return compactContextText(agentMessage?.content);
}

export function extractEndPayloadText(endData: unknown): string {
  if (typeof endData === 'string') {
    return endData;
  }
  if (!endData || typeof endData !== 'object') {
    return '';
  }

  for (const key of ['message', 'content', 'result', 'summary']) {
    const value = (endData as Record<string, unknown>)[key];
    if (typeof value === 'string') {
      return value;
    }
  }

  return '';
}

function completedSubtaskReportFallback(task?: Task): string {
  if (!task) return '';

  const reports =
    task.taskAssigning
      ?.flatMap((agent) => agent.tasks || [])
      .map((subtask) => compactContextText(subtask.report))
      .filter(Boolean) || [];

  if (reports.length <= 1) {
    return reports[0] || '';
  }

  return reports
    .map((report, index) => `**Subtask ${index + 1}**\n${report}`)
    .join('\n\n');
}

export function resolveEndMessageText(
  rawEndPayload: string,
  messages: Message[],
  task?: Task
) {
  const summary = rawEndPayload.match(/<summary>(.*?)<\/summary>/s)?.[1];
  if (summary) return summary;

  if (rawEndPayload.trim()) {
    return rawEndPayload;
  }

  const agentSummaryEnd = messages.findLast(
    (message) => message.step === AgentStep.AGENT_SUMMARY_END
  );
  return agentSummaryEnd?.summary || completedSubtaskReportFallback(task);
}

export function buildProjectContinuationContext(
  projectId?: string | null,
  excludeTaskId?: string | null
): string | undefined {
  if (!projectId) return undefined;

  const projectStore = useProjectStore.getState();
  const runs: string[] = [];

  for (const { chatStore } of projectStore.getAllChatStores(projectId)) {
    const state = chatStore.getState();
    for (const [taskId, task] of Object.entries(state.tasks)) {
      if (taskId === excludeTaskId) continue;
      const userMessage = task.messages.find(
        (message) => message.role === 'user' && message.content
      );
      const request = compactContextText(userMessage?.content);
      const result = taskContextResult(task);
      if (!request && !result) continue;
      runs.push(
        [
          `Run ${runs.length + 1}:`,
          request ? `User request: ${request}` : '',
          result ? `Result: ${result}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      );
    }
  }

  if (runs.length === 0) return undefined;
  const selectedRuns = runs.slice(-PROJECT_CONTEXT_MAX_RUNS);
  const context = selectedRuns.join('\n\n');
  return context.length > PROJECT_CONTEXT_MAX_CHARS
    ? context.slice(context.length - PROJECT_CONTEXT_MAX_CHARS)
    : context;
}

export function collectTaskUploadFiles(
  generatedFiles: GeneratedUploadFile[],
  messages: Message[],
  pendingAttaches: File[] = [],
  taskId = 'unknown_task',
  taskOutputFiles: FileInfo[] = []
): UploadCandidate[] {
  const uploadCandidates: Array<
    Omit<UploadCandidate, 'uploadName'> & { relativePath?: string }
  > = [];

  for (const file of generatedFiles) {
    if (!file?.path || !file?.name || file.isFolder) continue;
    uploadCandidates.push({
      path: file.path,
      name: file.name,
      relativePath: file.relativePath,
      source: file.source === 'camel_log' ? 'camel_log' : 'project_output',
    });
  }

  for (const file of taskOutputFiles) {
    if (!file?.path || !file?.name || file.isFolder) continue;
    if (!isReadableLocalPath(file.path)) continue;
    uploadCandidates.push({
      path: file.path,
      name: file.name,
      relativePath: file.relativePath,
      source: 'project_output',
    });
  }

  for (const file of messages.flatMap((message) => message.fileList || [])) {
    if (!file?.path || !file?.name || file.isFolder) continue;
    if (!isReadableLocalPath(file.path)) continue;
    uploadCandidates.push({
      path: file.path,
      name: file.name,
      relativePath: file.relativePath,
      source: 'project_output',
    });
  }

  const attachmentFiles = [
    ...messages.flatMap((message) => message.attaches || []),
    ...pendingAttaches,
  ];

  for (const attachment of attachmentFiles) {
    if (!isReadableLocalPath(attachment?.filePath)) continue;
    uploadCandidates.push({
      path: attachment.filePath,
      name:
        attachment.fileName?.trim() || getFileNameFromPath(attachment.filePath),
      source: 'user_attachment',
    });
  }

  const uniqueCandidates = new Map<string, UploadCandidate>();
  let attachmentIndex = 1;
  for (const file of uploadCandidates) {
    if (!uniqueCandidates.has(file.path)) {
      const { relativePath, ...rest } = file;
      uniqueCandidates.set(file.path, {
        ...rest,
        uploadName: buildUploadName(
          file.name,
          file.source,
          taskId,
          file.source === 'user_attachment' ? attachmentIndex++ : 0,
          relativePath
        ),
      });
    }
  }

  return Array.from(uniqueCandidates.values());
}

async function uploadTaskFiles(
  files: UploadCandidate[],
  uploadTargetId: string
): Promise<UploadOutcome[]> {
  const results: UploadOutcome[] = [];
  const hostIpcRenderer = getHostIpcRenderer();

  for (const file of files) {
    try {
      if (!hostIpcRenderer?.invoke) {
        results.push({
          success: false,
          fileName: file.name,
          source: file.source,
          error: 'IPC renderer is unavailable',
        });
        continue;
      }
      const result = await hostIpcRenderer.invoke('read-file', file.path);
      if (!result.success || !result.data) {
        results.push({
          success: false,
          fileName: file.name,
          source: file.source,
          error: result.error || 'Failed to read file',
        });
        continue;
      }

      const formData = new FormData();
      const blob = new Blob([result.data], {
        type: 'application/octet-stream',
      });
      formData.append('file', blob, file.uploadName);
      // TODO(file): rename endpoint to use project_id
      formData.append('task_id', uploadTargetId);

      const uploadResponse = await uploadFile(
        '/api/v1/chat/files/upload',
        formData
      );
      console.log('File uploaded successfully:', {
        fileName: file.uploadName,
        source: file.source,
        uploadTargetId,
        response: uploadResponse,
      });
      results.push({
        success: true,
        fileName: file.uploadName,
        source: file.source,
        response: uploadResponse,
      });
    } catch (error) {
      console.error('File upload failed:', file.uploadName, file.source, error);
      results.push({
        success: false,
        fileName: file.uploadName,
        source: file.source,
        error,
      });
    }
  }

  return results;
}

export interface StartTaskOptions {
  preserveTaskId?: boolean;
  skipHistoryCreate?: boolean;
  historyId?: string | number | null;
  /**
   * Re-open the live consumer for an existing Project WITHOUT starting a new
   * turn (no new chat store, no user message, no initial enqueue). Used to
   * recover a session whose SSE stream died before a follow-up is enqueued.
   */
  resume?: boolean;
  /** Text shown in the user's turn when it differs from the prompt sent to the
   *  brain (e.g. a code-selection reference instead of the fenced code). */
  displayContent?: string;
  /** Code references shown as pills on the user's turn (the prompt itself
   *  carries the path + lines for the agent). */
  selections?: Array<{ path: string; startLine: number; endLine: number }>;
}

export interface AddMessagesOptions {
  /**
   * Remove a user turn from THIS store in the same update as the append. Used
   * when a follow-up is migrated out of its optimistic task and into the
   * `confirmed` task: doing the remove and the add in one `set()` leaves a late
   * notice / acknowledgement / `end` (or a re-emitted `confirmed`) no gap to
   * observe, so it can't re-place a second copy.
   */
  removeSource?: {
    taskId: string;
    messageId: string;
  };
}

export interface ChatStore {
  updateCount: number;
  activeTaskId: string | null;
  nextTaskId: string | null;
  tasks: { [key: string]: Task };
  create: (id?: string, type?: any) => string;
  /**
   * Replace a task's full state in one commit — used by the IDB-backed
   * project cache to skip the SSE replay path when we already have a
   * reconstructed final state from a previous session. Volatile fields
   * (pending/streaming/timers) are forced to safe defaults.
   */
  hydrateTask: (taskId: string, state: Task) => void;
  removeTask: (taskId: string) => void;
  stopTask: (taskId: string) => void;
  setStatus: (taskId: string, status: ChatTaskStatusType) => void;
  setActiveTaskId: (taskId: string) => void;
  setTaskSessionMode: (taskId: string, mode: SessionModeType) => void;
  replay: (
    taskId: string,
    question: string,
    time: number,
    projectId?: string
  ) => Promise<void>;
  startTask: (
    taskId: string,
    type?: string,
    shareToken?: string,
    delayTime?: number,
    messageContent?: string,
    messageAttaches?: File[],
    executionId?: string,
    projectId?: string,
    sessionMode?: SessionModeType,
    options?: StartTaskOptions
  ) => Promise<void>;
  handleConfirmTask: (
    project_id: string,
    taskId: string,
    type?: string
  ) => void;
  addMessages: (
    taskId: string,
    messages: Message,
    options?: AddMessagesOptions
  ) => void;
  setMessages: (taskId: string, messages: Message[]) => void;
  updateMessage: (taskId: string, messageId: string, message: Message) => void;
  removeMessage: (taskId: string, messageId: string) => void;
  setAttaches: (taskId: string, attaches: File[]) => void;
  setSummaryTask: (taskId: string, summaryTask: string) => void;
  setHasWaitComfirm: (taskId: string, hasWaitComfirm: boolean) => void;
  setTaskAssigning: (taskId: string, taskAssigning: Agent[]) => void;
  setTaskInfo: (taskId: string, taskInfo: TaskInfo[]) => void;
  setTaskRunning: (taskId: string, taskRunning: TaskInfo[]) => void;
  setActiveAsk: (taskId: string, agentName: string, question?: string) => void;
  setActiveAskList: (taskId: string, message: Message[]) => void;
  setActiveApproval: (taskId: string, approval: ActiveApproval | null) => void;
  addWebViewUrl: (
    taskId: string,
    webViewUrl: string,
    processTaskId: string
  ) => void;
  setWebViewUrls: (
    taskId: string,
    webViewUrls: { url: string; processTaskId: string }[]
  ) => void;
  setProgressValue: (taskId: string, progressValue: number) => void;
  computedProgressValue: (taskId: string) => void;
  setIsPending: (taskId: string, isPending: boolean) => void;
  addTerminal: (
    taskId: string,
    processTaskId: string,
    terminal: string
  ) => void;
  addFileList: (
    taskId: string,
    processTaskId: string,
    fileInfo: FileInfo
  ) => void;
  setFileList: (
    taskId: string,
    processTaskId: string,
    fileList: FileInfo[]
  ) => void;
  setActiveWorkspace: (taskId: string, activeWorkspace: string) => void;
  setActiveAgent: (taskId: string, agentName: string) => void;
  setHasMessages: (taskId: string, hasMessages: boolean) => void;
  getLastUserMessage: () => Message | null;
  addTaskInfo: () => void;
  updateTaskInfo: (index: number, content: string) => void;
  saveTaskInfo: () => void;
  deleteTaskInfo: (index: number) => void;
  setTaskTime: (taskId: string, taskTime: number) => void;
  setElapsed: (taskId: string, taskTime: number) => void;
  getFormattedTaskTime: (taskId: string) => string;
  addTokens: (taskId: string, tokens: number) => void;
  setTokens: (taskId: string, tokens: number) => void;
  getTokens: (taskId: string) => number;
  setUpdateCount: () => void;
  setCotList: (taskId: string, cotList: string[]) => void;
  setHasAddWorker: (taskId: string, hasAddWorker: boolean) => void;
  setNuwFileNum: (taskId: string, nuwFileNum: number) => void;
  setDelayTime: (taskId: string, delayTime: number) => void;
  setType: (taskId: string, type: string) => void;
  setSelectedFile: (taskId: string, selectedFile: FileInfo | null) => void;
  setSnapshots: (taskId: string, snapshots: any[]) => void;
  setIsTakeControl: (taskId: string, isTakeControl: boolean) => void;
  setSnapshotsTemp: (taskId: string, snapshot: any) => void;
  setPlanDirty: (taskId: string, dirty: boolean) => void;
  setAutoConfirmDeadline: (taskId: string, deadline: number | null) => void;
  savePlan: (taskId: string) => Promise<void>;
  clearTasks: () => void;
  setIsContextExceeded: (taskId: string, isContextExceeded: boolean) => void;
  setLastRequestTokens: (taskId: string, tokens: number) => void;
  appendLiveReasoning: (taskId: string, delta: string) => void;
  clearLiveReasoning: (taskId: string) => void;
  setAcknowledgement: (taskId: string, text: string) => void;
  clearAcknowledgement: (taskId: string) => void;
  setAcceptedAt: (taskId: string) => void;
  setNextTaskId: (taskId: string | null) => void;
  setNextUserId: (taskId: string, nextUserId: string | undefined) => void;
  setStreamingDecomposeText: (taskId: string, text: string) => void;
  clearStreamingDecomposeText: (taskId: string) => void;
  setExecutionId: (taskId: string, executionId: string | undefined) => void;
  setTaskSource: (taskId: string, source: 'user' | 'trigger') => void;
  setNextExecutionId: (
    taskId: string,
    nextExecutionId: string | undefined
  ) => void;
}

export type VanillaChatStore = {
  getState: () => ChatStore;
  subscribe: (listener: (state: ChatStore) => void) => () => void;
};

// Track auto-confirm timers per task to avoid reusing stale timers across rounds
const autoConfirmTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const AUTO_CONFIRM_TIMEOUT_MS = 30000;

// Track active SSE connections for proper cleanup. `live` distinguishes
// real Brain runs from history/share playback streams. `projectId` lets us ask
// "does this Project still have a live consumer?" (a session's long-lived
// stream is opened once and reused across follow-up turns that each get a new
// task id, so task-id lookups are not enough). `lastEventAt` feeds the liveness
// watchdog that reaps a silently-dropped (half-open) stream.
const activeSSEControllers: Record<
  string,
  {
    controller: AbortController;
    live: boolean;
    projectId?: string;
    lastEventAt: number;
  }
> = {};

// If a live stream delivers nothing (not even a heartbeat) for this long, treat
// it as dead: drop the controller so the next follow-up re-attaches. Heartbeats
// are ~20s, so this tolerates several missed ticks plus a slow first event
// without ever false-positiving on a healthy-but-quiet session.
const SSE_STALE_TIMEOUT_MS = 90_000;
let sseLivenessTimer: ReturnType<typeof setInterval> | null = null;

function ensureSseLivenessWatchdog(): void {
  if (sseLivenessTimer) return;
  sseLivenessTimer = setInterval(() => {
    const now = Date.now();
    for (const [taskId, entry] of Object.entries(activeSSEControllers)) {
      if (!entry.live) continue;
      const silentForMs = now - entry.lastEventAt;
      if (silentForMs <= SSE_STALE_TIMEOUT_MS) continue;
      console.warn(
        `[sse] Live stream for task ${taskId} (project ${entry.projectId}) was silent for ${Math.round(silentForMs / 1000)}s; marking it dead so the next follow-up can re-attach`
      );
      try {
        entry.controller.abort();
      } catch {
        // Ignore abort errors while reaping a dead stream.
      }
      delete activeSSEControllers[taskId];
    }
  }, 15_000);
  // Never keep a Node/jsdom process alive just for the watchdog.
  (sseLivenessTimer as unknown as { unref?: () => void })?.unref?.();
}

const FINAL_OUTPUT_FILE_PATH_REGEX =
  /(?<![A-Za-z0-9:\\/])(?:[A-Za-z]:)?[\\/][^\s`"'<>|*]+?\.[A-Za-z0-9]{1,12}(?=$|[\s`"'<>|*),;:\]}])/g;

const FINAL_OUTPUT_SANDBOX_SCHEME_REGEX =
  /(^|[^A-Za-z0-9_+.-])sandbox:(?=(?:[A-Za-z]:)?[\\/])/gi;

const FINAL_OUTPUT_FILE_EXTENSIONS = new Set([
  'csv',
  'doc',
  'docx',
  'gif',
  'htm',
  'html',
  'jpeg',
  'jpg',
  'json',
  'log',
  'md',
  'pdf',
  'png',
  'ppt',
  'pptx',
  'svg',
  'tsv',
  'txt',
  'webp',
  'xls',
  'xlsx',
  'xml',
  'zip',
]);

function normalizeOutputPath(path: string): string {
  return path.replace(/\\/g, '/').trim();
}

function getOutputFileNameFromPath(path: string): string {
  return normalizeOutputPath(path).split('/').pop() || '';
}

function getFileTypeFromName(name: string): string {
  const extension = name.split('.').pop()?.toLowerCase() || '';
  return extension === name.toLowerCase() ? '' : extension;
}

function getProjectRelativeFilePath(
  filePath: string,
  projectId?: string
): string | undefined {
  const normalizedPath = normalizeOutputPath(filePath);
  if (projectId) {
    const projectMarker = `/project_${projectId}/`;
    const projectIndex = normalizedPath.indexOf(projectMarker);
    if (projectIndex !== -1) {
      return normalizedPath.slice(projectIndex + projectMarker.length);
    }
  }

  return normalizedPath.match(/\/project_[^/]+\/(.+)$/)?.[1];
}

function buildRemoteFileInfoPath({
  baseURL,
  email,
  projectId,
  relativePath,
}: {
  baseURL?: string;
  email?: string;
  projectId?: string;
  relativePath?: string;
}): string | undefined {
  if (!baseURL || !email || !projectId || !relativePath) {
    return undefined;
  }

  const params = new URLSearchParams({
    path: relativePath,
    project_id: projectId,
    email,
  });

  return `${baseURL.replace(/\/$/, '')}/files/stream?${params.toString()}`;
}

export function extractFinalOutputFileList(
  content: string,
  projectId?: string,
  email?: string,
  baseURL?: string
): FileInfo[] {
  if (!content) {
    return [];
  }

  const fileInfos: FileInfo[] = [];
  const seen = new Set<string>();
  const parseableContent = content.replace(
    FINAL_OUTPUT_SANDBOX_SCHEME_REGEX,
    '$1'
  );

  for (const match of parseableContent.matchAll(FINAL_OUTPUT_FILE_PATH_REGEX)) {
    const filePath = normalizeOutputPath(match[0]);
    if (!filePath || filePath.startsWith('//') || filePath.includes('://')) {
      continue;
    }

    const name = getOutputFileNameFromPath(filePath);
    const type = getFileTypeFromName(name);
    if (!name || !FINAL_OUTPUT_FILE_EXTENSIONS.has(type)) {
      continue;
    }

    const relativePath = getProjectRelativeFilePath(filePath, projectId);
    const remotePath = buildRemoteFileInfoPath({
      baseURL,
      email,
      projectId,
      relativePath,
    });
    const identity = normalizeOutputPath(relativePath || filePath);
    if (seen.has(identity)) {
      continue;
    }

    seen.add(identity);
    fileInfos.push({
      name,
      type,
      path: remotePath || filePath,
      icon: FileText,
      relativePath,
      isRemote: Boolean(remotePath),
    });
  }

  return fileInfos;
}

function getFileInfoIdentities(file: FileInfo): string[] {
  return [
    file.relativePath,
    file.path,
    file.name,
    getOutputFileNameFromPath(file.path || ''),
  ]
    .filter(Boolean)
    .map((value) => normalizeOutputPath(value as string).toLowerCase());
}

function isLegacySandboxDrivePath(
  existingPath: string,
  extractedPath: string
): boolean {
  const normalizedExisting = normalizeOutputPath(existingPath).toLowerCase();
  const normalizedExtracted = normalizeOutputPath(extractedPath).toLowerCase();
  return normalizedExisting === `x:${normalizedExtracted}`;
}

export function mergeFileInfoLists(
  existingFileList: FileInfo[],
  extractedFileList: FileInfo[]
): FileInfo[] {
  const merged = [...existingFileList];
  const mergedIdentities = merged.map(getFileInfoIdentities);

  extractedFileList.forEach((file) => {
    const identities = getFileInfoIdentities(file);
    const existingIndex = mergedIdentities.findIndex((existingIdentities) =>
      identities.some((identity) => existingIdentities.includes(identity))
    );

    if (existingIndex === -1) {
      merged.push(file);
      mergedIdentities.push(identities);
      return;
    }

    const existingFile = merged[existingIndex];
    if (
      (file.isRemote && !existingFile.isRemote) ||
      isLegacySandboxDrivePath(existingFile.path, file.path)
    ) {
      merged[existingIndex] = {
        ...existingFile,
        ...file,
      };
      mergedIdentities[existingIndex] = identities;
    }
  });

  return merged;
}

const normalizeToolkitMessage = (value: unknown) => {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const isSingleAgentEventName = (value: unknown) =>
  typeof value === 'string' &&
  (value === 'single_agent' ||
    value === 'Agents.single_agent' ||
    value.endsWith('.single_agent'));

const ensureSingleAgentAssignment = (
  taskAssigning: Agent[],
  taskId: string,
  agentId?: string
) => {
  const existingIndex = taskAssigning.findIndex(
    (agent) => agent.type === 'single_agent'
  );
  if (existingIndex !== -1) return existingIndex;
  taskAssigning.push({
    agent_id: agentId || `${taskId}-single-agent`,
    name: 'Undisclosed Agent',
    type: 'single_agent',
    status: AgentStatusValue.RUNNING,
    tasks: [],
    log: [],
  });
  return taskAssigning.length - 1;
};

/** Persist subtask edits to backend via PUT /task/{project_id}. */
const persistSubtaskEdits = async (taskInfo: TaskInfo[]) => {
  const projectId = useProjectStore.getState().activeProjectId;
  if (!projectId) return;

  const nonEmpty = taskInfo.filter((t) => t.content !== '');
  await fetchPut(`/task/${projectId}`, { task: nonEmpty });
};

const resolveProcessTaskIdForToolkitEvent = (
  tasksById: Record<string, Task>,
  currentTaskId: string,
  agentName: string | undefined,
  processTaskId: unknown
) => {
  const currentTask = tasksById[currentTaskId];
  const taskRunning = currentTask?.taskRunning ?? [];
  const taskInfo = currentTask?.taskInfo ?? [];
  const taskAssigning = currentTask?.taskAssigning ?? [];

  const hasTaskId = (id: string) =>
    taskRunning.some((task) => task.id === id) ||
    taskInfo.some((task) => task.id === id) ||
    taskAssigning.some((agent) => agent.tasks.some((task) => task.id === id));

  const singleAgent = taskAssigning.find(
    (agent) => agent.type === 'single_agent'
  );
  const singleAgentTasks = singleAgent?.tasks ?? [];
  const singleAgentRunning =
    singleAgentTasks.find((task) => task.status === TaskStatus.RUNNING) ||
    taskRunning.find((task) => task.status === TaskStatus.RUNNING) ||
    singleAgentTasks.find((task) => task.status !== TaskStatus.COMPLETED) ||
    taskRunning.find((task) => task.status !== TaskStatus.COMPLETED);

  const direct = typeof processTaskId === 'string' ? processTaskId : '';
  if (direct && hasTaskId(direct)) return direct;
  if (singleAgentRunning?.id) return singleAgentRunning.id;

  // Prefer a task owned by the same agent
  const match = taskRunning.findLast(
    (t: any) =>
      typeof t?.id === 'string' &&
      t.id &&
      (agentName ? t.agent?.type === agentName : true)
  );
  if (match?.id) return match.id as string;
  // Fallback to the latest running task id
  const last = taskRunning.at(-1);
  if (typeof last?.id === 'string' && last.id) return last.id;
  if (direct) return direct;
  return '';
};
// Throttle streaming decompose text updates to prevent excessive re-renders
const streamingDecomposeTextBuffer: Record<string, string> = {};
const streamingDecomposeTextTimers: Record<
  string,
  ReturnType<typeof setTimeout>
> = {};
// TTFT (Time to First Token) tracking for task decomposition
const ttftTracking: Record<
  string,
  { confirmedAt: number; firstTokenLogged: boolean }
> = {};
//one send->first-token line per turn, keyed by the user message it started from
const ttftSubmitLogged: Record<string, string> = {};

// Track which executionIds have already been reported to prevent duplicate updates
const reportedExecutionIds = new Set<string>();

// Helper function to update trigger execution status using executionId from task
const updateTriggerExecutionStatus = async (
  chatStoreState: ChatStore,
  projectId: string | null | undefined,
  currentTaskId: string,
  status: import('@/types').ExecutionStatus,
  tokens: number,
  errorMessage?: string
) => {
  console.log('[updateTriggerExecutionStatus] Called with:', {
    projectId,
    currentTaskId,
    status,
    tokens,
  });

  // Get executionId directly from the task
  const executionId = chatStoreState.tasks[currentTaskId]?.executionId;

  if (!executionId) {
    // No executionId means this is not a trigger-initiated task, skip silently
    console.log(
      '[updateTriggerExecutionStatus] No executionId found for task:',
      currentTaskId,
      '- skipping (not a trigger-initiated task)'
    );
    return;
  }

  // Check if this execution has already been reported
  if (reportedExecutionIds.has(executionId)) {
    console.log(
      '[updateTriggerExecutionStatus] Execution already reported:',
      executionId
    );
    return;
  }

  try {
    // Mark as reported to prevent duplicate updates
    reportedExecutionIds.add(executionId);

    // Call the API to update execution status
    await proxyUpdateTriggerExecution(
      executionId,
      {
        status,
        completed_at: new Date().toISOString(),
        ...(errorMessage && { error_message: errorMessage }),
        tokens_used: tokens,
      },
      { projectId: projectId || undefined }
    );

    console.log(
      '[updateTriggerExecutionStatus] Execution status updated:',
      executionId,
      '->',
      status
    );
  } catch (err) {
    console.warn(
      `[updateTriggerExecutionStatus] Failed to update execution status to ${status}:`,
      err
    );
    // Remove from reported set so it can be retried
    reportedExecutionIds.delete(executionId);
  }
};

/**
 * Resolve the currently selected model for a Project so it can be sent with a
 * follow-up (improve) request. This honors a model pinned on the Project (from
 * the last conversation) and falls back to the user's global defaults, matching
 * the resolution that `startTask` uses when starting a new conversation.
 *
 * Returns the model request fields the backend needs to rebuild the agent, or
 * `null` when the model cannot be determined.
 */
export async function resolveChatModelForProject(
  projectId: string | null
): Promise<null | {
  model_platform: string;
  model_type: string;
  api_key: string;
  api_url?: string;
  auth_source?: 'codex_subscription';
  model_config_dict?: Record<string, unknown>;
  extra_params?: Record<string, unknown>;
}> {
  const projectStore = useProjectStore.getState();
  const authStore = getAuthStore();

  const pinnedModelSelection = projectId
    ? projectStore.getProjectModel(projectId)
    : null;
  const effectiveModelType =
    pinnedModelSelection?.modelType ?? authStore.modelType;

  // BYOK product: every non-Codex selection resolves to one of the user's own
  // configured providers (custom API keys or local runtimes). This deliberately
  // also catches the legacy `'cloud'`/undefined default — the vendor cloud
  // (gpt-5.5) is retired here, so a persisted `modelType: 'cloud'` from before
  // this change still runs on the user's preferred BYOK provider instead of
  // failing on a cloud key that doesn't exist. Codex keeps its own auth path.
  if (effectiveModelType !== 'codex_subscription') {
    let provider: any = null;
    if (pinnedModelSelection?.provider_id !== undefined) {
      try {
        const res = await proxyFetchGet('/api/v1/providers');
        const providerList = Array.isArray(res) ? res : res.items || [];
        provider =
          providerList.find(
            (p: { id: number }) => p.id === pinnedModelSelection.provider_id
          ) || null;
      } catch (error) {
        console.error('Failed to load pinned model provider:', error);
      }
    }
    if (!provider) {
      const res = await proxyFetchGet('/api/v1/providers', {
        prefer: true,
      });
      const providerList = Array.isArray(res) ? res : res.items || [];
      provider = providerList[0];
    }
    if (!provider) {
      return null;
    }
    const { modelConfigDict, extraParams } = splitProviderConfig(
      provider.encrypted_config
    );
    return {
      api_key: provider.api_key,
      model_type: provider.model_type,
      model_platform: provider.provider_name,
      api_url: provider.endpoint_url || provider.api_url,
      model_config_dict: modelConfigDict,
      extra_params: extraParams,
      auth_source: undefined,
    };
  }

  // (Vendor cloud model resolution retired — this app is BYOK/custom + local
  // only. The `!== 'codex_subscription'` branch above now handles every
  // non-Codex case, including the legacy 'cloud' default.)

  if (effectiveModelType === 'codex_subscription') {
    const codexModelId =
      pinnedModelSelection?.codex_model_type ||
      authStore.codex_model_type ||
      'gpt-5.5';
    return {
      api_key: '',
      model_type: codexModelId,
      model_platform: 'openai',
      api_url: '',
      model_config_dict: {},
      extra_params: {},
      auth_source: 'codex_subscription',
    };
  }

  return null;
}

const chatStore = (initial?: Partial<ChatStore>) =>
  createStore<ChatStore>()((set, get) => ({
    activeTaskId: null,
    nextTaskId: null,
    tasks: initial?.tasks ?? {},
    updateCount: 0,
    hydrateTask(taskId: string, state: Task) {
      set((s) => ({
        activeTaskId: taskId,
        tasks: {
          ...s.tasks,
          [taskId]: {
            ...state,
            // Transient approval notices never survive a reload or a cached
            // snapshot.
            messages: (state.messages ?? []).filter(
              (m) => m.step !== AgentStep.APPROVAL_OUTCOME
            ),
            // Never resurrect a task as pending / awaiting confirmation
            // from a cached snapshot — those are in-flight flags only.
            isPending: false,
            activeAsk: '',
            askList: [],
            activeApproval: null,
            autoConfirmDeadline: null,
            streamingDecomposeText: '',
            // File handles can't round-trip through JSON, so cached
            // attaches always come back empty.
            attaches: [],
          },
        },
      }));
    },
    create(id?: string, type?: any) {
      const taskId = id ? id : generateUniqueId();
      console.log('Create Task', taskId);
      set((state) => ({
        activeTaskId: taskId,
        tasks: {
          ...state.tasks,
          [taskId]: {
            type: type,
            source: 'user',
            messages: [],
            summaryTask: '',
            taskInfo: [],
            attaches: [],
            taskRunning: [],
            taskAssigning: [],
            fileList: [],
            webViewUrls: [],
            activeAsk: '',
            askList: [],
            activeApproval: null,
            progressValue: 0,
            isPending: false,
            activeWorkspace: 'workflow',
            hasMessages: false,
            activeAgent: '',
            status: ChatTaskStatus.PENDING,
            taskTime: 0,
            tokens: 0,
            elapsed: 0,
            hasWaitComfirm: false,
            cotList: [],
            hasAddWorker: false,
            nuwFileNum: 0,
            delayTime: 0,
            selectedFile: null,
            snapshots: [],
            snapshotsTemp: [],
            isTakeControl: false,
            planDirty: false,
            autoConfirmDeadline: null,
            streamingDecomposeText: '',
            executionId: undefined,
            createdAt: Date.now(),
          },
        },
      }));
      return taskId;
    },
    computedProgressValue(taskId: string) {
      const { tasks, setProgressValue, activeTaskId } = get();
      const taskRunning = [...tasks[taskId].taskRunning];
      const finishedTask = taskRunning?.filter(
        (task) =>
          task.status === TaskStatus.COMPLETED ||
          task.status === TaskStatus.FAILED
      ).length;
      const taskProgress = (
        ((finishedTask || 0) / (taskRunning?.length || 0)) *
        100
      ).toFixed(2);
      setProgressValue(activeTaskId as string, Number(taskProgress));
    },
    removeTask(taskId: string) {
      // Clean up any pending auto-confirm timers when removing a task
      try {
        if (autoConfirmTimers[taskId]) {
          clearTimeout(autoConfirmTimers[taskId]);
          delete autoConfirmTimers[taskId];
        }
        get().setAutoConfirmDeadline(taskId, null);
      } catch (error) {
        console.warn('Error clearing auto-confirm timer in removeTask:', error);
      }

      // Clean up SSE connection if it exists
      try {
        if (activeSSEControllers[taskId]) {
          activeSSEControllers[taskId].controller.abort();
          delete activeSSEControllers[taskId];
        }
      } catch (error) {
        console.warn('Error aborting SSE connection in removeTask:', error);
      }

      set((state) => {
        delete state.tasks[taskId];
        return {
          tasks: {
            ...state.tasks,
          },
        };
      });
    },
    updateMessage(taskId: string, messageId: string, message: Message) {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task) return state;
        const messages = task.messages.map((m) => {
          if (m.id === messageId) {
            return message;
          }
          return m;
        });
        return {
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              messages,
            },
          },
        };
      });
      // Re-persist an updated content-bearing agent message so late mutations
      // (e.g. the END step gaining its merged fileList) survive a reload. The
      // queue coalesces and the backend upserts by id, so this is idempotent.
      try {
        if (message?.role === 'agent') {
          const step = (message as any)?.step;
          const content = (message as any)?.content;
          const hasContent =
            typeof content === 'string' ? content.trim().length > 0 : !!content;
          if (
            step &&
            hasContent &&
            // Approval outcomes are transient notices, not transcript content.
            step !== AgentStep.APPROVAL_OUTCOME
          ) {
            const projectId = useProjectStore.getState().activeProjectId;
            const { getAllChatStores } = useProjectStore.getState();
            const chatStores = projectId ? getAllChatStores(projectId) : [];
            const chatEntry = chatStores.find((e) =>
              Object.prototype.hasOwnProperty.call(e.chatStore.getState().tasks, taskId)
            );
            const chatId = chatEntry?.chatId;
            const task = get().tasks[taskId];
            const lastUser = [...(task?.messages || [])]
              .reverse()
              .find((m: any) => m.role === 'user');
            const queryId = lastUser?.id;
            if (chatId && queryId) {
              (async () => {
                const { enqueueTurnPost } = await import('@/lib/turns');
                // Persist the conversation's cumulative token count with the
                // assistant turn so the usage overview reports a real total
                // (backend keeps the max across turns).
                const turnTokens = get().tasks[taskId]?.tokens || 0;
                // Persist the peak single-request size alongside the turn so the
                // context-window gauge survives a reload (backend keeps the max).
                const turnLastRequestTokens =
                  get().tasks[taskId]?.lastRequestTokens || 0;
                enqueueTurnPost(
                  chatId,
                  queryId,
                  'assistant',
                  {
                    id: message.id,
                    step,
                    content: String(content ?? ''),
                    reasoning: (message as any)?.reasoning ?? null,
                    activities: (message as any)?.activities ?? null,
                    testRuns: (message as any)?.testRuns ?? null,
                    agent_name: (message as any)?.agent_name || null,
                    attaches: (message as any)?.attaches || [],
                    fileList: (message as any)?.fileList || [],
                    createdAt: new Date().toISOString(),
                  },
                  undefined,
                  turnTokens,
                  turnLastRequestTokens
                );
              })().catch((e) =>
                console.warn('Failed to enqueue assistant turn update persist:', e)
              );
            }
          }
        }
      } catch (persistErr) {
        console.warn('Error in updateMessage persist hook:', persistErr);
      }
    },
    stopTask(taskId: string) {
      // Abort the SSE connection for this task
      try {
        if (activeSSEControllers[taskId]) {
          console.log(`Stopping SSE connection for task ${taskId}`);
          activeSSEControllers[taskId].controller.abort();
          delete activeSSEControllers[taskId];
        }
      } catch (error) {
        console.warn('Error aborting SSE connection in stopTask:', error);
        // Even if abort fails, still clean up the reference
        try {
          delete activeSSEControllers[taskId];
        } catch (cleanupError) {
          console.warn(
            'Error cleaning up SSE controller reference:',
            cleanupError
          );
        }
      }

      // Clean up any pending auto-confirm timers
      try {
        if (autoConfirmTimers[taskId]) {
          clearTimeout(autoConfirmTimers[taskId]);
          delete autoConfirmTimers[taskId];
        }
        get().setAutoConfirmDeadline(taskId, null);
      } catch (error) {
        console.warn('Error clearing auto-confirm timer in stopTask:', error);
      }

      // Update task status to finished - ensure this happens even if cleanup fails
      try {
        set((state) => {
          // Check if task exists before updating
          if (!state.tasks[taskId]) {
            console.warn(`Task ${taskId} not found when trying to stop it`);
            return state;
          }

          return {
            ...state,
            tasks: {
              ...state.tasks,
              [taskId]: {
                ...state.tasks[taskId],
                status: ChatTaskStatus.FINISHED,
              },
            },
          };
        });
      } catch (error) {
        console.error(
          'Error updating task status to finished in stopTask:',
          error
        );
      }
    },
    startTask: async (
      taskId: string,
      type?: string,
      shareToken?: string,
      delayTime?: number,
      messageContent?: string,
      messageAttaches?: File[],
      executionId?: string,
      projectId?: string,
      sessionMode?: SessionModeType,
      options?: StartTaskOptions
    ) => {
      const { setDelayTime, setType } = get();
      if (type === 'replay') {
        setDelayTime(taskId, delayTime as number);
        setType(taskId, type);
      }

      //ProjectStore must exist as chatStore is already
      const projectStore = useProjectStore.getState();
      const isLiveTask = !type || type === 'normal';
      const project_id = isLiveTask
        ? projectId
        : projectId || projectStore.activeProjectId;
      if (isLiveTask && !project_id) {
        throw new Error('No active Project selected.');
      }
      const startOptions = options || {};
      // A resume re-attaches a live consumer to an existing Project without
      // starting a new turn (no new chat store, no user message, no enqueue).
      // Used when a follow-up is sent after the session stream died (brain
      // restart, idle drop) so the improve POST has a live consumer to drain it.
      const isResume = !!startOptions.resume && isLiveTask;
      const project =
        isLiveTask && project_id
          ? projectStore.getProjectById(project_id)
          : null;
      if (isLiveTask && !project) {
        throw new Error('Selected Project is not available.');
      }
      const sessionModeForRequest =
        sessionMode || project?.mode || SessionMode.SINGLE_AGENT;
      // Track genuine, user-facing task starts (skip replay/share playback and
      // resumes, which are not a new task submission).
      // Powers the "time to first task" lifecycle event.
      if (isLiveTask && !isResume) {
        const submitWorkers = getWorkerList();
        const submitHasMcp = submitWorkers.some(
          (w) => (w.workerInfo?.mcp_tools?.length ?? 0) > 0
        );
        recordTaskSubmitted({
          session_mode: sessionModeForRequest,
          task_source: executionId ? 'trigger' : 'user',
          agent_count: submitWorkers.length,
          has_mcp: submitHasMcp,
        });
        if (sessionModeForRequest === SessionMode.WORKFORCE) {
          recordFeatureUsed('multi_agent', {
            session_mode: sessionModeForRequest,
          });
        }
      }
      if (project_id && !project?.mode) {
        useSpaceStore
          .getState()
          .updateProjectMeta(project_id, { mode: sessionModeForRequest });
      }
      //Create a new chatStore on Start
      let newTaskId = taskId;
      let targetChatStore = { getState: () => get() }; // Default to current store
      /**
       * Replay creates its own chatStore for each task with replayProject
       */
      if (project_id && type !== 'replay' && !isResume) {
        console.log('Creating a new Chat Instance for current project on end');
        const newChatResult = projectStore.appendInitChatStore(
          project_id,
          startOptions.preserveTaskId ? taskId : undefined
        );

        if (newChatResult) {
          newTaskId = newChatResult.taskId;
          targetChatStore = newChatResult.chatStore;
          targetChatStore.getState().setIsPending(newTaskId, true);

          // Set executionId if this is a trigger-initiated task
          if (executionId) {
            targetChatStore.getState().setExecutionId(newTaskId, executionId);
            targetChatStore.getState().setTaskSource(newTaskId, 'trigger');
          } else {
            targetChatStore.getState().setTaskSource(newTaskId, 'user');
          }

          //From handleSend if message is given
          // Add the message to the new chatStore if provided
          if (messageContent) {
            targetChatStore.getState().addMessages(newTaskId, {
              id: generateUniqueId(),
              role: 'user',
              content: startOptions.displayContent ?? messageContent,
              attaches: messageAttaches || [],
              selections: startOptions.selections,
            });
            targetChatStore.getState().setHasMessages(newTaskId, true);
          }
        }
      }
      // For replay/share playback the real session mode is unknown until the
      // playback re-emits `todo_state` / `to_sub_tasks`. Pre-setting it here
      // would flash the wrong side panel when loading a saved session, so
      // only seed it for live tasks; playback resolves it from the events.
      if (!type || type === 'normal') {
        targetChatStore
          .getState()
          .setTaskSessionMode(newTaskId, sessionModeForRequest);
      }

      const finishStartupFailure = () => {
        if (!isLiveTask) return;
        const targetState = targetChatStore.getState();
        const task = targetState.tasks[newTaskId];
        if (!task) return;
        if (activeSSEControllers[newTaskId]) {
          try {
            activeSSEControllers[newTaskId].controller.abort();
          } catch {
            // Ignore abort errors while cleaning up a failed startup.
          }
          delete activeSSEControllers[newTaskId];
        }
        if (task.isPending) {
          targetState.setIsPending(newTaskId, false);
        }
        if (task.status !== ChatTaskStatus.FINISHED) {
          targetState.setStatus(newTaskId, ChatTaskStatus.FINISHED);
        }
      };

      // Render the new turn before waiting for Brain. This keeps the project
      // page responsive and locks the composer through the task's pending state.
      if (!type || type === 'normal') {
        console.log('[startTask] Checking if backend is ready...');
        const isBackendReady = await waitForBackendReady(60000, 500);

        if (!isBackendReady) {
          console.error('[startTask] Backend is not ready, cannot start task');
          // A task failure, not a launch failure — this can fire hours after
          // a successful launch and would otherwise skew launch-failure rate.
          recordTaskFailed({
            error_type: 'backend_unavailable',
            session_mode: sessionModeForRequest,
          });
          const targetState = targetChatStore.getState();
          targetState.addMessages(newTaskId, {
            id: generateUniqueId(),
            role: 'agent',
            content:
              '❌ Backend service is not ready. Please wait a moment and try again, or restart the application if the problem persists.',
          });
          targetState.setIsPending(newTaskId, false);
          targetState.setStatus(newTaskId, ChatTaskStatus.FINISHED);
          return;
        }
        console.log('[startTask] Backend is ready, proceeding with task...');
      }

      const {
        token,
        language,
        modelType,
        cloud_model_type,
        codex_model_type,
        governanceMode,
        memoryEnabled,
        keepBrowserWarm,
        showThinking,
        clearBackupsAfterTurn,
        email,
        user_id,
      } = getAuthStore();
      const workerList = getWorkerList();
      const { getLastUserMessage: _getLastUserMessage } = get();
      let systemLanguage = language;
      if (language === 'system') {
        try {
          // Desktop resolves the OS language over IPC; the embed (no IPC) falls
          // back to the browser's language instead of hardcoding English.
          systemLanguage =
            (await getHostIpcRenderer()?.invoke?.('get-system-language')) ??
            (typeof navigator !== 'undefined' ? navigator.language : 'en') ??
            'en';
        } catch {
          systemLanguage =
            (typeof navigator !== 'undefined' ? navigator.language : 'en') ??
            'en';
        }
      }

      // Replay/share APIs live on the server side, not Brain. An embedded host
      // (mountAgentPanel) injects the proxy base at runtime and is served from a
      // PRODUCTION bundle (import.meta.env.DEV === false, VITE_BASE_URL unset),
      // so without this the playback URL became `undefined/api/...` → 404 and
      // replay streamed nothing (empty "planning" skeleton on reload). Prefer
      // the injected proxy; otherwise keep the original dev/build behavior.
      const injectedProxyBase = getConnectionConfig().proxyEndpoint;
      const serverBaseUrl = injectedProxyBase
        ? injectedProxyBase.replace(/\/+$/, '')
        : import.meta.env.DEV
          ? window.location.origin
          : import.meta.env.VITE_BASE_URL;
      const api =
        type == 'share'
          ? `${serverBaseUrl}/api/v1/chat/share/playback/${shareToken}?delay_time=${delayTime}`
          : type == 'replay'
            ? `${serverBaseUrl}/api/v1/chat/steps/playback/${newTaskId}?delay_time=${delayTime}`
            : '/chat';

      const { tasks: _tasks } = get();
      let historyId: string | null =
        startOptions.historyId != null
          ? String(startOptions.historyId)
          : project_id
            ? projectStore.getHistoryId(project_id)
            : null;
      let snapshots: any = [];
      // A normal first startTask creates the turn's chat store up front, so the
      // FIRST `confirmed` on the stream must reuse it (skipFirstConfirm=true).
      // A resume is different: it attaches to an ALREADY-started Project and
      // enqueues no initial turn, so the first `confirmed` it sees belongs to
      // the follow-up turn. Treat that confirm as a follow-up (false) so it opens
      // a FRESH task/store for the new turn. Otherwise the follow-up runs inside
      // the previous (finished) task and inherits its plan card + execution
      // summary — the "carried over" content that only gets replaced when the
      // agent emits its own.
      let skipFirstConfirm = !isResume;
      let playbackFirstStepTimeMs: number | null = null;
      let playbackLastStepTimeMs: number | null = null;

      // replay or share request
      if (type) {
        const res = await proxyFetchGet(`/api/v1/chat/snapshots`, {
          api_task_id: taskId,
        });
        if (res) {
          snapshots = [
            ...new Map(
              res.map((item: any) => [item.camel_task_id, item])
            ).values(),
          ];
        }
      }

      // Reuse the model captured on this Project (if any) so follow-up runs
      // keep the conversation's model even when the global default changed.
      const pinnedModelSelection =
        !type && project_id ? projectStore.getProjectModel(project_id) : null;
      const effectiveModelType = pinnedModelSelection?.modelType ?? modelType;
      let resolvedProviderId: number | undefined;
      let resolvedCloudModelId: string | undefined;
      let resolvedCodexModelId: string | undefined;

      // get current model
      let apiModel = {
        api_key: '',
        model_type: '',
        model_platform: '',
        api_url: '',
        model_config_dict: {},
        extra_params: {},
        auth_source: undefined as 'codex_subscription' | undefined,
      };
      if (
        !type &&
        (effectiveModelType === 'custom' || effectiveModelType === 'local')
      ) {
        let provider: any = null;
        if (pinnedModelSelection?.provider_id !== undefined) {
          try {
            const res = await proxyFetchGet('/api/v1/providers');
            const providerList = Array.isArray(res) ? res : res.items || [];
            provider =
              providerList.find(
                (p: { id: number }) => p.id === pinnedModelSelection.provider_id
              ) || null;
          } catch (error) {
            console.error('Failed to load pinned model provider:', error);
          }
          if (!provider) {
            toast.warning(
              'The model used earlier in this conversation is no longer available. Falling back to the default model.'
            );
          }
        }
        if (!provider) {
          const res = await proxyFetchGet('/api/v1/providers', {
            prefer: true,
          });
          const providerList = Array.isArray(res) ? res : res.items || [];
          provider = providerList[0];
        }

        if (!provider) {
          finishStartupFailure();
          throw new Error(
            'No model provider configured. Please go to Agents > Models and configure at least one model provider as default.'
          );
        }

        const { modelConfigDict, extraParams } = splitProviderConfig(
          provider.encrypted_config
        );
        apiModel = {
          api_key: provider.api_key,
          model_type: provider.model_type,
          model_platform: provider.provider_name,
          api_url: provider.endpoint_url || provider.api_url,
          model_config_dict: modelConfigDict,
          extra_params: extraParams,
          auth_source: undefined,
        };
        resolvedProviderId = provider.id;
      } else if (!type && effectiveModelType === 'cloud') {
        const requestedCloudModelId =
          pinnedModelSelection?.cloud_model_type || cloud_model_type;
        const cloudModelStore = getCloudModelStore();
        let resolvedCloudModel = cloudModelStore.resolveCloudModel(
          requestedCloudModelId
        );
        if (!resolvedCloudModel || resolvedCloudModel.source !== 'selected') {
          await cloudModelStore.fetchCloudModels(true);
          resolvedCloudModel = getCloudModelStore().resolveCloudModel(
            requestedCloudModelId
          );
        }
        if (!resolvedCloudModel) {
          finishStartupFailure();
          throw new Error(
            'Failed to resolve cloud model. Please try again or choose another model in Agents > Models.'
          );
        }
        if (
          resolvedCloudModel.source === 'default' &&
          resolvedCloudModel.requestedModelId
        ) {
          const message = `Model ${resolvedCloudModel.requestedModelId} is no longer available; switched to ${resolvedCloudModel.model.display_name}.`;
          console.warn(message);
          toast.warning(message);
        }
        if (
          !pinnedModelSelection &&
          resolvedCloudModel.model.id !== cloud_model_type
        ) {
          getAuthStore().setCloudModelType(resolvedCloudModel.model.id);
        }

        let res: any;
        try {
          res = await proxyFetchGet('/api/v1/user/key');
        } catch (error: any) {
          finishStartupFailure();
          const responseData = error?.response?.data;
          if (
            hasApiCode(responseData, API_CODE_TRIAL_LIMIT) ||
            hasApiCode(error, API_CODE_TRIAL_LIMIT)
          ) {
            throw new Error(
              responseData?.text ||
                error?.message ||
                'Free trial usage limit reached. Switch to a local/custom model or use another API key to continue.'
            );
          }
          throw error;
        }
        if (hasApiCode(res, API_CODE_TRIAL_LIMIT)) {
          finishStartupFailure();
          throw new Error(
            res.text ||
              'Free trial usage limit reached. Switch to a local/custom model or use another API key to continue.'
          );
        }
        if (!res.value) {
          finishStartupFailure();
          throw new Error(
            res.text ||
              'Failed to get cloud model key. Please check your account or model settings.'
          );
        }
        if (res.warning_code && res.warning_code === '21') {
          showStorageToast();
        }
        apiModel = {
          api_key: res.value,
          model_type: resolvedCloudModel.model.model_type,
          model_platform: resolvedCloudModel.model.model_platform,
          api_url: res.api_url,
          model_config_dict: {},
          extra_params: {},
          auth_source: undefined,
        };
        resolvedCloudModelId = resolvedCloudModel.model.id;
      } else if (!type && effectiveModelType === 'codex_subscription') {
        const codexModelId =
          pinnedModelSelection?.codex_model_type ||
          codex_model_type ||
          'gpt-5.5';
        apiModel = {
          api_key: '',
          model_type: codexModelId,
          model_platform: 'openai',
          api_url: '',
          model_config_dict: {},
          extra_params: {},
          auth_source: 'codex_subscription',
        };
        resolvedCodexModelId = codexModelId;
      }

      // Capture the resolved model on the Project so later runs (including
      // conversations reloaded from history) keep using it.
      if (!type && project_id && apiModel.model_platform) {
        projectStore.setProjectModel(project_id, {
          modelType: effectiveModelType,
          ...(resolvedCloudModelId
            ? { cloud_model_type: resolvedCloudModelId }
            : {}),
          ...(resolvedCodexModelId
            ? { codex_model_type: resolvedCodexModelId }
            : {}),
          ...(resolvedProviderId !== undefined
            ? { provider_id: resolvedProviderId }
            : {}),
          model_platform: apiModel.model_platform,
          model_type: apiModel.model_type,
        });
      }

      // Get search engine configuration for custom mode
      let searchConfig: Record<string, string> = {};
      if (!type && effectiveModelType === 'custom') {
        try {
          const configsRes = await proxyFetchGet('/api/v1/configs');
          const configs = Array.isArray(configsRes) ? configsRes : [];

          // Extract Google Search API keys
          const googleApiKey = configs.find(
            (c: any) =>
              c.config_group?.toLowerCase() === 'search' &&
              c.config_name === 'GOOGLE_API_KEY'
          )?.config_value;

          const searchEngineId = configs.find(
            (c: any) =>
              c.config_group?.toLowerCase() === 'search' &&
              c.config_name === 'SEARCH_ENGINE_ID'
          )?.config_value;

          if (googleApiKey && searchEngineId) {
            searchConfig = {
              GOOGLE_API_KEY: googleApiKey,
              SEARCH_ENGINE_ID: searchEngineId,
            };
            console.log('Loaded custom search configuration');
          }
        } catch (error) {
          console.error('Failed to load search configuration:', error);
        }
      }

      let remoteSubAgentConfig = null;
      if (!type) {
        try {
          const providersRes = await proxyFetchGet(
            '/api/v1/remote-sub-agent-providers',
            { provider_name: REMOTE_SUB_AGENT_PROVIDER_ID, enabled: true }
          );
          const providerList = Array.isArray(providersRes)
            ? providersRes
            : providersRes.items || [];
          const remoteSubAgentProvider = providerList[0];
          remoteSubAgentConfig = toRemoteSubAgentRuntimeConfig(
            normalizeRemoteSubAgentProvider(remoteSubAgentProvider)
          );
        } catch (error) {
          console.error(
            'Failed to load remote sub agent configuration:',
            error
          );
        }
      }

      const workerProviderIds = !type
        ? workerList
            .map((worker) => worker.workerInfo?.model_provider_id)
            .filter((providerId): providerId is number =>
              Number.isInteger(providerId)
            )
        : [];
      const workerProvidersById = new Map<number, any>();
      if (workerProviderIds.length > 0) {
        let workerProviderList: any[];
        try {
          const providersRes = await proxyFetchGet('/api/v1/providers');
          workerProviderList = Array.isArray(providersRes)
            ? providersRes
            : providersRes.items || [];
        } catch (error) {
          finishStartupFailure();
          throw new Error(
            'Failed to load the model provider configured for a worker.',
            { cause: error }
          );
        }

        workerProviderList.forEach((provider) => {
          workerProvidersById.set(Number(provider.id), provider);
        });

        const missingWorker = workerList.find((worker) => {
          const providerId = worker.workerInfo?.model_provider_id;
          return (
            Number.isInteger(providerId) &&
            !workerProvidersById.has(providerId as number)
          );
        });
        if (missingWorker) {
          finishStartupFailure();
          throw new Error(
            `The model provider configured for worker "${missingWorker.name}" is no longer available. Please edit the worker and select another model.`
          );
        }
      }

      const connectorGatewayMcpConfig = !type
        ? await buildConnectorGatewayMcpConfig(token)
        : null;

      const addWorkers = workerList.map((worker) => {
        const providerId = worker.workerInfo?.model_provider_id;
        const provider = Number.isInteger(providerId)
          ? workerProvidersById.get(providerId as number)
          : undefined;
        return {
          name: worker.workerInfo?.name,
          description: worker.workerInfo?.description,
          tools: worker.workerInfo?.tools,
          mcp_tools: mergeMcpConfigs(
            worker.workerInfo?.mcp_tools,
            connectorGatewayMcpConfig
          ),
          custom_model_config: provider
            ? buildAgentModelConfigFromProvider(provider)
            : undefined,
        };
      });

      // get env path (Electron only)
      let envPath = '';
      if (!type) {
        try {
          envPath =
            (await getHostIpcRenderer()?.invoke?.('get-env-path', email)) ?? '';
        } catch (error) {
          console.log('get-env-path error', error);
        }
      }

      // create history
      const spaceId = resolveSpaceIdForProject(project_id);
      if (spaceId && project_id && project?.spaceId !== spaceId) {
        projectStore.setProjectSpace(project_id, spaceId);
      }
      const requestSpace = spaceId
        ? useSpaceStore.getState().getSpaceById(spaceId)
        : null;
      // Prefer the active Space's bound root, but ALWAYS fall back to the folder
      // actually open in the host editor. The active Space can be a rootless
      // scratch/placeholder space (bootstrapWorkspace runs async and isn't
      // awaited), in which case the request would otherwise carry no
      // space_root_path and the agent would run in the legacy per-task dir
      // instead of the open folder.
      const spaceRootPath =
        (isLocalWorkspaceSpace(requestSpace)
          ? requestSpace?.rootPath || undefined
          : undefined) || getOpenFolderRoot();
      if (!type && !startOptions.skipHistoryCreate) {
        const authStore = getAuthStore();

        const obj = {
          space_id: spaceId,
          project_id: project_id,
          task_id: newTaskId,
          run_id: newTaskId,
          // Forward the open folder so the brain can bind this conversation to
          // its folder Space even when space_id isn't a folder id (rootless
          // scratch space). This is what makes it show under the folder's
          // History and survive reload.
          space_root_path: spaceRootPath,
          user_id: authStore.user_id,
          // Persist Project execution mode on the server so reload reflects
          // the user's last choice (workforce vs single-agent). Without this
          // Project.mode stays NULL and the picker defaults back to single.
          mode: sessionModeForRequest,
          workdir_mode: project?.workdirMode || undefined,
          question:
            messageContent ||
            (targetChatStore.getState().tasks[newTaskId]?.messages[0]
              ?.content ??
              ''),
          language: systemLanguage,
          model_platform: apiModel.model_platform,
          model_type: apiModel.model_type,
          api_url: effectiveModelType === 'cloud' ? 'cloud' : apiModel.api_url,
          max_retries: 3,
          file_save_path: 'string',
          installed_mcp: 'string',
          status: 1,
          tokens: 0,
        };
        await proxyFetchPost(`/api/v1/chat/history`, obj).then((res) => {
          historyId = res.id;

          /**Save history id for replay reuse purposes.
           * TODO(history): Remove historyId handling to support per projectId
           * instead in history api
           */
          if (project_id && historyId)
            projectStore.setHistoryId(project_id, historyId);
        });
      } else if (!type && project_id && historyId) {
        projectStore.setHistoryId(project_id, historyId);
      }
      let browser_port: number | undefined;
      let cdp_browsers: any[] = [];
      if (!type) {
        try {
          ({ browser_port, cdp_browsers } = await resolveCdpBrowsersForRequest(
            shouldEnsureBrowserForRequest(
              workerList,
              sessionModeForRequest,
              messageContent
            )
          ));
        } catch {
          // Web mode: no CDP
        }
      }

      // Lock the chatStore reference at the start of SSE session to prevent focus changes
      // during active message processing
      let lockedChatStore = targetChatStore;
      let lockedTaskId = newTaskId;

      // Create AbortController for this task's SSE connection
      // First check if there's already an active SSE connection for this task
      if (activeSSEControllers[newTaskId] && type === 'replay') {
        // A history replay must never tear down a live run's stream: the
        // ongoing run is the fresher state, and aborting it kills the run
        // on the backend. Leave the live connection alone.
        console.warn(
          `Task ${newTaskId} already has an active SSE connection, skipping history replay`
        );
        return;
      }
      if (activeSSEControllers[newTaskId]) {
        console.warn(
          `Task ${newTaskId} already has an active SSE connection, aborting old one`
        );
        try {
          activeSSEControllers[newTaskId].controller.abort();
        } catch (error) {
          console.warn('Error aborting existing SSE connection:', error);
        }
        delete activeSSEControllers[newTaskId];
      }

      const abortController = new AbortController();
      activeSSEControllers[newTaskId] = {
        controller: abortController,
        live: isLiveTask,
        projectId: isLiveTask ? (project_id ?? undefined) : undefined,
        lastEventAt: Date.now(),
      };
      if (isLiveTask) {
        ensureSseLivenessWatchdog();
      }

      // Getter functions that use the locked references instead of dynamic ones
      const getCurrentChatStore = () => {
        return lockedChatStore.getState();
      };

      // Get the locked task ID - this won't change during the SSE session
      const getCurrentTaskId = () => {
        return lockedTaskId;
      };

      // Function to update locked references (only for special cases like replay)
      const updateLockedReferences = (
        newChatStore: VanillaChatStore,
        newTaskId: string
      ) => {
        lockedChatStore = newChatStore;
        lockedTaskId = newTaskId;
      };

      const requestBody = !type
        ? {
            space_id: spaceId,
            project_id: project_id,
            task_id: newTaskId,
            run_id: newTaskId,
            space_root_path: spaceRootPath,
            workdir_mode: project?.workdirMode || undefined,
            // A resume sends no question: it only re-opens the consumer for an
            // already-started Project. The follow-up turn is enqueued by the
            // improve POST that follows, so sending the last user message here
            // would run the previous turn again.
            question: isResume
              ? ''
              : messageContent ||
                targetChatStore.getState().getLastUserMessage()?.content,
            resume: isResume,
            model_platform: apiModel.model_platform,
            email,
            user_id: getAuthStore().user_id,
            model_type: apiModel.model_type,
            api_key: apiModel.api_key,
            api_url: apiModel.api_url,
            model_config_dict: apiModel.model_config_dict,
            extra_params: apiModel.extra_params,
            auth_source: apiModel.auth_source,
            installed_mcp: connectorGatewayMcpConfig || { mcpServers: {} },
            toolkit_config: {
              governance: { mode: governanceMode },
              memory: { enabled: memoryEnabled },
              thinking: { enabled: showThinking },
              cleanup: { clear_backups: clearBackupsAfterTurn },
            },
            language: systemLanguage,
            allow_local_system: true,
            attaches: (
              messageAttaches ||
              targetChatStore.getState().tasks[newTaskId]?.attaches ||
              []
            ).map((f) => f.filePath),
            summary_prompt: ``,
            new_agents: [...addWorkers],
            browser_port: browser_port,
            cdp_browsers: cdp_browsers,
            keep_browser_warm: keepBrowserWarm,
            env_path: envPath,
            search_config: searchConfig,
            server_url: getDirectServerApiBaseUrl(),
            session_mode: sessionModeForRequest,
            remote_sub_agent_config: remoteSubAgentConfig,
            project_context: buildProjectContinuationContext(
              project_id,
              newTaskId
            ),
            // Live editor context (what file the user is looking at), pushed
            // from the host bridge so the agent syncs without shelling out.
            active_editor:
              useActiveEditorStore.getState().activeEditor ?? undefined,
          }
        : undefined;

      // For a resume we must not enqueue the follow-up until the brain has
      // actually created/attached the consumer (so the improve POST finds a
      // live task lock). `onopen` fires once response headers arrive, which the
      // brain has already sent after building the lock; resolve there.
      let resolveResumeOpen: (() => void) | null = null;
      const resumeOpenPromise = isResume
        ? new Promise<void>((resolve) => {
            resolveResumeOpen = resolve;
          })
        : null;

      const ssePromise = sseTransport({
        url: api,
        method: !type ? 'POST' : 'GET',
        openWhenHidden: true,
        signal: abortController.signal,
        body: requestBody,
        extraHeaders:
          type == 'replay' && token
            ? { Authorization: `Bearer ${token}` }
            : undefined,
        async onmessage(event: any) {
          // Any traffic (data or heartbeat) proves the stream is alive; the
          // watchdog reaps only streams that go fully silent.
          const _sseEntry = activeSSEControllers[newTaskId];
          if (_sseEntry) _sseEntry.lastEventAt = Date.now();

          let agentMessages: AgentMessage;

          try {
            agentMessages = JSON.parse(event.data);
          } catch (error) {
            console.error('Failed to parse SSE message:', error);
            console.error('Raw event.data:', event.data);

            // Create error task to notify user
            const currentStore = getCurrentChatStore();
            const newTaskId = currentStore.create();
            currentStore.setActiveTaskId(newTaskId);
            currentStore.setHasWaitComfirm(newTaskId, true);
            currentStore.addMessages(newTaskId, {
              id: generateUniqueId(),
              role: 'agent',
              content: `**System Error**: Failed to parse server message. The connection may be unstable.\n\nPlease try again or contact support if this persists.`,
            });
            return;
          }

          if (type) {
            const stepTimeMs = getPersistedStepTimeMs(agentMessages);
            if (stepTimeMs !== null) {
              playbackFirstStepTimeMs ??= stepTimeMs;
              playbackLastStepTimeMs = stepTimeMs;
            }
          }

          if (
            agentMessages &&
            typeof agentMessages === 'object' &&
            'error' in agentMessages &&
            !('step' in agentMessages)
          ) {
            const currentStore = getCurrentChatStore();
            const currentTaskId = getCurrentTaskId();
            const errorText =
              typeof (agentMessages as any).error === 'string'
                ? (agentMessages as any).error
                : 'Replay data is unavailable for this task.';

            currentStore.addMessages(currentTaskId, {
              id: generateUniqueId(),
              role: 'agent',
              content: errorText,
            });
            currentStore.setIsPending(currentTaskId, false);
            currentStore.setStatus(currentTaskId, ChatTaskStatus.FINISHED);
            return;
          }

          // Check if this task has been stopped before processing any message
          // But allow messages that switch to new tasks (like confirmed events)
          const lockedTaskId = getCurrentTaskId();
          const currentTask = getCurrentChatStore().tasks[lockedTaskId];

          // Only ignore messages if task is finished and not a valid post-completion event
          // Valid events after task completion:
          // - Task switching: confirmed, new_task_state, end
          // - Multi-turn simple answer: wait_confirm
          const isTaskSwitchingEvent =
            agentMessages.step === AgentStep.CONFIRMED ||
            agentMessages.step === AgentStep.NEW_TASK_STATE ||
            agentMessages.step === AgentStep.END;

          const isMultiTurnSimpleAnswer =
            agentMessages.step === AgentStep.WAIT_CONFIRM;

          if (!currentTask) {
            console.log(
              `Task ${lockedTaskId} not found, ignoring SSE message for step: ${agentMessages.step}`
            );
            return;
          }

          if (
            currentTask.status === ChatTaskStatus.FINISHED &&
            !isTaskSwitchingEvent &&
            !isMultiTurnSimpleAnswer
          ) {
            // Ignore messages for finished tasks except:
            // 1. Task switching events (create new chatStore)
            // 2. Simple answer events (direct response without new chatStore)
            console.log(
              `Ignoring SSE message for finished task ${lockedTaskId}, step: ${agentMessages.step}`
            );
            return;
          }

          console.log('agentMessages', agentMessages);
          const agentNameMap = {
            developer_agent: 'Developer Agent',
            browser_agent: 'Browser Agent',
            document_agent: 'Document Agent',
            multi_modal_agent: 'Multi Modal Agent',
            social_media_agent: 'Social Media Agent',
            single_agent: 'Undisclosed Agent',
          };

          /**
           * Persistent workforce instance, new chat
           * If confirmed -> subtasks -> confirmed (use a new chatStore)
           * handle cases for @event new_task_state and @function startTask
           */
          let currentTaskId = getCurrentTaskId();
          const previousChatStore = getCurrentChatStore();
          if (agentMessages.step === AgentStep.CONFIRMED) {
            const { question } = agentMessages.data;
            // The Brain now echoes the turn's attaches (upload:// refs) on the
            // confirmed event, so a replayed/reloaded conversation can rebuild
            // its image/file attachments (which don't otherwise round-trip).
            const confirmedAttachRefs: string[] = Array.isArray(
              (agentMessages.data as { attaches?: unknown })?.attaches
            )
              ? ((agentMessages.data as { attaches?: string[] })
                  .attaches as string[])
              : [];
            // Rebuild attach objects from the confirmed event's refs
            // (upload:// strings) so a replay/reload restores the turn's
            // image/file attachments. Used both when creating the follow-up
            // chat store (below) and when backfilling the FIRST replayed user
            // message (which replay() seeds text-only).
            const rebuiltFromConfirmed = confirmedAttachRefs.map(
              (ref) =>
                ({
                  filePath: ref,
                  fileName: deriveAttachFileName(ref),
                  fileId: ref,
                  source: 'upload',
                }) as unknown as File
            );
            // Code-selection pills ride along on the confirmed event during
            // replay/reload, where the optimistic user turn no longer exists.
            const confirmedSelections = Array.isArray(
              (agentMessages.data as { selections?: unknown })?.selections
            )
              ? ((agentMessages.data as {
                  selections?: Array<{
                    path: string;
                    startLine: number;
                    endLine: number;
                  }>;
                }).selections as Array<{
                  path: string;
                  startLine: number;
                  endLine: number;
                }>)
              : undefined;
            const shouldCreateNewChat =
              project_id && (question || messageContent);

            //All except first confirmed event to reuse the existing chatStore
            if (shouldCreateNewChat && !skipFirstConfirm) {
              /**
               * For Tasks where appended to existing project by
               * reusing same projectId. Need to create new chatStore
               * as it has been skipped earlier in startTask.
               */
              const nextTaskId = previousChatStore.nextTaskId || undefined;
              const sourceMessages =
                previousChatStore.tasks[currentTaskId]?.messages || [];
              const lastMessage = sourceMessages.at(-1);

              // Every `confirmed` that reaches this block is a NON-first
              // confirm (the block is guarded by `!skipFirstConfirm`), i.e. a
              // follow-up / subsequent turn. For those the SSE `question` is
              // the Brain's echo of THIS turn's prompt and is authoritative;
              // the closure `messageContent` is the ORIGINAL startTask prompt
              // and is stale for every turn after the first (which goes to the
              // else branch, not here).
              //
              // This used to be gated on `previousChatStore.nextTaskId`, but a
              // mid-run steer that the Brain DEFERS loses that pointer by the
              // time its deferred `confirmed` arrives (it reads null). That
              // false negative flipped the resolver to the stale ORIGINAL
              // prompt — rendering the wrong user bubble for the steered turn
              // AND leaving its queued pill (keyed by the real prompt text)
              // unmatched, so the pill stuck forever. Treat every confirm in
              // this block as a follow-up so `question` wins.
              const isFollowUpConfirm = true;

              // Attaches for the new turn's user message. Prefer what the user
              // actually attached THIS turn (lastMessage). On a follow-up with
              // no new attachment, this must be empty -- NOT a fallback to
              // `messageAttaches`, which is the closure-captured attaches from
              // the ORIGINAL startTask (the long-lived SSE consumer never
              // re-runs). Falling back there re-attaches the first turn's image
              // to every subsequent turn, so the image "bleeds" back into the
              // chatbox and the agent keeps re-describing it. Only the very
              // first confirm (not a follow-up) should seed from messageAttaches.
              // On a LIVE turn lastMessage already carries richer attach
              // objects, so it wins; rebuiltFromConfirmed is the
              // replay/reload source (lastMessage was reconstructed empty).
              const attachesForNewMessage =
                lastMessage?.role === 'user' && lastMessage?.attaches?.length
                  ? lastMessage.attaches
                  : rebuiltFromConfirmed.length
                    ? rebuiltFromConfirmed
                    : isFollowUpConfirm
                      ? []
                      : [
                          ...(previousChatStore.tasks[currentTaskId]
                            ?.attaches || []),
                          ...(messageAttaches || []),
                        ];

              // Three candidate sources for the user prompt body.
              //   1. lastMessage.content -- the prompt ChatBox.handleSend
              //      just added to the previous chatStore. This is what
              //      the user actually typed *this turn* and is therefore
              //      authoritative for both startTask and improve flows.
              //   2. question -- the SSE CONFIRMED event's question field.
              //      This is the current improve/follow-up prompt.
              //   3. messageContent -- the closure-captured arg passed to
              //      the original startTask call. It is accurate for the
              //      first run but stale for improve turns because the SSE
              //      consumer remains alive across the whole Project.
              //
              // So the fallback order depends on the lifecycle:
              // - first startTask confirmed: messageContent before question
              // - follow-up confirmed: question before stale messageContent
              const userMessageContent = resolveConfirmedUserMessageContent({
                lastMessageContent:
                  lastMessage?.role === 'user' ? lastMessage.content : undefined,
                messageContent,
                question,
                isFollowUpConfirm,
              });

              // The stable id of THIS turn. Prefer `nextUserId`, minted by
              // ChatBox.handleSend and recorded on the source task, so the
              // identity survives even when the optimistic bubble is no longer
              // the last message. Fall back to the trailing user message's id
              // and leave it `undefined` only when there is no source user turn
              // to carry over (pure replay) — that is the sole case the guard
              // below consults the task's text.
              const sourceTurnId =
                previousChatStore.tasks[currentTaskId]?.nextUserId ||
                (lastMessage?.role === 'user' && lastMessage?.id
                  ? lastMessage.id
                  : undefined);

              // Option D, guard 1: an in-memory, ID-keyed re-emit guard. A
              // re-emitted `confirmed` (a re-attached stream replaying the
              // confirm, or a double delivery) for a turn whose id we have
              // ALREADY placed must not spin up another task. This replaces the
              // old text-keyed guard, which could hide a legitimate repeat of
              // the same text (a re-sent "retry"/"continue" gets a fresh id, so
              // it is correctly treated as a NEW turn and still placed).
              if (
                isReemittedUserTurn({
                  resolvedTurnId: sourceTurnId,
                  resolvedContent: userMessageContent,
                  currentMessages: sourceMessages,
                  registry: placedUserTurns,
                })
              ) {
                skipFirstConfirm = false;
                return;
              }

              const carriedUserId = sourceTurnId || generateUniqueId();
              // The SOURCE copy of this turn to remove, if any. Searching by
              // the stable id (rather than only checking `.at(-1)`) is the core
              // fix: a notice / acknowledgement / the previous turn's `end`
              // landing after the optimistic add used to leave the user bubble
              // here AND in the new task — the duplicated turn.
              const sourceTurnIdToRemove = resolveSourceUserTurnId(
                sourceMessages,
                carriedUserId,
                userMessageContent
              );

              const previousVanillaStore = lockedChatStore;
              const newChatResult = projectStore.appendInitChatStore(
                project_id || projectStore.activeProjectId!,
                nextTaskId
              );

              if (newChatResult) {
                const { taskId: newTaskId, chatStore: newChatStore } =
                  newChatResult;

                // Update references for both scenarios
                updateLockedReferences(newChatStore, newTaskId);
                newChatStore.getState().setIsPending(newTaskId, false);

                // If nextExecutionId exists, pass it to new task
                if (previousChatStore.tasks[currentTaskId]?.nextExecutionId) {
                  newChatStore
                    .getState()
                    .setExecutionId(
                      newTaskId,
                      previousChatStore.tasks[currentTaskId]?.nextExecutionId
                    );
                }

                if (type === 'replay') {
                  newChatStore
                    .getState()
                    .setDelayTime(newTaskId, delayTime as number);
                  newChatStore.getState().setType(newTaskId, 'replay');
                }

                // Fresh turn: clear any stale live reasoning from a prior
                // stalled/stopped turn so this thinking block starts clean.
                newChatStore.getState().clearLiveReasoning(newTaskId);
                newChatStore.getState().clearAcknowledgement(newTaskId);

                // Option D, guard 2: place the turn into its final task. When
                // both tasks live in the SAME chat store (the common case —
                // appendInitChatStore reuses the project's primary store), fold
                // the source-copy removal and the destination append into one
                // `set()`, so a late notice/ack/end (or a re-emitted confirm)
                // never observes the turn stranded in both tasks. When a fresh
                // chat store was minted the two tasks are in different stores,
                // so fall back to an explicit remove followed by the add.
                const placementMessage: Message = {
                  id: carriedUserId,
                  role: 'user',
                  content: userMessageContent,
                  attaches: attachesForNewMessage,
                  selections:
                    confirmedSelections?.length
                      ? confirmedSelections
                      : lastMessage?.selections,
                };
                if (newChatStore === previousVanillaStore) {
                  newChatStore.getState().addMessages(newTaskId, placementMessage, {
                    removeSource: sourceTurnIdToRemove
                      ? {
                          taskId: currentTaskId,
                          messageId: sourceTurnIdToRemove,
                        }
                      : undefined,
                  });
                } else {
                  if (sourceTurnIdToRemove) {
                    previousChatStore.removeMessage(
                      currentTaskId,
                      sourceTurnIdToRemove
                    );
                  }
                  newChatStore.getState().addMessages(newTaskId, placementMessage);
                }
                // Record the placement so a later re-emit of this turn is
                // recognised by the id guard above.
                placedUserTurns.markPlaced(carriedUserId);
                // This queued follow-up's turn has started and it's now in the
                // stream — drop its pending QueuedBox pill (display-only entries
                // have no executionId), matched by content.
                // The pill's stored content is the follow-up's prompt text, so
                // this match only works because `userMessageContent` now
                // resolves to the SSE `question` (the real prompt) rather than
                // the stale original — see the isFollowUpConfirm note above.
                try {
                  const ps = useProjectStore.getState();
                  const queued = ps.projects[project_id]?.queuedMessages || [];
                  const pending = queued.find(
                    (m) => !m.executionId && m.content === userMessageContent
                  );
                  if (pending) {
                    ps.removeQueuedMessage(project_id, pending.task_id);
                  }
                } catch (err) {
                  console.warn('[queue] failed to clear pending pill:', err);
                }
                console.log('[NEW CHATSTORE] Created for ', project_id);

                //Create a new history point
                if (!type) {
                  const authStore = getAuthStore();

                  const obj = {
                    space_id: spaceId,
                    project_id: project_id,
                    task_id: newTaskId,
                    run_id: newTaskId,
                    user_id: authStore.user_id,
                    mode: sessionModeForRequest,
                    // Mirror the user-message-content priority above: prefer
                    // what we just wrote into the new task (the prompt the
                    // user actually typed), and only fall back to SSE
                    // `question` / closure `messageContent` if the new task
                    // somehow has no user message yet.
                    question:
                      (newChatStore.getState().tasks[newTaskId]?.messages[0]
                        ?.content as string) ||
                      userMessageContent ||
                      '',
                    language: systemLanguage,
                    model_platform: apiModel.model_platform,
                    model_type: apiModel.model_type,
                    api_url:
                      effectiveModelType === 'cloud'
                        ? 'cloud'
                        : apiModel.api_url,
                    max_retries: 3,
                    file_save_path: 'string',
                    installed_mcp: 'string',
                    status: 1,
                    tokens: 0,
                  };
                  await proxyFetchPost(`/api/v1/chat/history`, obj).then(
                    (res) => {
                      historyId = res.id;

                      /**Save history id for replay reuse purposes.
                       * TODO(history): Remove historyId handling to support per projectId
                       * instead in history api
                       */
                      if (project_id && historyId)
                        projectStore.setHistoryId(project_id, historyId);
                    }
                  );

                  const currentTaskId = getCurrentTaskId();
                  // Update trigger execution status to Completed for connection closed by server
                  updateTriggerExecutionStatus(
                    getCurrentChatStore(),
                    project_id,
                    currentTaskId,
                    ExecutionStatus.Running,
                    getCurrentChatStore().tasks[currentTaskId]?.tokens || 0
                  );
                }
              }
            } else {
              //NOTE: Triggered only with first "confirmed" in the project
              //Handle Original cases - with old chatStore
              previousChatStore.setStatus(
                currentTaskId,
                ChatTaskStatus.PENDING
              );
              previousChatStore.setHasWaitComfirm(currentTaskId, false);

              // The first user message was seeded text-only (by replay() on
              // reload, or startTask on a live first turn). If the confirmed
              // event carries attaches and that message has none yet, backfill
              // them so a reloaded conversation restores its image/file
              // attachments (they don't otherwise round-trip through playback).
              if (rebuiltFromConfirmed.length) {
                const firstUserMsg = previousChatStore.tasks[
                  currentTaskId
                ]?.messages.find(
                  (m) => m.role === 'user' && !m.attaches?.length
                );
                if (firstUserMsg) {
                  previousChatStore.updateMessage(
                    currentTaskId,
                    firstUserMsg.id,
                    { ...firstUserMsg, attaches: rebuiltFromConfirmed }
                  );
                }
              }
              if (confirmedSelections?.length) {
                const firstUserMsg = previousChatStore.tasks[
                  currentTaskId
                ]?.messages.find(
                  (m) => m.role === 'user' && !m.selections?.length
                );
                if (firstUserMsg) {
                  previousChatStore.updateMessage(
                    currentTaskId,
                    firstUserMsg.id,
                    { ...firstUserMsg, selections: confirmedSelections }
                  );
                }
              }
            }

            //Enable it for the rest of current SSE session
            skipFirstConfirm = false;

            // Record confirmed time for TTFT tracking
            const ttftTaskId = getCurrentTaskId();
            ttftTracking[ttftTaskId] = {
              confirmedAt: performance.now(),
              firstTokenLogged: false,
            };
            console.log(
              `[TTFT] Task ${ttftTaskId} confirmed at ${new Date().toISOString()}, starting TTFT measurement`
            );
            return;
          }

          const {
            setNuwFileNum,
            setCotList,
            getTokens,
            setUpdateCount,
            addTokens,
            setStatus,
            addWebViewUrl,
            setIsPending,
            addMessages,
            updateMessage,
            setHasWaitComfirm,
            setSummaryTask,
            setTaskAssigning,
            setTaskInfo,
            setTaskRunning,
            setTaskSessionMode,
            addTerminal,
            addFileList,
            setActiveAsk,
            setActiveAskList,
            setActiveApproval,
            appendLiveReasoning,
            clearLiveReasoning,
            setAcknowledgement,
            tasks,
            create: _create,
            setTaskTime,
            setElapsed,
            setActiveTaskId: _setActiveTaskId,
            setIsContextExceeded,
            setLastRequestTokens,
            setStreamingDecomposeText,
            clearStreamingDecomposeText,
            setPlanDirty,
            setAutoConfirmDeadline,
          } = getCurrentChatStore();

          currentTaskId = getCurrentTaskId();
          const logSubmitToFirstToken = (taskId: string, label: string) => {
            const messages = getCurrentChatStore().tasks[taskId]?.messages ?? [];
            const lastUser = messages.findLast((m) => m.role === 'user');
            const sentAt = Date.parse(lastUser?.createdAt ?? '');
            if (!lastUser || !Number.isFinite(sentAt)) return;
            if (ttftSubmitLogged[taskId] === lastUser.id) return;
            ttftSubmitLogged[taskId] = lastUser.id;
            console.log(
              `[TTFT] submit -> first ${label}: ${Math.round(Date.now() - sentAt)}ms - task ${taskId}`
            );
          };
          // if (tasks[currentTaskId].status === ChatTaskStatus.FINISHED) return
          if (agentMessages.step === AgentStep.DECOMPOSE_TEXT) {
            const { content } = agentMessages.data;
            const text = content;
            const currentId = getCurrentTaskId();
            logSubmitToFirstToken(currentId, 'plan text');

            // Log TTFT (Time to First Token) on first decompose_text event
            if (
              ttftTracking[currentId] &&
              !ttftTracking[currentId].firstTokenLogged
            ) {
              ttftTracking[currentId].firstTokenLogged = true;
              const ttft =
                performance.now() - ttftTracking[currentId].confirmedAt;
              console.log(
                `[TTFT] Time to First Token: ${ttft.toFixed(2)}ms - first streaming token for task ${currentId}`
              );
            }

            // Get current buffer or task state
            const currentContent =
              streamingDecomposeTextBuffer[currentId] ||
              getCurrentChatStore().tasks[currentId]?.streamingDecomposeText ||
              '';
            const newContent = text || '';
            let updatedContent = newContent;

            if (newContent.startsWith(currentContent)) {
              // Accumulated format: new content contains old content -> Replace
              updatedContent = newContent;
            } else {
              // Delta format: new content is a chunk -> Append
              updatedContent = currentContent + newContent;
            }

            // Store in buffer immediately
            streamingDecomposeTextBuffer[currentId] = updatedContent;

            // Throttle store updates to every 50ms for smoother streaming display
            if (!streamingDecomposeTextTimers[currentId]) {
              streamingDecomposeTextTimers[currentId] = setTimeout(() => {
                const bufferedText = streamingDecomposeTextBuffer[currentId];
                if (bufferedText !== undefined) {
                  setStreamingDecomposeText(currentId, bufferedText);
                }
                delete streamingDecomposeTextTimers[currentId];
              }, 16);
            }
            return;
          }

          if (agentMessages.step === AgentStep.TO_SUB_TASKS) {
            setTaskSessionMode(currentTaskId, SessionMode.WORKFORCE);
            // Clear streaming decompose text when task splitting is done
            clearStreamingDecomposeText(currentTaskId);
            // Clean up TTFT tracking
            delete ttftTracking[currentTaskId];

            // Check if task is already confirmed - don't overwrite user edits
            const existingToSubTasksMessage = tasks[
              currentTaskId
            ].messages.findLast(
              (m: Message) => m.step === AgentStep.TO_SUB_TASKS
            );
            if (existingToSubTasksMessage?.isConfirm) {
              return;
            }

            // Check if this is a multi-turn scenario after task completion
            const isMultiTurnAfterCompletion =
              tasks[currentTaskId].status === ChatTaskStatus.FINISHED;

            // Reset status for multi-turn complex tasks to allow splitting panel to show
            if (isMultiTurnAfterCompletion) {
              setStatus(currentTaskId, ChatTaskStatus.PENDING);
            }

            // Each splitting round starts in a clean editing state
            setPlanDirty(currentTaskId, false);

            const messages = [...tasks[currentTaskId].messages];
            const toSubTaskIndex = messages.findLastIndex(
              (message: Message) => message.step === AgentStep.TO_SUB_TASKS
            );
            // For multi-turn scenarios, always create a new to_sub_tasks message
            // even if one already exists from a previous task
            if (toSubTaskIndex === -1 || isMultiTurnAfterCompletion) {
              // Clear any pending auto-confirm timer from previous rounds
              try {
                if (autoConfirmTimers[currentTaskId]) {
                  clearTimeout(autoConfirmTimers[currentTaskId]);
                  delete autoConfirmTimers[currentTaskId];
                }
                setAutoConfirmDeadline(currentTaskId, null);
              } catch (error) {
                console.warn('Error clearing auto-confirm timer:', error);
              }

              // 30 seconds auto confirm
              try {
                setAutoConfirmDeadline(
                  currentTaskId,
                  Date.now() + AUTO_CONFIRM_TIMEOUT_MS
                );
                const scheduledTaskId = currentTaskId;
                const scheduledProjectId = project_id;
                const scheduledType = type;
                autoConfirmTimers[scheduledTaskId] = setTimeout(async () => {
                  try {
                    const currentStore = getCurrentChatStore();
                    const {
                      tasks,
                      handleConfirmTask,
                      setPlanDirty,
                      setAutoConfirmDeadline,
                    } = currentStore;
                    const latestTask = tasks[scheduledTaskId];
                    if (!latestTask) {
                      delete autoConfirmTimers[scheduledTaskId];
                      return;
                    }
                    const message = latestTask.messages.findLast(
                      (item) => item.step === AgentStep.TO_SUB_TASKS
                    );
                    const isConfirm = message?.isConfirm || false;
                    const isTakeControl = latestTask.isTakeControl;

                    if (
                      scheduledProjectId &&
                      !isConfirm &&
                      !isTakeControl &&
                      !latestTask.planDirty
                    ) {
                      await handleConfirmTask(
                        scheduledProjectId,
                        scheduledTaskId,
                        scheduledType
                      );
                    }
                    setPlanDirty(scheduledTaskId, false);
                    setAutoConfirmDeadline(scheduledTaskId, null);
                    delete autoConfirmTimers[scheduledTaskId];
                  } catch (error) {
                    console.error(
                      'Error in auto-confirm timeout handler:',
                      error
                    );
                    // Clean up the timer reference even if there's an error
                    setAutoConfirmDeadline(scheduledTaskId, null);
                    delete autoConfirmTimers[scheduledTaskId];
                  }
                }, AUTO_CONFIRM_TIMEOUT_MS);
              } catch (error) {
                console.error('Error setting auto-confirm timer:', error);
                setAutoConfirmDeadline(currentTaskId, null);
              }

              const newNoticeMessage: Message = {
                id: generateUniqueId(),
                role: 'agent',
                content: '',
                step: AgentStep.NOTICE_CARD,
              };
              addMessages(currentTaskId, newNoticeMessage);
              const shouldAutoConfirm = !!type && !isMultiTurnAfterCompletion;

              const newMessage: Message = {
                id: generateUniqueId(),
                role: 'agent',
                content: '',
                step: agentMessages.step,
                taskType: type ? 2 : 1,
                showType: 'list',
                // Don't auto-confirm for multi-turn complex tasks - show workforce splitting panel
                isConfirm: shouldAutoConfirm,
                task_id: currentTaskId,
              };
              addMessages(currentTaskId, newMessage);
              const newTaskInfo = {
                id: '',
                content: '',
              };
              type !== 'replay' &&
                agentMessages.data.sub_tasks?.push(newTaskInfo);
            }
            // Sub-tasks arrive from the backend with a camel `state` field
            // (OPEN/RUNNING/DONE/FAILED), not the frontend's `status`. Seed
            // every entry with EMPTY so the badge renders as Pending; later
            // SSE events (ASSIGN_TASK, TASK_STATE, …) drive the real status.
            // Replay finalization happens in the END handler below.
            agentMessages.data.sub_tasks = agentMessages.data.sub_tasks?.map(
              (item) => {
                item.status = TaskStatus.EMPTY;
                return item;
              }
            );

            if (!type && historyId) {
              const projectName =
                agentMessages.data!.summary_task?.split('|')[0] || '';
              const obj = {
                project_name: projectName,
                summary: clampHistorySummary(
                  agentMessages.data!.summary_task?.split('|')[1]
                ),
                tokens: getTokens(currentTaskId),
              };
              syncProjectDisplayName(project_id, projectName);
              proxyFetchPut(`/api/v1/chat/history/${historyId}`, obj);
            }
            setSummaryTask(
              currentTaskId,
              agentMessages.data.summary_task as string
            );
            setTaskInfo(
              currentTaskId,
              agentMessages.data.sub_tasks as TaskInfo[]
            );
            setTaskRunning(
              currentTaskId,
              agentMessages.data.sub_tasks as TaskInfo[]
            );
            return;
          }
          // Create agent
          if (agentMessages.step === AgentStep.CREATE_AGENT) {
            const { agent_name, agent_id } = agentMessages.data;
            if (!agent_name || !agent_id) return;

            // Add agent to taskAssigning
            if (
              ![
                'mcp_agent',
                'new_worker_agent',
                'task_agent',
                'task_summary_agent',
                'coordinator_agent',
                'question_confirm_agent',
              ].includes(agent_name)
            ) {
              // if (agentNameMap[agent_name as keyof typeof agentNameMap]) {
              const hasAgent = tasks[currentTaskId].taskAssigning.find(
                (agent) => agent.agent_id === agent_id
              );

              if (!hasAgent) {
                let activeWebviewIds: any = [];
                if (agent_name == 'browser_agent') {
                  snapshots.forEach((item: any) => {
                    const snapshotUrl = item.image_url || item.image_path || '';
                    if (!snapshotUrl) return;
                    const imgurl = !snapshotUrl.includes('/public')
                      ? snapshotUrl
                      : (import.meta.env.DEV
                          ? import.meta.env.VITE_PROXY_URL
                          : import.meta.env.VITE_BASE_URL) + snapshotUrl;
                    activeWebviewIds.push({
                      id: item.id,
                      img: imgurl,
                      processTaskId: item.camel_task_id,
                      url: item.browser_url,
                    });
                  });
                }
                setTaskAssigning(currentTaskId, [
                  ...tasks[currentTaskId].taskAssigning,
                  {
                    agent_id,
                    name:
                      agentNameMap[agent_name as keyof typeof agentNameMap] ||
                      agent_name,
                    type: agent_name as AgentNameType,
                    tasks: [],
                    log: [],
                    img: [],
                    tools: agentMessages.data.tools,
                    activeWebviewIds: activeWebviewIds,
                  },
                ]);
              }
            }
            return;
          }
          if (agentMessages.step === AgentStep.WAIT_CONFIRM) {
            const { content, question } = agentMessages.data;
            setHasWaitComfirm(currentTaskId, true);
            setIsPending(currentTaskId, false);

            const currentChatStore = getCurrentChatStore();
            //Make sure to add user Message on replay and avoid duplication of first msg
            if (
              question &&
              !(currentChatStore.tasks[currentTaskId].messages.length === 1)
            ) {
              // Replace the optimistic update if it exists. Prefer the stable
              // turn id (recorded as `nextUserId` by ChatBox.handleSend) over
              // an exact-string match: the optimistic bubble and the SSE
              // `question` can differ by whitespace/formatting, and the old
              // `content === question` guard then left BOTH bubbles in place
              // (the duplicated turn). Fall back to the last message only when
              // it is the user turn with matching (normalised) text.
              const waitMessages =
                currentChatStore.tasks[currentTaskId]?.messages || [];
              const stableTurnId =
                currentChatStore.tasks[currentTaskId]?.nextUserId;
              // Option D, guard 1: a re-emitted `wait_confirm` for a turn whose
              // id we have already placed must not re-add the user bubble.
              // Keyed on the stable id, so a genuine new turn (fresh id) still
              // places. `undefined` stableTurnId means replay — fall through to
              // the existing replace-or-append behaviour.
              if (!(stableTurnId && placedUserTurns.isPlaced(stableTurnId))) {
                const existingById = stableTurnId
                  ? waitMessages.find(
                      (m) => m.role === 'user' && m.id === stableTurnId
                    )
                  : undefined;
                const waitLast = waitMessages.at(-1);
                const removeId = existingById
                  ? existingById.id
                  : waitLast?.role === 'user' &&
                      waitLast.id &&
                      normalizeUserTurnContent(waitLast.content) ===
                        normalizeUserTurnContent(question)
                    ? waitLast.id
                    : undefined;
                const placedTurnId = stableTurnId || generateUniqueId();
                const userMessage: Message = {
                  id: placedTurnId,
                  role: 'user',
                  content: question as string,
                  step: AgentStep.WAIT_CONFIRM,
                  isConfirm: false,
                };
                // Remove the optimistic copy and add the confirmed copy in ONE
                // update so a re-emitted wait_confirm can't leave the bubble in
                // two places (Option D, guard 2).
                addMessages(
                  currentTaskId,
                  userMessage,
                  removeId
                    ? {
                        removeSource: {
                          taskId: currentTaskId,
                          messageId: removeId,
                        },
                      }
                    : undefined
                );
                placedUserTurns.markPlaced(placedTurnId);
              }
            }
            addMessages(currentTaskId, {
              id: generateUniqueId(),
              role: 'agent',
              content: content as string,
              step: AgentStep.WAIT_CONFIRM,
              isConfirm: false,
            });

            // Update trigger execution status to Completed for simple question/answer flow
            // This handles cases where the task ends with wait_confirm instead of the end step
            updateTriggerExecutionStatus(
              currentChatStore,
              project_id,
              currentTaskId,
              ExecutionStatus.Completed,
              currentChatStore.tasks[currentTaskId]?.tokens || 0
            );

            return;
          }
          if (agentMessages.step === AgentStep.TODO_STATE) {
            setTaskSessionMode(currentTaskId, SessionMode.SINGLE_AGENT);
            const todos = agentMessages.data.todos || [];
            const agentId =
              agentMessages.data.agent_id || `${currentTaskId}-single-agent`;
            const existingAgents = [...tasks[currentTaskId].taskAssigning];
            const existingIndex = existingAgents.findIndex(
              (agent) =>
                agent.agent_id === agentId || agent.type === 'single_agent'
            );
            const previousTasks = [
              ...(existingIndex === -1
                ? []
                : existingAgents[existingIndex].tasks || []),
              ...(tasks[currentTaskId].taskRunning || []),
              ...(tasks[currentTaskId].taskInfo || []),
            ];
            const previousTaskById = new Map(
              previousTasks.map((task) => [task.id, task])
            );
            const todoTasks: TaskInfo[] = todos.map((todo, index) => {
              const id = todo.id || `todo_${index + 1}`;
              const previous = previousTaskById.get(id);
              return {
                ...previous,
                id,
                content:
                  todo.status === 'in_progress' && todo.active_form
                    ? todo.active_form
                    : todo.content,
                status:
                  todo.status === 'completed'
                    ? TaskStatus.COMPLETED
                    : todo.status === 'in_progress'
                      ? TaskStatus.RUNNING
                      : TaskStatus.EMPTY,
                toolkits: previous?.toolkits,
                terminal: previous?.terminal,
                fileList: previous?.fileList,
                report: previous?.report,
                failure_count: previous?.failure_count,
              };
            });
            const singleAgent: Agent =
              existingIndex === -1
                ? {
                    agent_id: agentId,
                    name: 'Undisclosed Agent',
                    type: 'single_agent',
                    tasks: todoTasks,
                    log: [],
                    img: [],
                    tools: ['TodoToolkit'],
                    activeWebviewIds: [],
                  }
                : {
                    ...existingAgents[existingIndex],
                    agent_id: existingAgents[existingIndex].agent_id || agentId,
                    name: existingAgents[existingIndex].name || 'Undisclosed Agent',
                    type: 'single_agent',
                    tasks: todoTasks,
                  };

            if (existingIndex === -1) {
              existingAgents.push(singleAgent);
            } else {
              existingAgents[existingIndex] = singleAgent;
            }

            setTaskInfo(currentTaskId, todoTasks);
            setTaskRunning(currentTaskId, todoTasks);
            setTaskAssigning(currentTaskId, existingAgents);
            if (tasks[currentTaskId].status !== ChatTaskStatus.FINISHED) {
              // Single-agent tasks have no confirm step, so `taskTime` is never
              // seeded by `handleConfirmTask`. Start the work-log clock here on
              // the first `todo_state`; the `=== 0` guard keeps it idempotent.
              if (tasks[currentTaskId].taskTime === 0) {
                setTaskTime(currentTaskId, Date.now());
              }
              setStatus(currentTaskId, ChatTaskStatus.RUNNING);
            }
            return;
          }
          // Task State
          if (agentMessages.step === AgentStep.TASK_STATE) {
            const { state, task_id, result, failure_count } =
              agentMessages.data;
            if (!state && !task_id) return;

            let taskRunning = [...tasks[currentTaskId].taskRunning];
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            const targetTaskIndex = taskRunning.findIndex(
              (task) => task.id === task_id
            );
            const targetTaskAssigningIndex = taskAssigning.findIndex((agent) =>
              agent.tasks.find(
                (task: TaskInfo) => task.id === task_id && !task.reAssignTo
              )
            );
            if (targetTaskAssigningIndex !== -1) {
              const taskIndex = taskAssigning[
                targetTaskAssigningIndex
              ].tasks.findIndex((task: TaskInfo) => task.id === task_id);
              taskAssigning[targetTaskAssigningIndex].tasks[taskIndex].status =
                state === 'DONE' ? TaskStatus.COMPLETED : TaskStatus.FAILED;
              taskAssigning[targetTaskAssigningIndex].tasks[
                taskIndex
              ].failure_count = failure_count || 0;

              // destroy webview
              tasks[currentTaskId].taskAssigning = tasks[
                currentTaskId
              ].taskAssigning.map((item) => {
                if (
                  item.type === 'browser_agent' &&
                  item.activeWebviewIds?.length &&
                  item.activeWebviewIds?.length > 0
                ) {
                  let removeList: number[] = [];
                  item.activeWebviewIds.map((webview, index) => {
                    if (webview.processTaskId === task_id) {
                      getHostElectronAPI()?.webviewDestroy?.(webview.id);
                      removeList.push(index);
                    }
                  });
                  removeList.forEach((webviewIndex) => {
                    item.activeWebviewIds?.splice(webviewIndex, 1);
                  });
                }
                return item;
              });

              if (result && result !== '') {
                let targetResult = result.replace(
                  taskAssigning[targetTaskAssigningIndex].agent_id,
                  taskAssigning[targetTaskAssigningIndex].name
                );
                taskAssigning[targetTaskAssigningIndex].tasks[
                  taskIndex
                ].report = targetResult;
                if (state === 'FAILED' && failure_count && failure_count >= 3) {
                  addMessages(currentTaskId, {
                    id: generateUniqueId(),
                    role: 'agent',
                    content: targetResult,
                    step: AgentStep.FAILED,
                  });
                }
              }
            }
            if (targetTaskIndex !== -1) {
              console.log('targetTaskIndex', targetTaskIndex, state);
              taskRunning[targetTaskIndex].status =
                state === 'DONE' ? TaskStatus.COMPLETED : TaskStatus.FAILED;
            }
            setTaskRunning(currentTaskId, taskRunning);
            setTaskAssigning(currentTaskId, taskAssigning);
            return;
          }
          /**  New Task State from queue
           * @deprecated
           * Side effect handled on top of the message handler
           */
          if (agentMessages.step === AgentStep.NEW_TASK_STATE) {
            const {
              task_id,
              content,
              state: _state,
              result: _result,
              failure_count: _failure_count,
            } = agentMessages.data;
            //new chatStore logic is handled along side "confirmed" event
            console.log(
              `Received new task: ${task_id} with content: ${content}`
            );
            return;
          }

          // Live streamed reasoning ("thinking") deltas — accumulate into the
          // task's liveReasoning so the UI shows the model thinking in real time.
          if (agentMessages.step === AgentStep.REASONING) {
            const delta =
              (agentMessages.data as { reasoning?: string })?.reasoning ?? '';
            feDebug('sse-reasoning', {
              taskId: currentTaskId,
              len: delta.length,
              sample: delta.slice(0, 40),
            });
            if (delta) {
              appendLiveReasoning(currentTaskId, delta);
              logSubmitToFirstToken(currentTaskId, 'token');
            }
            return;
          }

          // One-time turn-start acknowledgement ("I'm on it") — a presence
          // line generated by a decoupled model call on the backend. Not part
          // of the agent's answer/history; just shown live above the thinking.
          if (agentMessages.step === AgentStep.ACKNOWLEDGE) {
            const text =
              (agentMessages.data as { acknowledgement?: string })
                ?.acknowledgement ?? '';
            if (text) setAcknowledgement(currentTaskId, text);
            return;
          }

          // Request-level token usage updates (non-stream mode)
          if (agentMessages.step === AgentStep.REQUEST_USAGE) {
            if (agentMessages.data.tokens) {
              addTokens(currentTaskId, agentMessages.data.tokens);
              // `tokens` here is THIS request's input+output, i.e. the current
              // context size — the number the window gauge compares against.
              setLastRequestTokens(currentTaskId, agentMessages.data.tokens);
              const stepKey = `${currentTaskId}:${agentMessages.data.agent_id}`;
              requestUsageStepTokens.set(
                stepKey,
                agentMessages.data.step_total_tokens ||
                  (requestUsageStepTokens.get(stepKey) || 0) +
                    agentMessages.data.tokens
              );
            }
            return;
          }

          // Activate agent
          if (
            agentMessages.step === AgentStep.ACTIVATE_AGENT ||
            agentMessages.step === AgentStep.DEACTIVATE_AGENT
          ) {
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            let taskRunning = [...tasks[currentTaskId].taskRunning];
            if (agentMessages.data.tokens) {
              addTokens(currentTaskId, agentMessages.data.tokens);
            }
            // Consume the step's request_usage tokens before any early
            // return below, so entries are cleaned up even for agents that
            // never appear in taskAssigning.
            let stepTokens = 0;
            if (agentMessages.step === AgentStep.DEACTIVATE_AGENT) {
              const stepKey = `${currentTaskId}:${agentMessages.data.agent_id}`;
              stepTokens =
                agentMessages.data.tokens ||
                requestUsageStepTokens.get(stepKey) ||
                0;
              requestUsageStepTokens.delete(stepKey);
            }
            const { state, agent_id, process_task_id } = agentMessages.data;
            if (!state && !agent_id && !process_task_id) return;
            const agentIndex = taskAssigning.findIndex(
              (agent) => agent.agent_id === agent_id
            );

            if (agentIndex === -1) return;

            // // add log
            // const message = filterMessage(agentMessages.data.message || '', agentMessages.data.method_name)
            // if (message) {
            // 	taskAssigning[agentIndex].log.push(agentMessages);
            // }

            const message = filterMessage(agentMessages);
            if (agentMessages.step === AgentStep.ACTIVATE_AGENT) {
              taskAssigning[agentIndex].status = AgentStatusValue.RUNNING;
              if (message) {
                taskAssigning[agentIndex].log.push({
                  ...agentMessages,
                  status: AgentMessageStatus.RUNNING,
                });
              }
              const taskIndex = taskRunning.findIndex(
                (task) => task.id === process_task_id
              );
              if (taskIndex !== -1 && taskRunning![taskIndex].status) {
                taskRunning![taskIndex].agent!.status =
                  AgentStatusValue.RUNNING;
                taskRunning![taskIndex]!.status = TaskStatus.RUNNING;

                const task = taskAssigning[agentIndex].tasks.find(
                  (task: TaskInfo) => task.id === process_task_id
                );
                if (task) {
                  task.status = TaskStatus.RUNNING;
                }
              }
              setTaskRunning(currentTaskId, [...taskRunning]);
              setTaskAssigning(currentTaskId, [...taskAssigning]);
            }
            if (agentMessages.step === AgentStep.DEACTIVATE_AGENT) {
              if (message) {
                const index = taskAssigning[agentIndex].log.findLastIndex(
                  (log) =>
                    log.data.method_name === agentMessages.data.method_name &&
                    log.data.toolkit_name === agentMessages.data.toolkit_name
                );
                if (index != -1) {
                  taskAssigning[agentIndex].log[index].status =
                    AgentMessageStatus.COMPLETED;
                  setTaskAssigning(currentTaskId, [...taskAssigning]);
                }
              }
              const taskIndex = taskRunning.findIndex(
                (task) => task.id === process_task_id
              );
              if (taskIndex !== -1 && taskRunning[taskIndex].agent) {
                taskRunning[taskIndex].agent!.status = 'completed';
              }

              if (!type && historyId) {
                const projectName =
                  tasks[currentTaskId].summaryTask.split('|')[0];
                const obj = {
                  project_name: projectName,
                  summary: clampHistorySummary(
                    tasks[currentTaskId].summaryTask.split('|')[1]
                  ),
                  tokens: getTokens(currentTaskId),
                };
                syncProjectDisplayName(project_id, projectName);
                proxyFetchPut(`/api/v1/chat/history/${historyId}`, obj);
              }

              // Check if this is a quick reply completion (simple question answered directly)
              // This happens when question_confirm_agent deactivates with a non-yes/no answer
              // and tokens are used (indicating actual response generation, not just classification)
              const isQuestionConfirmAgent =
                agentMessages.data.agent_name === 'question_confirm_agent';
              // Per-step tokens (not the task total) so an errored/empty
              // step is not mistaken for a real reply.
              const hasTokens = stepTokens > 0;
              const isNotClassificationAnswer =
                agentMessages.data.message &&
                agentMessages.data.message.trim().toLowerCase() !== 'yes' &&
                agentMessages.data.message.trim().toLowerCase() !== 'no';

              if (
                isQuestionConfirmAgent &&
                hasTokens &&
                isNotClassificationAnswer
              ) {
                // This is a quick reply - update trigger execution status to Completed
                updateTriggerExecutionStatus(
                  getCurrentChatStore(),
                  project_id,
                  currentTaskId,
                  ExecutionStatus.Completed,
                  tasks[currentTaskId]?.tokens || 0
                );
              }

              setTaskRunning(currentTaskId, [...taskRunning]);
              setTaskAssigning(currentTaskId, [...taskAssigning]);
            }
            return;
          }
          // Assign task
          if (agentMessages.step === AgentStep.ASSIGN_TASK) {
            if (
              !agentMessages.data?.assignee_id ||
              !agentMessages.data?.task_id
            )
              return;

            const {
              assignee_id,
              task_id,
              content = '',
              state: taskState,
              failure_count,
            } = agentMessages.data as any;
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            let taskRunning = [...tasks[currentTaskId].taskRunning];
            let taskInfo = [...tasks[currentTaskId].taskInfo];

            // Find the index of the agent corresponding to assignee_id
            const assigneeAgentIndex = taskAssigning!.findIndex(
              (agent: Agent) => agent.agent_id === assignee_id
            );
            // Find task corresponding to task_id
            const task = taskInfo!.find(
              (task: TaskInfo) => task.id === task_id
            );

            const taskRunningIndex = taskRunning!.findIndex(
              (task: TaskInfo) => task.id === task_id
            );

            // Skip tasks with empty content only if the task doesn't exist in taskInfo
            // If task exists in taskInfo, we should still process status updates
            if ((!content || content.trim() === '') && !task) {
              console.warn(
                `Skipping task ${task_id} with empty content and not found in taskInfo`
              );
              return;
            }

            if (assigneeAgentIndex === -1) return;
            const taskAgent = taskAssigning![assigneeAgentIndex];

            // Find the agent to reassign the task to
            const target = taskAssigning
              .map((agent, agentIndex) => {
                if (agent.agent_id === assignee_id) return null;

                const taskIndex = agent.tasks.findIndex(
                  (task: TaskInfo) => task.id === task_id && !task.reAssignTo
                );

                return taskIndex !== -1 ? { agentIndex, taskIndex } : null;
              })
              .find(Boolean);

            if (target) {
              const { agentIndex, taskIndex } = target;
              const agentName = taskAssigning.find(
                (agent: Agent) => agent.agent_id === assignee_id
              )?.name;
              if (agentName !== taskAssigning[agentIndex].name) {
                taskAssigning[agentIndex].tasks[taskIndex].reAssignTo =
                  agentName;
              }
            }

            // Clear logs from the assignee agent that are related to this task
            // This prevents logs from previous attempts appearing in the reassigned task
            // This needs to happen whether it's a reassignment to a different agent or a retry with the same agent
            if (
              taskState !== TaskStatus.WAITING &&
              failure_count &&
              failure_count > 0
            ) {
              taskAssigning[assigneeAgentIndex].log = taskAssigning[
                assigneeAgentIndex
              ].log.filter((log) => log.data.process_task_id !== task_id);
            }

            // Handle task assignment to taskAssigning based on state
            if (taskState === TaskStatus.WAITING) {
              if (
                !taskAssigning[assigneeAgentIndex].tasks.find(
                  (item) => item.id === task_id
                )
              ) {
                taskAssigning[assigneeAgentIndex].tasks.push(
                  task ?? { id: task_id, content, status: TaskStatus.WAITING }
                );
              }
              setTaskAssigning(currentTaskId, [...taskAssigning]);
            }
            // The following logic is for when the task actually starts executing (running)
            else if (taskAssigning && taskAssigning[assigneeAgentIndex]) {
              // Check if task already exists in the agent's task list
              const existingTaskIndex = taskAssigning[
                assigneeAgentIndex
              ].tasks.findIndex((item) => item.id === task_id);

              if (existingTaskIndex !== -1) {
                // Task already exists, update its status
                taskAssigning[assigneeAgentIndex].tasks[
                  existingTaskIndex
                ].status = TaskStatus.RUNNING;
                if (failure_count !== 0) {
                  taskAssigning[assigneeAgentIndex].tasks[
                    existingTaskIndex
                  ].failure_count = failure_count;
                }
              } else {
                // Task doesn't exist, add it
                let taskTemp = null;
                if (task) {
                  taskTemp = JSON.parse(JSON.stringify(task));
                  taskTemp.failure_count = 0;
                  taskTemp.status = TaskStatus.RUNNING;
                  taskTemp.toolkits = [];
                  taskTemp.report = '';
                }
                taskAssigning[assigneeAgentIndex].tasks.push(
                  taskTemp ?? {
                    id: task_id,
                    content,
                    status: TaskStatus.RUNNING,
                  }
                );
              }
            }

            // Only update or add to taskRunning, never duplicate
            if (taskRunningIndex === -1) {
              // Task not in taskRunning, add it
              if (task) {
                task.status =
                  taskState === TaskStatus.WAITING
                    ? TaskStatus.WAITING
                    : TaskStatus.RUNNING;
              }
              taskRunning!.push(
                task ?? {
                  id: task_id,
                  content,
                  status:
                    taskState === TaskStatus.WAITING
                      ? TaskStatus.WAITING
                      : TaskStatus.RUNNING,
                  agent: JSON.parse(JSON.stringify(taskAgent)),
                }
              );
            } else {
              // Task already in taskRunning, update it
              taskRunning![taskRunningIndex] = {
                ...taskRunning![taskRunningIndex],
                status:
                  taskState === TaskStatus.WAITING
                    ? TaskStatus.WAITING
                    : TaskStatus.RUNNING,
                agent: JSON.parse(JSON.stringify(taskAgent)),
              };
            }
            setTaskRunning(currentTaskId, [...taskRunning]);
            setTaskAssigning(currentTaskId, [...taskAssigning]);

            return;
          }
          // Activate Toolkit
          if (agentMessages.step === AgentStep.ACTIVATE_TOOLKIT) {
            // add log
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            const resolvedProcessTaskId = resolveProcessTaskIdForToolkitEvent(
              tasks,
              currentTaskId,
              agentMessages.data.agent_name,
              agentMessages.data.process_task_id
            );
            let assigneeAgentIndex = taskAssigning!.findIndex((agent: Agent) =>
              agent.tasks.find(
                (task: TaskInfo) => task.id === resolvedProcessTaskId
              )
            );

            // Fallback: if task ID not found, try finding by agent type
            if (assigneeAgentIndex === -1 && agentMessages.data.agent_name) {
              assigneeAgentIndex = taskAssigning!.findIndex(
                (agent: Agent) => agent.type === agentMessages.data.agent_name
              );
            }
            if (
              assigneeAgentIndex === -1 &&
              (isSingleAgentEventName(agentMessages.data.agent_name) ||
                runsSingleAgent(tasks[currentTaskId].sessionMode))
            ) {
              assigneeAgentIndex = ensureSingleAgentAssignment(
                taskAssigning,
                currentTaskId,
                agentMessages.data.agent_id
              );
            }

            if (assigneeAgentIndex !== -1) {
              const message = filterMessage(agentMessages);
              if (message) {
                taskAssigning[assigneeAgentIndex].log.push(agentMessages);
                setTaskAssigning(currentTaskId, [...taskAssigning]);
              }
            }

            // A single-agent task flips to RUNNING + starts its timer on the
            // first `todo_state`. But a task that uses tools WITHOUT a todo list
            // never emits one, so it stayed stuck on "Preparing to execute" (the
            // work log self-hides until RUNNING) and later showed "Worked for
            // 0m" — even though tool calls were streaming in the whole time.
            // Seed the running state on the first tool activity so the UI tracks
            // what the agent is actually doing.
            const isSingleAgentToolEvent =
              isSingleAgentEventName(agentMessages.data.agent_name) ||
              runsSingleAgent(tasks[currentTaskId].sessionMode);
            if (
              isSingleAgentToolEvent &&
              tasks[currentTaskId].status !== ChatTaskStatus.FINISHED
            ) {
              if (!runsSingleAgent(tasks[currentTaskId].sessionMode)) {
                setTaskSessionMode(currentTaskId, SessionMode.SINGLE_AGENT);
              }
              if (tasks[currentTaskId].taskTime === 0) {
                setTaskTime(currentTaskId, Date.now());
              }
              if (tasks[currentTaskId].status !== ChatTaskStatus.RUNNING) {
                setStatus(currentTaskId, ChatTaskStatus.RUNNING);
              }
              if (tasks[currentTaskId].isPending) {
                setIsPending(currentTaskId, false);
              }
            }

            if (
              agentMessages.data.toolkit_name === 'Browser Toolkit' &&
              agentMessages.data.method_name === 'browser visit page'
            ) {
              addWebViewUrl(
                currentTaskId,
                normalizeToolkitMessage(agentMessages.data.message)
                  .replace(/url=/g, '')
                  .replace(/'/g, '') as string,
                resolvedProcessTaskId
              );
            }
            if (
              agentMessages.data.toolkit_name === 'Browser Toolkit' &&
              agentMessages.data.method_name === 'visit page'
            ) {
              console.log('match success');
              addWebViewUrl(
                currentTaskId,
                normalizeToolkitMessage(agentMessages.data.message) as string,
                resolvedProcessTaskId
              );
            }
            if (
              agentMessages.data.toolkit_name === 'ElectronToolkit' &&
              agentMessages.data.method_name === 'browse_url'
            ) {
              addWebViewUrl(
                currentTaskId,
                normalizeToolkitMessage(agentMessages.data.message) as string,
                resolvedProcessTaskId
              );
            }
            if (
              agentMessages.data.method_name === 'browser_navigate' &&
              agentMessages.data.message?.startsWith('{"url"')
            ) {
              try {
                const urlData = JSON.parse(
                  normalizeToolkitMessage(agentMessages.data.message)
                );
                if (urlData?.url) {
                  addWebViewUrl(
                    currentTaskId,
                    urlData.url as string,
                    resolvedProcessTaskId
                  );
                }
              } catch (error) {
                console.error('Failed to parse browser_navigate URL:', error);
                console.error('Raw message:', agentMessages.data.message);
              }
            }
            let taskRunning = [...tasks[currentTaskId].taskRunning];

            const taskIndex = taskRunning.findIndex(
              (task) => task.id === resolvedProcessTaskId
            );

            if (taskIndex !== -1) {
              const { toolkit_name, method_name } = agentMessages.data;
              if (toolkit_name && method_name) {
                const message = filterMessage(agentMessages);
                if (message) {
                  const toolkit = {
                    toolkitId: generateUniqueId(),
                    toolkitName: toolkit_name,
                    toolkitMethods: method_name,
                    message: normalizeToolkitMessage(message.data.message),
                    toolkitStatus: AgentStatusValue.RUNNING,
                  };

                  // Update taskAssigning if we found the agent
                  if (assigneeAgentIndex !== -1) {
                    const task = taskAssigning[assigneeAgentIndex].tasks.find(
                      (task: TaskInfo) => task.id === resolvedProcessTaskId
                    );
                    if (task) {
                      task.toolkits ??= [];
                      task.toolkits.push({ ...toolkit });
                      task.status = TaskStatus.RUNNING;
                      setTaskAssigning(currentTaskId, [...taskAssigning]);
                    }
                  }

                  // Always update taskRunning (even if assigneeAgentIndex is -1)
                  taskRunning![taskIndex].status = TaskStatus.RUNNING;
                  taskRunning![taskIndex].toolkits ??= [];
                  taskRunning![taskIndex].toolkits.push({ ...toolkit });
                }
              }
            }
            setTaskRunning(currentTaskId, taskRunning);
            return;
          }
          // Deactivate Toolkit
          if (agentMessages.step === AgentStep.DEACTIVATE_TOOLKIT) {
            // add log
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            const resolvedProcessTaskId = resolveProcessTaskIdForToolkitEvent(
              tasks,
              currentTaskId,
              agentMessages.data.agent_name,
              agentMessages.data.process_task_id
            );

            let assigneeAgentIndex = taskAssigning!.findIndex((agent: Agent) =>
              agent.tasks.find(
                (task: TaskInfo) => task.id === resolvedProcessTaskId
              )
            );
            // Fallback: if task ID not found, try finding by agent type — this
            // mirrors the ACTIVATE_TOOLKIT path exactly. Without it a DEACTIVATE
            // could resolve to no agent (assigneeAgentIndex === -1) and never be
            // appended to the log, even though its ACTIVATE had been — leaving
            // that tool row stuck on "still working" forever with a blank
            // Response, since the trace only flips a row to done when it sees
            // the matching DEACTIVATE.
            if (assigneeAgentIndex === -1 && agentMessages.data.agent_name) {
              assigneeAgentIndex = taskAssigning!.findIndex(
                (agent: Agent) => agent.type === agentMessages.data.agent_name
              );
            }
            if (
              assigneeAgentIndex === -1 &&
              (isSingleAgentEventName(agentMessages.data.agent_name) ||
                runsSingleAgent(tasks[currentTaskId].sessionMode))
            ) {
              assigneeAgentIndex = ensureSingleAgentAssignment(
                taskAssigning,
                currentTaskId,
                agentMessages.data.agent_id
              );
            }
            if (assigneeAgentIndex !== -1) {
              const message = filterMessage(agentMessages);
              if (message) {
                const task = taskAssigning[assigneeAgentIndex].tasks.find(
                  (task: TaskInfo) => task.id === resolvedProcessTaskId
                );
                if (task) {
                  let index = task.toolkits?.findIndex((toolkit: any) => {
                    return (
                      toolkit.toolkitName === agentMessages.data.toolkit_name &&
                      toolkit.toolkitMethods ===
                        agentMessages.data.method_name &&
                      toolkit.toolkitStatus === AgentStatusValue.RUNNING
                    );
                  });

                  if (task.toolkits && index !== -1 && index !== undefined) {
                    task.toolkits[index].message =
                      `${normalizeToolkitMessage(task.toolkits[index].message)}\n${normalizeToolkitMessage(message.data.message)}`.trim();
                    task.toolkits[index].toolkitStatus =
                      AgentStatusValue.COMPLETED;
                  }
                  // task.toolkits?.unshift({
                  // 	toolkitName: agentMessages.data.toolkit_name as string,
                  // 	toolkitMethods: agentMessages.data.method_name as string,
                  // 	message: message.data.message as string,
                  // 	toolkitStatus: "completed",
                  // });
                  // task.toolkits?.unshift({
                  // 	toolkitName: agentMessages.data.toolkit_name as string,
                  // 	toolkitMethods: agentMessages.data.method_name as string,
                  // 	message: message.data.message as string,
                  // 	toolkitStatus: "completed",
                  // });
                }
                taskAssigning[assigneeAgentIndex].log.push(agentMessages);

                setTaskAssigning(currentTaskId, [...taskAssigning]);
              }
            }

            let taskRunning = [...tasks[currentTaskId].taskRunning];
            const { toolkit_name, method_name, message } = agentMessages.data;
            const taskIndex = taskRunning.findIndex(
              (task) => task.id === resolvedProcessTaskId
            );

            if (taskIndex !== -1) {
              if (toolkit_name && method_name && message) {
                const targetMessage = filterMessage(agentMessages);

                if (targetMessage) {
                  const runningToolkitIndex = taskRunning[
                    taskIndex
                  ].toolkits?.findLastIndex(
                    (toolkit) =>
                      toolkit.toolkitName === toolkit_name &&
                      toolkit.toolkitMethods === method_name &&
                      toolkit.toolkitStatus === AgentStatusValue.RUNNING
                  );
                  if (
                    taskRunning[taskIndex].toolkits &&
                    runningToolkitIndex !== undefined &&
                    runningToolkitIndex !== -1
                  ) {
                    taskRunning[taskIndex].toolkits[
                      runningToolkitIndex
                    ].message =
                      `${normalizeToolkitMessage(taskRunning[taskIndex].toolkits[runningToolkitIndex].message)}\n${normalizeToolkitMessage(targetMessage.data.message)}`.trim();
                    taskRunning[taskIndex].toolkits[
                      runningToolkitIndex
                    ].toolkitStatus = AgentStatusValue.COMPLETED;
                  } else {
                    taskRunning![taskIndex].toolkits ??= [];
                    taskRunning![taskIndex].toolkits?.push({
                      toolkitName: toolkit_name,
                      toolkitMethods: method_name,
                      message: normalizeToolkitMessage(
                        targetMessage.data.message
                      ),
                      toolkitStatus: AgentStatusValue.COMPLETED,
                    });
                  }
                }
              }
            }
            setTaskAssigning(currentTaskId, [...taskAssigning]);
            setTaskRunning(currentTaskId, taskRunning);
            return;
          }
          // Terminal
          if (agentMessages.step === AgentStep.TERMINAL) {
            const resolvedProcessTaskId = resolveProcessTaskIdForToolkitEvent(
              tasks,
              currentTaskId,
              agentMessages.data.agent_name,
              agentMessages.data.process_task_id
            );
            addTerminal(
              currentTaskId,
              resolvedProcessTaskId,
              agentMessages.data.output as string
            );
            return;
          }
          // Write File
          if (agentMessages.step === AgentStep.WRITE_FILE) {
            console.log('write_to_file', agentMessages.data);
            setNuwFileNum(currentTaskId, tasks[currentTaskId].nuwFileNum + 1);
            const { activeWorkspaceTab, markTabAsUnviewed } =
              usePageTabStore.getState();
            if (activeWorkspaceTab !== 'inbox' && project_id) {
              markTabAsUnviewed('inbox', project_id);
            }
            const { file_path } = agentMessages.data;
            const fileName =
              file_path?.replace(/\\/g, '/').split('/').pop() || '';
            const fileType = fileName.split('.').pop() || '';
            const fileInfo: FileInfo = {
              name: fileName,
              type: fileType,
              path: file_path || '',
              icon: FileText,
            };
            const resolvedProcessTaskId = resolveProcessTaskIdForToolkitEvent(
              tasks,
              currentTaskId,
              agentMessages.data.agent_name,
              agentMessages.data.process_task_id
            );
            addFileList(currentTaskId, resolvedProcessTaskId, fileInfo);
            return;
          }

          if (agentMessages.step === AgentStep.BUDGET_NOT_ENOUGH) {
            console.log('error', agentMessages.data);
            showCreditsToast();
            setStatus(currentTaskId, ChatTaskStatus.PAUSE);
            uploadLog(currentTaskId, type);
            return;
          }

          if (agentMessages.step === AgentStep.CONTEXT_TOO_LONG) {
            console.error('Context too long:', agentMessages.data);
            const currentLength = agentMessages.data.current_length || 0;
            const maxLength = agentMessages.data.max_length || 100000;

            // Show toast notification
            toast.dismiss();
            toast.error(
              `⚠️ Context Limit Exceeded\n\nThe conversation history is too long (${currentLength.toLocaleString()} / ${maxLength.toLocaleString()} characters).\n\nPlease create a new project to continue your work.`,
              {
                duration: Infinity,
                closeButton: true,
              }
            );

            // Set flag to block input and set status to pause
            setIsContextExceeded(currentTaskId, true);
            setStatus(currentTaskId, ChatTaskStatus.PAUSE);
            uploadLog(currentTaskId, type);
            return;
          }

          if (agentMessages.step === AgentStep.ERROR) {
            try {
              console.error('Model error:', agentMessages.data);

              // Validate that agentMessages.data exists before processing
              if (
                agentMessages.data === undefined ||
                agentMessages.data === null
              ) {
                throw new Error('Invalid error message format: missing data');
              }

              // Safely extract error message with fallback chain
              const errorMessage =
                agentMessages.data?.message ||
                (typeof agentMessages.data === 'string'
                  ? agentMessages.data
                  : null) ||
                'An error occurred while processing your request';
              const isProjectBusyError =
                errorMessage === 'Single Agent is already processing a task.';

              // Mark all incomplete tasks as failed
              let taskRunning = [...tasks[currentTaskId].taskRunning];
              let taskAssigning = [...tasks[currentTaskId].taskAssigning];

              // Update taskRunning - mark non-completed tasks as failed
              taskRunning = taskRunning.map((task) => {
                if (
                  task.status !== TaskStatus.COMPLETED &&
                  task.status !== TaskStatus.FAILED
                ) {
                  task.status = TaskStatus.FAILED;
                }
                return task;
              });

              // Update taskAssigning - mark non-completed tasks as failed
              taskAssigning = taskAssigning.map((agent) => {
                agent.tasks = agent.tasks.map((task) => {
                  if (
                    task.status !== TaskStatus.COMPLETED &&
                    task.status !== TaskStatus.FAILED
                  ) {
                    task.status = TaskStatus.FAILED;
                  }
                  return task;
                });
                return agent;
              });

              // Apply the updates
              setTaskRunning(currentTaskId, taskRunning);
              setTaskAssigning(currentTaskId, taskAssigning);

              // Complete the current task with error status
              setActiveAsk(currentTaskId, '');
              setActiveAskList(currentTaskId, []);
              setStatus(currentTaskId, ChatTaskStatus.FINISHED);
              setIsPending(currentTaskId, false);

              // Add error message to the current task
              addMessages(currentTaskId, {
                id: generateUniqueId(),
                role: 'agent',
                content: `❌ **Error**: ${errorMessage}`,
              });
              // Record the tokens consumed before the failure so the run's
              // spend is not lost from the history row (a failed run
              // otherwise stays at zero tokens forever).
              if (!type && historyId && !isProjectBusyError) {
                const tokensSoFar = getTokens(currentTaskId);
                if (tokensSoFar > 0) {
                  proxyFetchPut(`/api/v1/chat/history/${historyId}`, {
                    tokens: tokensSoFar,
                  }).catch((err) => {
                    console.warn('History token update failed on error:', err);
                  });
                }
              }
              uploadLog(currentTaskId, type);
              // Analytics: task failed — split breakage vs disinterest.
              if (!type || type === 'normal') {
                recordTaskFailed({
                  error_type: classifyError(errorMessage),
                  is_project_busy: isProjectBusyError,
                  session_mode: tasks[currentTaskId]?.sessionMode,
                });
              }
              // Update trigger execution status to Failed on error
              updateTriggerExecutionStatus(
                getCurrentChatStore(),
                project_id,
                currentTaskId,
                ExecutionStatus.Failed,
                tasks[currentTaskId]?.tokens || 0,
                errorMessage
              );

              // A busy Project means another run in the same long conversation
              // is still active. Do not stop that active Project while marking
              // only this rejected run as failed.
              if (!isProjectBusyError) {
                try {
                  await fetchDelete(`/chat/${project_id}`);
                } catch (error) {
                  console.log('Task may not exist on backend:', error);
                }
              }
            } catch (error) {
              console.error('Failed to handle model error:', error);
              console.error('Original agentMessages:', agentMessages);

              // Fallback: try to create error task with minimal operations
              try {
                const {
                  create,
                  setActiveTaskId,
                  setHasWaitComfirm,
                  addMessages,
                } = get();
                const fallbackTaskId = create();
                setActiveTaskId(fallbackTaskId);
                setHasWaitComfirm(fallbackTaskId, true);
                addMessages(fallbackTaskId, {
                  id: generateUniqueId(),
                  role: 'agent',
                  content: `**Critical Error**: An unexpected error occurred while handling a model error. Please refresh the application or contact support.`,
                });
              } catch (fallbackError) {
                console.error(
                  'Failed to create fallback error task:',
                  fallbackError
                );
                // Last resort: just log the error without creating UI elements
                console.error(
                  'Original error that could not be displayed:',
                  agentMessages
                );
              }
            }
            return;
          }

          // Handle add_task events for project store
          if (agentMessages.step === AgentStep.ADD_TASK) {
            try {
              const taskData = agentMessages.data;
              if (taskData && taskData.project_id && taskData.content) {
                console.log(
                  `Task added to project queue: ${taskData.project_id}`
                );
              }
            } catch (error) {
              const taskIdToRemove = agentMessages.data.task_id as string;
              const projectStore = useProjectStore.getState();
              //Remove the task from the queue on error
              if (project_id) {
                const project = projectStore.getProjectById(project_id);
                if (project && project.queuedMessages) {
                  const messageToRemove = project.queuedMessages.find(
                    (msg) =>
                      msg.task_id === taskIdToRemove ||
                      msg.content.includes(taskIdToRemove)
                  );
                  if (messageToRemove) {
                    projectStore.removeQueuedMessage(
                      project_id,
                      messageToRemove.task_id
                    );
                    console.log(
                      `Task removed from project queue: ${taskIdToRemove}`
                    );
                  }
                }
              }
              console.error('Error adding task to project store:', error);
            }
            return;
          }

          // Handle remove_task events for project store
          if (agentMessages.step === AgentStep.REMOVE_TASK) {
            try {
              const taskIdToRemove = agentMessages.data.task_id as string;
              if (taskIdToRemove) {
                const projectStore = useProjectStore.getState();
                // Try to remove from current project otherwise
                const project_id =
                  agentMessages.data.project_id ?? projectStore.activeProjectId;
                if (project_id) {
                  // Find and remove the message with matching task ID
                  const project = projectStore.getProjectById(project_id);
                  if (project && project.queuedMessages) {
                    const messageToRemove = project.queuedMessages.find(
                      (msg) =>
                        msg.task_id === taskIdToRemove ||
                        msg.content.includes(taskIdToRemove)
                    );
                    if (messageToRemove) {
                      projectStore.removeQueuedMessage(
                        project_id,
                        messageToRemove.task_id
                      );
                      console.log(
                        `Task removed from project queue: ${taskIdToRemove}`
                      );
                    }
                  }
                }
              }
            } catch (error) {
              console.error('Error removing task from project store:', error);
            }
            return;
          }

          if (agentMessages.step === AgentStep.END) {
            const endData: unknown = agentMessages.data;
            // The turn is done — drop any "added to this task" (chipped-in)
            // follow-up acknowledgements now that they've been handled.
            if (project_id) {
              try {
                useProjectStore.getState().clearConsumedQueuedMessages(project_id);
              } catch {
                /* best-effort */
              }
            }
            const endMessageText = extractEndPayloadText(endData);
            const endTokens =
              typeof endData === 'object' &&
              endData !== null &&
              typeof (endData as { tokens?: unknown }).tokens === 'number'
                ? (endData as { tokens: number }).tokens
                : 0;
            if (endTokens > 0 && getTokens(currentTaskId) === 0) {
              addTokens(currentTaskId, endTokens);
            }
            clearRequestUsageStepTokens(currentTaskId);
            if (!currentTaskId || !tasks[currentTaskId]) return;
            // The Stop button hits backend's Action.skip_task, which also
            // yields an `end` SSE event with this fixed sentinel. Do not count
            // that as a successful completion for analytics metrics.
            const wasStoppedByUser = endMessageText.startsWith(
              '<summary>Task stopped</summary>'
            );

            const endMessage = resolveEndMessageText(
              endMessageText,
              tasks[currentTaskId].messages,
              tasks[currentTaskId]
            );
            const endReasoning =
              typeof endData === 'object' &&
              endData !== null &&
              typeof (endData as { reasoning?: unknown }).reasoning === 'string'
                ? (endData as { reasoning: string }).reasoning
                : undefined;
            // If reasoning was streamed live this turn, the end event carries no
            // reasoning (to avoid duplication) — fold the accumulated live
            // reasoning onto the final message so its thinking block persists,
            // then clear the live buffer.
            const liveReasoning = tasks[currentTaskId]?.liveReasoning;
            const finalReasoning = endReasoning || liveReasoning || undefined;
            if (liveReasoning) clearLiveReasoning(currentTaskId);
            // A REPLAY end event carries the Execution Summary snapshot that was
            // persisted with the turn (see the playback endpoint); a LIVE end
            // event doesn't, so derive it from the run's tool log instead. Either
            // way the END message ends up carrying `activities`, which is what
            // the summary renders from after a reload.
            const endActivities =
              typeof endData === 'object' &&
              endData !== null &&
              Array.isArray((endData as { activities?: unknown }).activities)
                ? (endData as { activities: ActivityItem[] }).activities
                : undefined;
            // Verification receipt. Derived BEFORE the activity rows are
            // persisted, because `toPersistedActivity` drops the raw tool
            // output the parser needs. A replay payload may carry the snapshot
            // already; otherwise read it off the live shell activity now.
            const endTestRuns = Array.isArray(
              (endData as { testRuns?: unknown } | null)?.testRuns
            )
              ? ((endData as { testRuns: TestRunSnapshot[] }).testRuns ?? [])
              : undefined;
            const liveActivitiesForEnd = endActivities
              ? []
              : collectTaskActivities(tasks[currentTaskId]?.taskAssigning);
            const liveTestRun = latestTestRun(liveActivitiesForEnd);
            const endMessageId = generateUniqueId();
            const endUiMessage: Message = {
              id: endMessageId,
              role: 'agent',
              content: endMessage || '',
              step: agentMessages.step,
              isConfirm: false,
              fileList: [],
              reasoning: finalReasoning,
              activities:
                endActivities ?? toPersistedActivities(liveActivitiesForEnd),
              testRuns: endTestRuns ?? (liveTestRun ? [liveTestRun] : undefined),
            };

            addMessages(currentTaskId, endUiMessage);
            setIsPending(currentTaskId, false);
            setActiveAsk(currentTaskId, '');
            setActiveAskList(currentTaskId, []);
            setStatus(currentTaskId, ChatTaskStatus.FINISHED);

            // Promote any leftover non-terminal subtasks to COMPLETED on a real
            // completion. The agent's last todo_state can leave the final item
            // running/pending, so the pinned plan showed "incomplete" until a
            // reload ran polishCompletedHistoryTask. Do the same fixup LIVE so
            // the plan reads complete immediately (failures stay visible; stops
            // are left as-is).
            if (!wasStoppedByUser) {
              const finished = tasks[currentTaskId];
              const promote = (s?: TaskInfo['status']): TaskInfo['status'] =>
                s === TaskStatus.COMPLETED || s === TaskStatus.FAILED
                  ? s
                  : TaskStatus.COMPLETED;
              if (finished?.taskInfo?.length) {
                setTaskInfo(
                  currentTaskId,
                  finished.taskInfo.map((t) => ({ ...t, status: promote(t.status) }))
                );
              }
              if (finished?.taskRunning?.length) {
                setTaskRunning(
                  currentTaskId,
                  finished.taskRunning.map((t) => ({
                    ...t,
                    status: promote(t.status),
                  }))
                );
              }
              if (finished?.taskAssigning?.length) {
                setTaskAssigning(
                  currentTaskId,
                  finished.taskAssigning.map((a) => ({
                    ...a,
                    tasks: (a.tasks ?? []).map((t) => ({
                      ...t,
                      status: promote(t.status),
                    })),
                  }))
                );
              }
            }
            setUpdateCount();

            // Analytics: task outcome. Skip replay/share playback so only real
            // runs are measured, and keep stopped runs out of completion metrics.
            if (!type || type === 'normal') {
              const completedTask = tasks[currentTaskId];
              const completedProjectName = (
                project_id ? projectStore.getProjectById(project_id) : null
              )?.name;
              const taskOutcomeProperties = {
                session_mode: completedTask?.sessionMode,
                agent_count: completedTask?.taskAssigning?.length ?? 0,
                has_mcp: getWorkerList().some(
                  (w) => (w.workerInfo?.mcp_tools?.length ?? 0) > 0
                ),
                duration_seconds: completedTask?.createdAt
                  ? Math.round((Date.now() - completedTask.createdAt) / 1000)
                  : undefined,
                tokens: getTokens(currentTaskId),
                // Classify the task on-device for low-cardinality reporting;
                // the raw project name / summary (user content) is not sent.
                task_category: classifyTaskCategory(
                  `${completedProjectName ?? ''} ${completedTask?.summaryTask ?? ''}`
                ),
              };
              if (wasStoppedByUser) {
                recordTaskStopped({
                  ...taskOutcomeProperties,
                  stop_reason: 'user_requested',
                });
              } else {
                recordTaskCompleted(taskOutcomeProperties);
              }
            }

            // compute task time
            console.log(
              'tasks[taskId].snapshotsTemp',
              tasks[currentTaskId].snapshotsTemp
            );
            Promise.all(
              tasks[currentTaskId].snapshotsTemp.map((snapshot) =>
                proxyFetchPost(`/api/v1/chat/snapshots`, { ...snapshot })
              )
            );

            const uploadTargetId = (project_id ||
              projectStore.activeProjectId) as string | undefined;
            if (!type && import.meta.env.VITE_USE_LOCAL_PROXY !== 'true') {
              if (!uploadTargetId) {
                console.warn(
                  'Skip file upload because no active project ID was found'
                );
              } else {
                const hostIpcRenderer = getHostIpcRenderer();
                if (!hostIpcRenderer?.invoke) {
                  console.warn(
                    'Skip file upload because IPC renderer is unavailable'
                  );
                } else {
                  try {
                    const generatedFiles =
                      ((await hostIpcRenderer.invoke(
                        'get-file-list',
                        email,
                        currentTaskId,
                        uploadTargetId,
                        user_id
                      )) as GeneratedUploadFile[]) || [];
                    const taskOutputFiles = tasks[
                      currentTaskId
                    ].taskAssigning.flatMap((agent) =>
                      agent.tasks.flatMap((task) => task.fileList || [])
                    );
                    const filesToUpload = collectTaskUploadFiles(
                      generatedFiles,
                      tasks[currentTaskId].messages,
                      tasks[currentTaskId].attaches,
                      currentTaskId,
                      taskOutputFiles
                    );
                    console.log('Task upload files collected:', {
                      generatedFileCount: generatedFiles.length,
                      taskOutputFileCount: taskOutputFiles.length,
                      uploadCandidateCount: filesToUpload.length,
                      uploadTargetId,
                      taskId: currentTaskId,
                    });

                    if (filesToUpload.length > 0) {
                      const uploadResults = await uploadTaskFiles(
                        filesToUpload,
                        uploadTargetId
                      );
                      const failedUploads = uploadResults.filter(
                        (result) => !result.success
                      );
                      if (failedUploads.length > 0) {
                        console.error('Failed to upload files:', failedUploads);
                      }

                      const generatedSuccessCount = uploadResults.filter(
                        (result) =>
                          result.success && result.source === 'project_output'
                      ).length;

                      if (generatedSuccessCount > 0) {
                        proxyFetchPost(`/api/v1/user/stat`, {
                          action: 'file_generate_count',
                          value: generatedSuccessCount,
                        });
                        recordFileGenerated(generatedSuccessCount);
                      }
                    }
                  } catch (error) {
                    console.error(
                      'Failed to prepare task files for upload:',
                      error
                    );
                  }
                }
              }
            }

            if (!type && historyId) {
              try {
                const st = tasks[currentTaskId].summaryTask || '';
                const parts = st.split('|');
                const rawEndPayload = endMessageText;
                const completionSummary = rawEndPayload || parts[1] || '';
                // Treat the run as ongoing so chat_history.status accurately
                // reflects whether the project actually completed; the
                // history-replay polish keys off this flag.
                const projectName = parts[0] || '';
                const obj = {
                  project_name: projectName,
                  summary: clampHistorySummary(completionSummary),
                  status: wasStoppedByUser ? 1 : 2,
                  tokens: getTokens(currentTaskId),
                };
                syncProjectDisplayName(project_id, projectName);
                proxyFetchPut(`/api/v1/chat/history/${historyId}`, obj);
              } catch (e) {
                console.warn('History update failed on END:', e);
              }
            }
            uploadLog(currentTaskId, type);

            let taskRunning = [...tasks[currentTaskId].taskRunning];
            let taskAssigning = [...tasks[currentTaskId].taskAssigning];
            taskAssigning = taskAssigning.map((agent) => {
              agent.tasks = agent.tasks.map((task) => {
                if (
                  task.status !== TaskStatus.COMPLETED &&
                  task.status !== TaskStatus.FAILED &&
                  !type
                ) {
                  task.status = TaskStatus.SKIPPED;
                }
                return task;
              });
              return agent;
            });

            taskRunning = taskRunning.map((task) => {
              if (
                task.status !== TaskStatus.COMPLETED &&
                task.status !== TaskStatus.FAILED &&
                !type
              ) {
                task.status = TaskStatus.SKIPPED;
              }
              return task;
            });
            setTaskAssigning(currentTaskId, [...taskAssigning]);
            setTaskRunning(currentTaskId, [...taskRunning]);

            const task = tasks[currentTaskId];
            let taskTime = task.taskTime;
            let elapsed = task.elapsed;
            const playbackElapsed =
              type &&
              playbackFirstStepTimeMs !== null &&
              playbackLastStepTimeMs !== null
                ? Math.max(0, playbackLastStepTimeMs - playbackFirstStepTimeMs)
                : null;
            if (playbackElapsed !== null) {
              elapsed = playbackElapsed;
            } else if (taskTime !== 0) {
              const currentTime = Date.now();
              elapsed += currentTime - taskTime;
            }

            setTaskTime(currentTaskId, 0);
            setElapsed(currentTaskId, elapsed);
            const fileList = tasks[currentTaskId].taskAssigning
              .map((agent) => {
                return agent.tasks
                  .map((task) => {
                    return task.fileList || [];
                  })
                  .flat();
              })
              .flat();

            const outputProjectId =
              project_id || projectStore.activeProjectId || undefined;
            const outputBaseURL = await getBaseURL().catch(() => '');
            const finalOutputFileList = extractFinalOutputFileList(
              endMessage,
              outputProjectId,
              email || undefined,
              outputBaseURL || undefined
            );
            const mergedFileList = mergeFileInfoLists(
              fileList,
              finalOutputFileList
            );

            console.log('endMessage', endMessage);
            updateMessage(currentTaskId, endMessageId, {
              ...endUiMessage,
              fileList: mergedFileList,
            });

            console.log(tasks[currentTaskId], 'end');

            // Update trigger execution status to Completed
            updateTriggerExecutionStatus(
              getCurrentChatStore(),
              project_id,
              currentTaskId,
              ExecutionStatus.Completed,
              getTokens(currentTaskId)
            );

            // The run is finished; drop its SSE controller so a completed
            // task no longer counts as an active run (e.g. the close guard).
            delete activeSSEControllers[newTaskId];

            return;
          }
          if (agentMessages.step === AgentStep.NOTICE) {
            // A chip-in notice carries the message it just folded into the
            // running turn — the follow-up was folded into THIS turn. Don't drop
            // its pill (that made it flash and vanish with no acknowledgement);
            // MARK it consumed so the inline bubble stays as "added to this task"
            // until the turn ends, then it's cleared on `end`. Matched by content.
            const consumed = (
              agentMessages.data as { consumed_question?: string } | undefined
            )?.consumed_question;
            if (consumed && project_id) {
              try {
                const ps = useProjectStore.getState();
                const pending = ps.projects[
                  project_id
                ]?.queuedMessages?.find(
                  (m) => !m.executionId && m.content === consumed
                );
                if (pending) {
                  ps.markQueuedMessageConsumed(project_id, pending.task_id);
                }
              } catch (err) {
                console.warn('[queue] failed to mark chipped-in pill:', err);
              }
            }
            if (agentMessages.data.process_task_id !== '') {
              let taskAssigning = [...tasks[currentTaskId].taskAssigning];

              const assigneeAgentIndex = taskAssigning!.findIndex(
                (agent: Agent) =>
                  agent.tasks.find(
                    (task: TaskInfo) =>
                      task.id === agentMessages.data.process_task_id
                  )
              );
              // Single-agent runs never emit `assign_task`, so no agent
              // ever owns this notice's process_task_id and the findIndex
              // above returns -1. Optional chaining keeps the access safe;
              // the existing guard at the bottom of this block already
              // skips the toolkit push when the index is -1.
              const task = taskAssigning[assigneeAgentIndex]?.tasks.find(
                (task: TaskInfo) =>
                  task.id === agentMessages.data.process_task_id
              );
              const toolkit = {
                toolkitId: generateUniqueId(),
                toolkitName: 'notice',
                toolkitMethods: '',
                message: agentMessages.data.notice as string,
                toolkitStatus: AgentStatusValue.RUNNING,
              };
              if (assigneeAgentIndex !== -1 && task) {
                task.toolkits ??= [];
                task.toolkits.push({ ...toolkit });
                // Mirror the notice onto the agent log so the work-log
                // timeline can render it inline alongside tool calls.
                taskAssigning[assigneeAgentIndex].log.push(agentMessages);
              }
              setTaskAssigning(currentTaskId, [...taskAssigning]);
            } else {
              const messages = [...tasks[currentTaskId].messages];
              const noticeCardIndex = messages.findLastIndex(
                (message) => message.step === AgentStep.NOTICE_CARD
              );
              if (noticeCardIndex === -1) {
                const newMessage: Message = {
                  id: generateUniqueId(),
                  role: 'agent',
                  content: '',
                  step: AgentStep.NOTICE_CARD,
                };
                addMessages(currentTaskId, newMessage);
              }
              setCotList(currentTaskId, [
                ...tasks[currentTaskId].cotList,
                agentMessages.data.notice as string,
              ]);
            }
            return;
          }
          if (agentMessages.step === AgentStep.SYNC) return;
          if (agentMessages.step === AgentStep.HUMAN_REPLY) {
            const reply =
              agentMessages.data?.reply ||
              agentMessages.data?.content ||
              (typeof agentMessages.data === 'string'
                ? agentMessages.data
                : '');
            if (reply) {
              addMessages(currentTaskId, {
                id: generateUniqueId(),
                role: 'user',
                content: reply,
              });
            }

            const [nextAsk, ...remainingAsks] = tasks[currentTaskId].askList;
            setActiveAskList(currentTaskId, remainingAsks);
            if (nextAsk) {
              setActiveAsk(
                currentTaskId,
                nextAsk.agent_name || '',
                nextAsk.content
              );
              addMessages(currentTaskId, nextAsk);
            } else {
              setActiveAsk(currentTaskId, '');
            }
            setIsPending(currentTaskId, false);
            return;
          }
          if (agentMessages.step === AgentStep.ASK) {
            const newMessage: Message = {
              id: generateUniqueId(),
              role: 'agent',
              agent_name: agentMessages.data.agent || '',
              content:
                agentMessages.data?.content ||
                agentMessages.data?.notice ||
                agentMessages.data?.answer ||
                agentMessages.data?.question ||
                (agentMessages.data as string) ||
                '',
              step: agentMessages.step,
              isConfirm: false,
            };

            if (tasks[currentTaskId].activeAsk != '') {
              let activeAskList = tasks[currentTaskId].askList;
              setActiveAskList(currentTaskId, [...activeAskList, newMessage]);
              return;
            }
            // Playback ASK state is read-only: ChatBox excludes replay/share
            // tasks from live input timers. Keeping the state here lets a
            // recorded HUMAN_REPLY promote queued historical questions in
            // the same order as the original run.
            setActiveAsk(
              currentTaskId,
              agentMessages.data.agent || '',
              newMessage.content
            );
            setIsPending(currentTaskId, false);
            addMessages(currentTaskId, newMessage);
            return;
          }
          if (agentMessages.step === AgentStep.APPROVAL_REQUEST) {
            const data = agentMessages.data as {
              approval_id: string;
              tool_name: string;
              detail?: string;
              agent_name?: string | null;
              tier?: number | null;
              tier_label?: string | null;
              working_directory?: string | null;
              description?: string | null;
              scopes?: string[];
              allowed_scopes?: string[];
            };
            const tier =
              data.tier === 2
                ? 'destructive'
                : data.tier === 1
                  ? 'workspace_write'
                  : data.tier === 0
                    ? 'read_only'
                    : undefined;
            setActiveApproval(currentTaskId, {
              approval_id: data.approval_id,
              tool_name: data.tool_name,
              detail: data.detail || '',
              agent_name: data.agent_name || null,
              tier,
              tier_label: data.tier_label ?? null,
              working_directory: data.working_directory ?? null,
              description: data.description ?? null,
              scopes: data.scopes ?? [],
              allowed_scopes: data.allowed_scopes ?? [],
            });
            setIsPending(currentTaskId, false);
            return;
          }
          if (agentMessages.step === AgentStep.APPROVAL_RESOLVED) {
            const data = agentMessages.data as {
              approval_id: string;
              decision: string;
              decided_by?: string | null;
              expired?: boolean;
            };
            // Only react if this is the approval we're currently showing --
            // an approval that resolved after we'd already moved on (e.g. a
            // duplicate/late event) shouldn't clear a newer pending one.
            const current = tasks[currentTaskId]?.activeApproval;
            if (current && current.approval_id === data.approval_id) {
              // Timed out: the tool never ran, so keep the card (and the
              // command) on screen with Retry/Dismiss instead of collapsing
              // it into a "timed out" notice. Cleared by those two actions or
              // when the next approval replaces it.
              if (data.expired === true || data.decision === 'timeout') {
                setActiveApproval(currentTaskId, {
                  ...current,
                  expired: true,
                });
                return;
              }
              setActiveApproval(currentTaskId, null);
              // Governance can gate many tools in a row; appending a fresh
              // outcome message per approval floods the chat with stacked
              // approval lines. Keep a single, in-place record per task
              // (stable id) that updates to the most recent decision instead
              // of accumulating.
              const outcomeId = `approval-outcome-${currentTaskId}`;
              const toolLabel = `"${current.tool_name}"`;
              // "user" is the reader, so it needs no name; anything else
              // (a policy, another operator) is worth calling out.
              const otherDecider =
                data.decided_by &&
                data.decided_by !== 'user' &&
                data.decided_by !== 'timeout'
                  ? data.decided_by
                  : null;
              const decider = otherDecider
                ? ` by ${otherDecider}`
                : ' by user';
              // Timeouts never reach here: they keep the card open above.
              const outcomeContent =
                data.decision === 'approved'
                  ? `Command approved${decider}. Running ${toolLabel}.`
                  : `Command denied${decider}. ${toolLabel} did not run.`;
              const alreadyShown = tasks[currentTaskId]?.messages?.some(
                (m: Message) => m.id === outcomeId
              );
              const outcomeMessage: Message = {
                id: outcomeId,
                role: 'agent',
                content: outcomeContent,
                step: AgentStep.APPROVAL_OUTCOME,
                decision: data.decision,
              };
              if (alreadyShown) {
                updateMessage(currentTaskId, outcomeId, outcomeMessage);
              } else {
                addMessages(currentTaskId, outcomeMessage);
              }
              // Transient acknowledgement, not transcript: drop it after a few
              // seconds. A newer decision reuses the row and restarts the clock.
              const outcomeStore = getCurrentChatStore();
              const pendingDismiss =
                approvalOutcomeDismissTimers.get(currentTaskId);
              if (pendingDismiss) clearTimeout(pendingDismiss);
              approvalOutcomeDismissTimers.set(
                currentTaskId,
                setTimeout(() => {
                  approvalOutcomeDismissTimers.delete(currentTaskId);
                  outcomeStore.removeMessage(currentTaskId, outcomeId);
                }, APPROVAL_OUTCOME_TTL_MS)
              );
            }
            return;
          }
          const newMessage: Message = {
            id: generateUniqueId(),
            role: 'agent',
            content:
              agentMessages.data?.content ||
              agentMessages.data?.notice ||
              agentMessages.data?.answer ||
              agentMessages.data?.question ||
              (agentMessages.data as string) ||
              '',
            step: agentMessages.step,
            isConfirm: false,
          };
          // Persistence is handled centrally by the addMessages() hook, which
          // resolves chatId robustly (by taskId membership) and keys the turn
          // on the most recent user message — so this fall-through step is
          // saved for reload/playback without a fragile per-branch persist.
          addMessages(currentTaskId, newMessage);
        },
        async onopen(respond) {
          console.log('open', respond);
          const { setAttaches, activeTaskId } = get();
          setAttaches(activeTaskId as string, []);
          // Headers on the wire: the brain has the run. Stamped so the waiting
          // row can show a second, real milestone before the first token.
          getCurrentChatStore().setAcceptedAt(getCurrentTaskId());
          if (resolveResumeOpen) {
            resolveResumeOpen();
            resolveResumeOpen = null;
          }
          return;
        },

        onerror(err) {
          console.error('[fetchEventSource] Error:', err);

          // Do not retry if the task has already finished (avoids duplicate execution
          // after ERR_NETWORK_CHANGED, ERR_INTERNET_DISCONNECTED, sleep/wake - see issue #1212)
          const currentStore = getCurrentChatStore();
          const lockedId = getCurrentTaskId();
          const task = currentStore.tasks[lockedId];
          if (task?.status === ChatTaskStatus.FINISHED) {
            console.log(
              `[fetchEventSource] Task ${lockedId} already finished, stopping retry to avoid duplicate execution`
            );
            try {
              if (activeSSEControllers[newTaskId]) {
                delete activeSSEControllers[newTaskId];
              }
            } catch (cleanupError) {
              console.warn(
                'Error cleaning up AbortController on finished task:',
                cleanupError
              );
            }
            throw err;
          }

          // Allow automatic retry for connection errors only when task is not finished
          const isConnectionError =
            err instanceof TypeError ||
            err?.message?.includes('Failed to fetch') ||
            err?.message?.includes('ECONNREFUSED') ||
            err?.message?.includes('NetworkError') ||
            err?.message?.includes('ERR_NETWORK_CHANGED') ||
            err?.message?.includes('ERR_INTERNET_DISCONNECTED');
          if (isConnectionError) {
            if (isLiveTask) {
              // A live stream is the ONLY consumer of the turn queue, so a
              // silent retry is dangerous: fetchEventSource re-POSTs /chat with
              // the original body, which re-runs the first turn, and it keeps
              // the session marked "live" so a follow-up never re-attaches.
              // Mark the session dead (drop the controller, clear the stuck
              // "thinking" flag) and stop the retry — the next follow-up opens a
              // fresh resume stream that attaches WITHOUT re-running a turn.
              console.warn(
                '[fetchEventSource] Live stream connection error; marking session dead so the next follow-up can re-attach'
              );
              try {
                if (activeSSEControllers[newTaskId]) {
                  delete activeSSEControllers[newTaskId];
                }
              } catch (cleanupError) {
                console.warn(
                  'Error cleaning up AbortController on live stream drop:',
                  cleanupError
                );
              }
              const dropStore = getCurrentChatStore();
              const dropTaskId = getCurrentTaskId();
              const dropTask = dropStore.tasks[dropTaskId];
              if (dropTask?.isPending) {
                dropStore.setIsPending(dropTaskId, false);
              }
              throw err;
            }
            console.warn(
              '[fetchEventSource] Connection error detected, will retry automatically...'
            );
            return;
          }

          const currentTaskId = getCurrentTaskId();
          // Update trigger execution status to Completed for connection closed by server
          updateTriggerExecutionStatus(
            getCurrentChatStore(),
            project_id,
            currentTaskId,
            ExecutionStatus.Cancelled,
            getCurrentChatStore().tasks[currentTaskId]?.tokens || 0
          );

          // For other errors, log and throw to stop retrying
          console.error(
            '[fetchEventSource] Fatal error, stopping connection:',
            err
          );

          // Clean up AbortController on error with robust error handling
          try {
            if (activeSSEControllers[newTaskId]) {
              delete activeSSEControllers[newTaskId];
              console.log(
                `Cleaned up SSE controller for task ${newTaskId} after error`
              );
            }
          } catch (cleanupError) {
            console.warn(
              'Error cleaning up AbortController on SSE error:',
              cleanupError
            );
          }
          throw err;
        },

        // Server closes connection
        onclose() {
          console.log('SSE connection closed');
          if (type) {
            const currentStore = getCurrentChatStore();
            const currentTaskId = getCurrentTaskId();
            const currentTask = currentStore.tasks[currentTaskId];
            if (currentTask?.isPending) {
              currentStore.setIsPending(currentTaskId, false);
            }
            if (currentTask && currentTask.status !== ChatTaskStatus.FINISHED) {
              currentStore.setStatus(currentTaskId, ChatTaskStatus.FINISHED);
            }
          } else if (isLiveTask) {
            // A live session stream only closes on error/timeout/abort — the
            // brain keeps it open across turns. Stop lying that the task is
            // still thinking, but do NOT mark it FINISHED: the task lock (and
            // its conversation context) may still be alive on the brain, and the
            // next follow-up will re-attach to it.
            const currentStore = getCurrentChatStore();
            const currentTaskId = getCurrentTaskId();
            const currentTask = currentStore.tasks[currentTaskId];
            if (currentTask?.isPending) {
              currentStore.setIsPending(currentTaskId, false);
            }
          }
          // Abort to resolve fetchEventSource promise (for replay/load - allows awaiting completion)
          try {
            abortController.abort();
          } catch (_e) {
            // Ignore if already aborted
          }
          // Clean up AbortController when connection closes with robust error handling
          try {
            if (activeSSEControllers[newTaskId]) {
              delete activeSSEControllers[newTaskId];
              console.log(
                `Cleaned up SSE controller for task ${newTaskId} after connection close`
              );
            }
          } catch (cleanupError) {
            console.warn(
              'Error cleaning up AbortController on SSE close:',
              cleanupError
            );
          }
        },
      });
      if (isResume && resumeOpenPromise) {
        // Wait until the attach stream is established (headers received, so the
        // brain has built/attached the task lock) before letting the caller
        // enqueue the follow-up. Bounded so a hung open can never block the send
        // forever; if it times out the improve POST still fires and its own
        // error handling surfaces any real failure.
        await Promise.race([
          resumeOpenPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 8000)),
        ]);
      }
      if (type === 'replay') {
        try {
          await ssePromise;
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            // Expected: stream closed normally, we aborted to resolve the promise
            return;
          }
          // Unexpected: actual error during stream
          console.error(`SSE stream failed for task ${newTaskId}:`, err);
          throw err; // Let loadProjectFromHistory handle it
        }
      } else {
        // Live streams are fire-and-forget: `onerror` already reacts (the next
        // follow-up re-attaches), so swallow the rejection we deliberately throw
        // when stopping a dead stream to avoid an unhandled promise rejection.
        ssePromise.catch(() => {});
      }
    },

    replay: async (
      taskId: string,
      question: string,
      time: number,
      projectId?: string
    ) => {
      const {
        create,
        setHasMessages,
        addMessages,
        startTask,
        setActiveTaskId,
        handleConfirmTask,
        setIsPending,
        setStatus,
      } = get();
      //get project id
      const project_id =
        projectId || useProjectStore.getState().activeProjectId;
      if (!project_id) {
        console.error("Can't replay task because no project id provided");
        return;
      }

      create(taskId, 'replay');
      setHasMessages(taskId, true);
      addMessages(taskId, {
        id: generateUniqueId(),
        role: 'user',
        content: question.split('|')[0],
      });

      try {
        await startTask(
          taskId,
          'replay',
          undefined,
          time,
          undefined,
          undefined,
          undefined,
          project_id
        );
        setActiveTaskId(taskId);
        handleConfirmTask(project_id, taskId, 'replay');
      } catch (error) {
        console.error(`Failed to replay task ${taskId}:`, error);
        const task = get().tasks[taskId];
        if (task) {
          if (task.isPending) {
            setIsPending(taskId, false);
          }
          if (task.status !== ChatTaskStatus.FINISHED) {
            setStatus(taskId, ChatTaskStatus.FINISHED);
          }
          // Do NOT inject an "Unable to replay this legacy task" message here.
          // Snapshot-replay legitimately fails for single-agent tasks (they have
          // no snapshots), but the conversation is restored separately from the
          // persisted per-turn store (`/chat/{chatId}/turns`, hydrated by
          // ProjectSection under the stable chatId==projectId). That error used
          // to REPLACE the just-restored answer on a sleep/wake reload — the
          // "response is gone" report. Leave the task empty here and let turns
          // hydration fill it; if there genuinely are no persisted turns, an
          // empty turn is less alarming (and less wrong) than a false error.
        }
        throw error;
      }
    },
    setUpdateCount() {
      set((state) => ({
        ...state,
        updateCount: state.updateCount + 1,
      }));
    },
    setActiveTaskId: (taskId: string) => {
      set({
        activeTaskId: taskId,
      });
    },
    setTaskSessionMode: (taskId: string, mode: SessionModeType) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task || task.sessionMode === mode) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              sessionMode: mode,
            },
          },
        };
      });
    },
    addMessages(taskId, message, options) {
      // Stamp the wall-clock time on user turns so the turn header can render
      // "when" it was sent (Phase 4). Persistence already writes its own
      // createdAt; this keeps the in-memory copy in sync so LIVE turns show a
      // timestamp too, mirroring the reference design. Agent messages (and
      // hydrated/replayed messages, which arrive via setMessages) are left
      // untouched, and an existing createdAt is preserved.
      const storedMessage =
        message?.role === 'user' && !(message as Message)?.createdAt
          ? { ...message, createdAt: new Date().toISOString() }
          : message;
      set((state) => {
        let tasks = state.tasks;
        // Option D, guard 2: fold the source-copy removal into the same update
        // as the destination append when the caller asks for it. A late event
        // then never observes the turn present in neither (or both) tasks.
        const source = options?.removeSource;
        if (source && state.tasks[source.taskId]) {
          const sourceTask = state.tasks[source.taskId];
          tasks = {
            ...tasks,
            [source.taskId]: {
              ...sourceTask,
              messages: sourceTask.messages.filter(
                (existing) => existing.id !== source.messageId
              ),
            },
          };
        }
        return {
          ...state,
          tasks: {
            ...tasks,
            [taskId]: {
              ...state.tasks[taskId],
              messages: [...state.tasks[taskId].messages, storedMessage],
            },
          },
        };
      });
      try {
        // Persist turns so a reload can reconstruct the conversation. Both the
        // user query AND the assistant reply(ies) are persisted through the
        // SAME robust chatId resolution — previously only user messages were
        // saved here while assistant messages relied on a fragile SSE
        // catch-all that most answer-bearing steps returned before reaching,
        // so every reloaded conversation lost its answers.
        const role = message?.role;
        // Approval outcomes are transient UI notices, not transcript content.
        const transientOutcome = message?.step === AgentStep.APPROVAL_OUTCOME;
        // replay rebuilds the transcript from persisted turns; persisting its
        // synthetic copies would add a duplicate user turn on every open
        const isReplay = get().tasks[taskId]?.type === 'replay';
        if (
          (role === 'user' || role === 'agent') &&
          !transientOutcome &&
          !isReplay
        ) {
          const ps = useProjectStore.getState();
          const { getAllChatStores } = ps;
          const hasTask = (e: { chatStore: VanillaChatStore }) =>
            Object.prototype.hasOwnProperty.call(
              e.chatStore.getState().tasks,
              taskId
            );
          // Resolve the chatId that owns this task. IMPORTANT: search the ACTIVE
          // project first, then FALL BACK to every project. The old code only
          // looked in the active project, so if `activeProjectId` had drifted by
          // the time an async assistant `end` landed (user opened another chat,
          // a from-history load switched projects, etc.), chatId came back
          // undefined and the assistant turn was SILENTLY DROPPED — the reload
          // then had no answer on disk ("the last response is gone for good").
          let chatId: string | undefined;
          if (ps.activeProjectId) {
            chatId = getAllChatStores(ps.activeProjectId).find(hasTask)?.chatId;
          }
          if (!chatId) {
            for (const pid of Object.keys(ps.projects || {})) {
              const hit = getAllChatStores(pid).find(hasTask);
              if (hit) {
                chatId = hit.chatId;
                break;
              }
            }
          }

          if (role === 'user') {
            const queryId = message.id; // user message id is the turn key
            if (chatId && queryId) {
              (async () => {
                const { enqueueTurnPost } = await import('@/lib/turns');
                // Persist the conversation's session mode alongside the user
                // turn so a reload can restore the correct mode chip.
                const turnSessionMode = get().tasks[taskId]?.sessionMode;
                enqueueTurnPost(
                  chatId,
                  queryId,
                  'user',
                  {
                    id: message.id,
                    step: (message as any)?.step,
                    content: String((message as any)?.content ?? ''),
                    createdAt: new Date().toISOString(),
                    attaches: (message as any)?.attaches || [],
                    selections: (message as any)?.selections || [],
                    fileList: (message as any)?.fileList || [],
                    agent_name: (message as any)?.agent_name || null,
                  },
                  turnSessionMode
                );
              })().catch((e) => console.warn('Failed to enqueue user turn persist:', e));
            }
          } else {
            // Assistant: only persist content-bearing steps (the answer and
            // other visible agent text); skip transient/structural empties.
            const step = (message as any)?.step;
            const content = (message as any)?.content;
            const hasContent =
              typeof content === 'string' ? content.trim().length > 0 : !!content;
            // queryId = the most recent user message in this task (turn key).
            const task = get().tasks[taskId];
            const lastUser = [...(task?.messages || [])]
              .reverse()
              .find((m: any) => m.role === 'user');
            const queryId = lastUser?.id;
            if (chatId && queryId && step && hasContent) {
              (async () => {
                const { enqueueTurnPost } = await import('@/lib/turns');
                // Persist the conversation's cumulative token count with the
                // assistant turn so the usage overview reports a real total
                // (backend keeps the max across turns).
                const turnTokens = get().tasks[taskId]?.tokens || 0;
                // Persist the peak single-request size alongside the turn so the
                // context-window gauge survives a reload (backend keeps the max).
                const turnLastRequestTokens =
                  get().tasks[taskId]?.lastRequestTokens || 0;
                enqueueTurnPost(
                  chatId,
                  queryId,
                  'assistant',
                  {
                    id: message.id,
                    step,
                    content: String(content ?? ''),
                    reasoning: (message as any)?.reasoning ?? null,
                    activities: (message as any)?.activities ?? null,
                    testRuns: (message as any)?.testRuns ?? null,
                    agent_name: (message as any)?.agent_name || null,
                    attaches: (message as any)?.attaches || [],
                    fileList: (message as any)?.fileList || [],
                    createdAt: new Date().toISOString(),
                  },
                  undefined,
                  turnTokens,
                  turnLastRequestTokens
                );
              })().catch((e) =>
                console.warn('Failed to enqueue assistant turn persist:', e)
              );
            }
          }
        }
      } catch (persistErr) {
        console.warn('Error in addMessages persist hook:', persistErr);
      }
    },
    setAttaches(taskId, attaches) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            attaches: [...attaches],
          },
        },
      }));
    },
    setMessages(taskId, messages) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            messages: [...messages],
          },
        },
      }));
    },
    removeMessage(taskId, messageId) {
      set((state) => {
        if (!state.tasks[taskId]) {
          return state;
        }
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              messages: state.tasks[taskId].messages.filter(
                (message) => message.id !== messageId
              ),
            },
          },
        };
      });
    },
    setCotList(taskId, cotList) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            cotList: [...cotList],
          },
        },
      }));
    },

    setSummaryTask(taskId, summaryTask) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            summaryTask,
          },
        },
      }));
    },
    setIsTakeControl(taskId, isTakeControl) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            isTakeControl,
          },
        },
      }));
    },
    setHasWaitComfirm(taskId, hasWaitComfirm) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            hasWaitComfirm,
          },
        },
      }));
    },
    setTaskInfo(taskId, taskInfo) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            taskInfo: [...taskInfo],
          },
        },
      }));
    },
    setTaskRunning(taskId, taskRunning) {
      const { computedProgressValue } = get();
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            taskRunning: [...taskRunning],
          },
        },
      }));
      computedProgressValue(taskId);
    },
    addWebViewUrl(taskId: string, webViewUrl: string, processTaskId: string) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            webViewUrls: [
              ...state.tasks[taskId].webViewUrls,
              { url: webViewUrl, processTaskId: processTaskId },
            ],
          },
        },
      }));
    },
    setWebViewUrls(
      taskId: string,
      webViewUrls: { url: string; processTaskId: string }[]
    ) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            webViewUrls: [...webViewUrls],
          },
        },
      }));
    },
    setActiveAskList(taskId, askList) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            askList: [...askList],
          },
        },
      }));
    },
    setActiveApproval(taskId, approval) {
      const previous = get().tasks[taskId];
      const previousApprovalId = previous?.activeApproval?.approval_id;
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            activeApproval: approval,
          },
        },
      }));
      if (previousApprovalId && previousApprovalId !== approval?.approval_id) {
        clearAgentAttention(
          attentionPromptId(taskId, 'approval', previousApprovalId)
        );
      }
      // A timeout re-sets the same card with `expired: true`; the user has
      // already been alerted for this approval id.
      if (
        !approval ||
        approval.expired ||
        !shouldAnnounceAttention(previous)
      ) {
        return;
      }
      requestAgentAttention({
        id: attentionPromptId(taskId, 'approval', approval.approval_id),
        taskId,
        kind: 'approval',
        title: `Approve "${approval.tool_name}" to continue`,
        body:
          previewText(approval.description || approval.detail) ||
          'The agent is paused until you approve this command.',
      });
    },
    setTaskAssigning(taskId, taskAssigning) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            taskAssigning: [...taskAssigning],
          },
        },
      }));
    },
    setStatus(taskId: string, status: ChatTaskStatusType) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            status,
          },
        },
      }));
    },
    handleConfirmTask: async (
      project_id: string,
      taskId: string,
      type?: string
    ) => {
      const {
        tasks,
        setMessages,
        setActiveWorkspace,
        setStatus,
        setTaskTime,
        setTaskInfo,
        setTaskRunning,
        setPlanDirty,
        setAutoConfirmDeadline,
      } = get();
      if (!taskId) return;
      const task = tasks[taskId];
      if (!task) return;

      const setLatestPlanConfirmed = (isConfirm: boolean) => {
        const latestTask = get().tasks[taskId];
        if (!latestTask) return;
        const messages = [...latestTask.messages];
        const cardTaskIndex = messages.findLastIndex(
          (message) => message.step === AgentStep.TO_SUB_TASKS
        );
        if (cardTaskIndex === -1) return;
        messages[cardTaskIndex] = {
          ...messages[cardTaskIndex],
          isConfirm,
          taskType: isConfirm ? 2 : messages[cardTaskIndex].taskType,
        };
        setMessages(taskId, messages);
      };

      // Stop any pending auto-confirm timers for this task (manual confirmation)
      try {
        if (autoConfirmTimers[taskId]) {
          clearTimeout(autoConfirmTimers[taskId]);
          delete autoConfirmTimers[taskId];
        }
        setAutoConfirmDeadline(taskId, null);
      } catch (error) {
        console.warn(
          'Error clearing auto-confirm timer in handleConfirmTask:',
          error
        );
      }

      // record task start time
      setTaskTime(taskId, Date.now());
      // Filter out empty tasks from the user-edited taskInfo
      const taskInfo = task.taskInfo.filter((task) => task.content !== '');
      setTaskInfo(taskId, taskInfo);
      // Sync taskRunning with the filtered taskInfo (user edits should be reflected
      setTaskRunning(
        taskId,
        taskInfo.map((task) => ({ ...task }))
      );

      // IMPORTANT: Set isConfirm BEFORE sending API requests to prevent race condition
      // where backend sends to_sub_tasks SSE event before we mark task as confirmed
      setLatestPlanConfirmed(true);

      if (!type) {
        try {
          await fetchPut(`/task/${project_id}`, {
            task: taskInfo,
          });
          await fetchPost(`/task/${project_id}/start`, {});

          setActiveWorkspace(taskId, 'workflow');
          setStatus(taskId, ChatTaskStatus.RUNNING);
        } catch (error) {
          console.error('Failed to confirm and start task:', error);
          setLatestPlanConfirmed(false);
          setStatus(taskId, ChatTaskStatus.PENDING);
          setTaskTime(taskId, 0);
          toast.error('Failed to start task. Please try again.');
          return;
        }
      }

      // Reset editing state after manual confirmation so next round can auto-start
      setPlanDirty(taskId, false);
    },
    addTaskInfo() {
      const { tasks, activeTaskId, setTaskInfo } = get();
      if (!activeTaskId) return;
      let targetTaskInfo = [...tasks[activeTaskId].taskInfo];
      const newTaskInfo = {
        id: '',
        content: '',
      };
      targetTaskInfo.push(newTaskInfo);
      setTaskInfo(activeTaskId, targetTaskInfo);
      // No backend persist here — the new task is empty, so it gets filtered out.
      // It will be persisted once the user types content (via updateTaskInfo).
    },
    addTerminal(taskId, processTaskId, terminal) {
      if (!processTaskId) return;
      const { tasks, setTaskAssigning } = get();
      const taskAssigning = [...tasks[taskId].taskAssigning];
      const taskAssigningIndex = taskAssigning.findIndex((task) =>
        task.tasks.find((task) => task.id === processTaskId)
      );
      if (taskAssigningIndex !== -1) {
        const taskIndex = taskAssigning[taskAssigningIndex].tasks.findIndex(
          (task) => task.id === processTaskId
        );
        taskAssigning[taskAssigningIndex].tasks[taskIndex].terminal ??= [];
        taskAssigning[taskAssigningIndex].tasks[taskIndex].terminal?.push(
          terminal
        );
        console.log(
          taskAssigning[taskAssigningIndex].tasks[taskIndex].terminal
        );
        setTaskAssigning(taskId, taskAssigning);
      }
    },
    setActiveAsk(taskId, agentName, question) {
      const previousAgent = get().tasks[taskId]?.activeAsk || '';
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            activeAsk: agentName,
          },
        },
      }));
      if (previousAgent && previousAgent !== agentName) {
        clearAgentAttention(
          attentionPromptId(taskId, 'question', previousAgent)
        );
      }
      if (!agentName || !shouldAnnounceAttention(get().tasks[taskId])) {
        return;
      }
      requestAgentAttention({
        id: attentionPromptId(taskId, 'question', agentName),
        taskId,
        kind: 'question',
        title: `${agentName} needs your reply`,
        body:
          previewText(question) ||
          'The agent is waiting for your answer to continue.',
      });
    },
    setProgressValue(taskId: string, progressValue: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            progressValue,
          },
        },
      }));
    },
    setIsPending(taskId: string, isPending: boolean) {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              isPending,
            },
          },
        };
      });
    },
    setActiveWorkspace(taskId: string, activeWorkspace: string) {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              activeWorkspace,
            },
          },
        };
      });
    },
    setActiveAgent(taskId: string, agent_id: string) {
      console.log('setActiveAgent', taskId, agent_id);

      set((state) => {
        if (!state.tasks[taskId]) return state;
        if (state.tasks[taskId]?.activeAgent === agent_id) {
          return state;
        }
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              activeAgent: agent_id,
            },
          },
        };
      });
    },
    setHasMessages(taskId: string, hasMessages: boolean) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            hasMessages,
          },
        },
      }));
    },
    setHasAddWorker(taskId: string, hasAddWorker: boolean) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            hasAddWorker,
          },
        },
      }));
    },
    addFileList(taskId, processTaskId, fileInfo) {
      const { tasks, setTaskAssigning } = get();
      const taskAssigning = [...tasks[taskId].taskAssigning];
      let agentId = '';
      const taskAssigningIndex = taskAssigning.findIndex((agent) => {
        const hasTask = agent.tasks.find((task) => task.id === processTaskId);
        if (hasTask) {
          agentId = agent.agent_id;
        }
        return hasTask;
      });
      if (taskAssigningIndex !== -1) {
        const taskIndex = taskAssigning[taskAssigningIndex].tasks.findIndex(
          (task) => task.id === processTaskId
        );
        if (taskIndex !== -1) {
          taskAssigning[taskAssigningIndex].tasks[taskIndex].fileList ??= [];
          taskAssigning[taskAssigningIndex].tasks[taskIndex].fileList?.push({
            ...fileInfo,
            agent_id: agentId,
            task_id: processTaskId,
          });
          setTaskAssigning(taskId, taskAssigning);
        }
      }
    },
    setFileList(taskId, processTaskId, fileList: FileInfo[]) {
      const { tasks, setTaskAssigning } = get();
      const taskAssigning = [...tasks[taskId].taskAssigning];

      const taskAssigningIndex = taskAssigning.findIndex((task) =>
        task.tasks.find((task) => task.id === processTaskId)
      );
      const taskIndex = taskAssigning[taskAssigningIndex].tasks.findIndex(
        (task) => task.id === processTaskId
      );
      if (taskAssigningIndex !== -1) {
        taskAssigning[taskAssigningIndex].tasks[taskIndex].fileList = [
          ...fileList,
        ];
        setTaskAssigning(taskId, taskAssigning);
      }
    },
    updateTaskInfo(index: number, content: string) {
      const { tasks, activeTaskId, setTaskInfo } = get();
      if (!activeTaskId) return;
      const targetTaskInfo = tasks[activeTaskId].taskInfo.map((item, i) =>
        i === index ? { ...item, content } : item
      );
      setTaskInfo(activeTaskId, targetTaskInfo);
    },
    saveTaskInfo() {
      const { tasks, activeTaskId } = get();
      if (!activeTaskId) return;
      persistSubtaskEdits(tasks[activeTaskId].taskInfo);
    },
    deleteTaskInfo(index: number) {
      const { tasks, activeTaskId, setTaskInfo } = get();
      if (!activeTaskId) return;
      const targetTaskInfo = [...tasks[activeTaskId].taskInfo];
      targetTaskInfo.splice(index, 1);
      setTaskInfo(activeTaskId, targetTaskInfo);
    },
    getLastUserMessage() {
      const { activeTaskId, tasks } = get();
      if (!activeTaskId) return null;
      return (
        tasks[activeTaskId]?.messages.findLast(
          (message: Message) => message.role === 'user'
        ) || null
      );
    },
    setTaskTime(taskId: string, taskTime: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            taskTime,
          },
        },
      }));
    },
    setNuwFileNum(taskId: string, nuwFileNum: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            nuwFileNum,
          },
        },
      }));
    },
    setType(taskId: string, type: string) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            type,
          },
        },
      }));
    },
    setDelayTime(taskId: string, delayTime: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            delayTime,
          },
        },
      }));
    },
    setElapsed(taskId: string, elapsed: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            elapsed,
          },
        },
      }));
    },
    getFormattedTaskTime(taskId: string) {
      const { tasks } = get();
      if (!taskId || !tasks[taskId]) return 'N/A';

      const task = tasks[taskId];
      let taskTime = task.taskTime;
      let elapsed = task.elapsed;
      let time = 0;
      // if task is running, compute current time
      if (taskTime !== 0) {
        const currentTime = Date.now();
        time = currentTime - taskTime + elapsed;
      } else {
        time = elapsed;
      }
      const hours = Math.floor(time / 3600000);
      const minutes = Math.floor((time % 3600000) / 60000);
      const seconds = Math.floor((time % 60000) / 1000);
      return `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    },
    addTokens(taskId: string, tokens: number) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            tokens: state.tasks[taskId].tokens + tokens,
          },
        },
      }));
    },
    setTokens(taskId: string, tokens: number) {
      // Idempotent seed (used when restoring the persisted cumulative from turn
      // hydration) — never lowers a live count that's already ahead.
      set((state) => {
        const task = state.tasks[taskId];
        if (!task || (task.tokens ?? 0) >= tokens) return state;
        return {
          ...state,
          tasks: { ...state.tasks, [taskId]: { ...task, tokens } },
        };
      });
    },
    getTokens(taskId: string) {
      const { tasks } = get();
      return tasks[taskId]?.tokens ?? 0;
    },
    setSelectedFile(taskId: string, selectedFile: FileInfo | null) {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              selectedFile: selectedFile,
            },
          },
        };
      });
    },
    setSnapshots(taskId: string, snapshots: any[]) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            snapshots,
          },
        },
      }));
    },
    setSnapshotsTemp(taskId: string, snapshot: any) {
      set((state) => {
        const oldList = state.tasks[taskId]?.snapshotsTemp || [];
        if (oldList.find((item) => item.browser_url === snapshot.browser_url)) {
          return state;
        }
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              snapshotsTemp: [...state.tasks[taskId].snapshotsTemp, snapshot],
            },
          },
        };
      });
    },
    setPlanDirty(taskId: string, dirty: boolean) {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            planDirty: dirty,
          },
        },
      }));
    },
    setAutoConfirmDeadline(taskId: string, deadline: number | null) {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              autoConfirmDeadline: deadline,
            },
          },
        };
      });
    },
    async savePlan(taskId: string) {
      const { tasks, setPlanDirty, setAutoConfirmDeadline } = get();
      const task = tasks[taskId];
      if (!task) return;
      try {
        await persistSubtaskEdits(task.taskInfo);
        setPlanDirty(taskId, false);
      } catch (err) {
        console.error('Failed to persist subtask edits:', err);
        return;
      }

      // After Save, restart the 30-second auto-confirm timer for predictable UX.
      const projectId = useProjectStore.getState().activeProjectId;
      const lastToSubTasks = task.messages.findLast(
        (m: Message) => m.step === AgentStep.TO_SUB_TASKS
      );
      if (
        !projectId ||
        !lastToSubTasks ||
        lastToSubTasks.isConfirm ||
        task.isTakeControl
      ) {
        return;
      }

      try {
        if (autoConfirmTimers[taskId]) {
          clearTimeout(autoConfirmTimers[taskId]);
          delete autoConfirmTimers[taskId];
        }
        setAutoConfirmDeadline(taskId, null);
      } catch (error) {
        console.warn('Error clearing auto-confirm timer in savePlan:', error);
      }

      setAutoConfirmDeadline(taskId, Date.now() + AUTO_CONFIRM_TIMEOUT_MS);
      autoConfirmTimers[taskId] = setTimeout(() => {
        try {
          const latestState = get();
          const latest = latestState.tasks[taskId];
          if (!latest) {
            delete autoConfirmTimers[taskId];
            return;
          }
          const message = latest.messages.findLast(
            (item: Message) => item.step === AgentStep.TO_SUB_TASKS
          );
          const isConfirm = message?.isConfirm || false;
          const isTakeControl = latest.isTakeControl;

          if (projectId && !isConfirm && !isTakeControl && !latest.planDirty) {
            latestState.handleConfirmTask(projectId, taskId);
          }
          latestState.setPlanDirty(taskId, false);
          latestState.setAutoConfirmDeadline(taskId, null);
          delete autoConfirmTimers[taskId];
        } catch (error) {
          console.error('Error in savePlan auto-confirm handler:', error);
          get().setAutoConfirmDeadline(taskId, null);
          delete autoConfirmTimers[taskId];
        }
      }, AUTO_CONFIRM_TIMEOUT_MS);
    },
    clearTasks: () => {
      const { create } = get();
      console.log('clearTasks');

      // Clean up all pending auto-confirm timers when clearing tasks
      try {
        Object.keys(autoConfirmTimers).forEach((taskId) => {
          try {
            if (autoConfirmTimers[taskId]) {
              clearTimeout(autoConfirmTimers[taskId]);
              delete autoConfirmTimers[taskId];
            }
          } catch (error) {
            console.warn(`Error clearing timer for task ${taskId}:`, error);
          }
        });
      } catch (error) {
        console.error('Error during timer cleanup in clearTasks:', error);
      }

      // Clean up all active SSE connections
      try {
        Object.keys(activeSSEControllers).forEach((taskId) => {
          try {
            if (activeSSEControllers[taskId]) {
              activeSSEControllers[taskId].controller.abort();
              delete activeSSEControllers[taskId];
            }
          } catch (error) {
            console.warn(
              `Error aborting SSE connection for task ${taskId}:`,
              error
            );
          }
        });
      } catch (error) {
        console.error('Error during SSE cleanup in clearTasks:', error);
      }

      const restartPromise = getHostIpcRenderer()?.invoke?.('restart-backend');
      if (restartPromise) {
        restartPromise
          .then((res: unknown) => {
            console.log('restart-backend', res);
          })
          .catch((error: unknown) => {
            console.error('Error in clearTasks cleanup:', error);
          });
      }

      // Immediately create new task to maintain UI responsiveness
      const newTaskId = create();
      set((state) => ({
        ...state,
        tasks: {
          [newTaskId]: {
            ...state.tasks[newTaskId],
          },
        },
      }));
    },
    setIsContextExceeded: (taskId, isContextExceeded) => {
      set((state) => ({
        ...state,
        tasks: {
          ...state.tasks,
          [taskId]: {
            ...state.tasks[taskId],
            isContextExceeded: isContextExceeded,
          },
        },
      }));
    },
    setLastRequestTokens(taskId: string, tokens: number) {
      // Only ever move this forward: request_usage events arrive per model
      // request, and a late/duplicate smaller value must not un-warn a
      // conversation that just crossed a threshold.
      set((state) => {
        const task = state.tasks[taskId];
        if (!task || tokens <= (task.lastRequestTokens ?? 0)) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              lastRequestTokens: tokens,
            },
          },
        };
      });
    },
    appendLiveReasoning: (taskId, delta) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task) {
          feDebug('appendLiveReasoning: TASK NOT IN THIS STORE', {
            taskId,
            knownTasks: Object.keys(state.tasks),
          });
          return state;
        }
        const next = (task.liveReasoning || '') + delta;
        feDebug('appendLiveReasoning: ok', {
          taskId,
          totalLen: next.length,
        });
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...task,
              liveReasoning: next,
            },
          },
        };
      });
    },
    clearLiveReasoning: (taskId) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task || !task.liveReasoning) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: { ...task, liveReasoning: '' },
          },
        };
      });
    },
    setAcknowledgement: (taskId, text) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: { ...task, acknowledgement: text },
          },
        };
      });
    },
    clearAcknowledgement: (taskId) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task || !task.acknowledgement) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: { ...task, acknowledgement: '' },
          },
        };
      });
    },
    setAcceptedAt: (taskId) => {
      set((state) => {
        const task = state.tasks[taskId];
        if (!task) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: { ...task, acceptedAtMs: Date.now() },
          },
        };
      });
    },
    setNextTaskId: (taskId) => {
      set((state) => ({
        ...state,
        nextTaskId: taskId,
      }));
    },
    setNextUserId: (taskId, nextUserId) => {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              nextUserId,
            },
          },
        };
      });
    },
    setStreamingDecomposeText: (taskId, text) => {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              streamingDecomposeText: text,
            },
          },
        };
      });
    },
    clearStreamingDecomposeText: (taskId) => {
      // Clear buffer and any pending timer
      delete streamingDecomposeTextBuffer[taskId];
      if (streamingDecomposeTextTimers[taskId]) {
        clearTimeout(streamingDecomposeTextTimers[taskId]);
        delete streamingDecomposeTextTimers[taskId];
      }

      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              streamingDecomposeText: '',
            },
          },
        };
      });
    },
    setExecutionId: (taskId, executionId) => {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              executionId,
            },
          },
        };
      });
    },
    setTaskSource: (taskId, source) => {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              source,
            },
          },
        };
      });
    },
    setNextExecutionId: (taskId, nextExecutionId) => {
      set((state) => {
        if (!state.tasks[taskId]) return state;
        return {
          ...state,
          tasks: {
            ...state.tasks,
            [taskId]: {
              ...state.tasks[taskId],
              nextExecutionId,
            },
          },
        };
      });
    },
  }));

const filterMessage = (message: AgentMessage) => {
  if (message.data.toolkit_name?.includes('Search ')) {
    message.data.toolkit_name = 'Search Toolkit';
  }
  if (message.data.method_name?.includes('search')) {
    message.data.method_name = 'search';
  }

  message.data.message = normalizeToolkitMessage(message.data.message);

  if (message.data.toolkit_name === 'Note Taking Toolkit') {
    message.data.message = message.data.message
      .replace(/content='/g, '')
      .replace(/', update=False/g, '')
      .replace(/', update=True/g, '');
  }
  if (message.data.method_name === 'scrape') {
    message.data.message = message.data.message
      .replace(/url='/g, '')
      .slice(0, -1);
  }
  return message;
};

export const useChatStore = chatStore;

/** Create a new chat store instance. Use this in non-React code (e.g. projectStore). */
export const createChatStoreInstance = chatStore;

export const getToolStore = () => chatStore().getState();

/** Returns true if any task has an active SSE connection. */
export function hasActiveSSEConnection(taskIds: string[]): boolean {
  return taskIds.some((taskId) => !!activeSSEControllers[taskId]);
}

/**
 * True when the given Project still has a *live* Brain stream registered.
 * Keyed by Project, not task id: a session's long-lived stream is opened once
 * and reused across follow-up turns that each get a fresh task id, so a task-id
 * lookup would miss a stream that is very much alive. A follow-up must open a
 * resume stream when this returns false, or it enqueues work into a queue no
 * consumer is draining (the "agent stopped responding" bug).
 */
export function hasLiveSessionStream(
  projectId: string | null | undefined
): boolean {
  if (!projectId) return false;
  return Object.values(activeSSEControllers).some(
    (connection) => connection.live && connection.projectId === projectId
  );
}

/**
 * Returns true when any run, in any Project, still has a live SSE
 * connection. Closing the window kills these streams and the backend
 * aborts the in-flight work, so the close guard must consider every
 * Project, not just the active one.
 */
export function hasAnyActiveRun(): boolean {
  return Object.values(activeSSEControllers).some(
    (connection) => connection.live
  );
}

/** Close SSE for given tasks (e.g. after completion, so triggers can start fresh). */
export function closeSSEConnectionsForTasks(taskIds: string[]): void {
  for (const taskId of taskIds) {
    if (activeSSEControllers[taskId]) {
      console.log(
        '[closeSSEConnectionsForTasks] Closing SSE for task:',
        taskId
      );
      try {
        activeSSEControllers[taskId].controller.abort();
      } catch (_e) {
        // Ignore if already aborted
      }
      delete activeSSEControllers[taskId];
    }
  }
}
