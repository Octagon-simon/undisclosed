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

import { WORKFORCE_MODE_ENABLED } from '@/lib/featureFlags';
import {
  AgentStep,
  SessionAgent,
  SessionMode,
  SessionRunMode,
  type SessionAgentType,
  type SessionModeType,
  type SessionRunModeType,
} from '@/types/constants';

/**
 * Workforce is build-gated. Design mode ships unconditionally, so only
 * workforce collapses to the fallback when the flag is off.
 */
export function isSessionModeAvailable(mode: SessionModeType): boolean {
  return mode !== SessionMode.WORKFORCE || WORKFORCE_MODE_ENABLED;
}

/** Coerce a stored/requested mode into one this build can actually run. */
export function resolveSessionMode(
  mode: SessionModeType | null | undefined,
  fallback: SessionModeType = SessionMode.SINGLE_AGENT
): SessionModeType {
  if (!mode) return fallback;
  return isSessionModeAvailable(mode) ? mode : fallback;
}

export function isSessionAgentAvailable(agent: SessionAgentType): boolean {
  return agent !== SessionAgent.WORKFORCE || WORKFORCE_MODE_ENABLED;
}

/** Pick the agent to show, falling back to what the stored wire mode implies. */
export function resolveSessionAgent(
  agent: SessionAgentType | null | undefined,
  sessionMode?: SessionModeType | null
): SessionAgentType {
  if (agent === SessionAgent.SINGLE_AGENT) return agent;
  if (agent === SessionAgent.WORKFORCE) {
    return isSessionAgentAvailable(agent)
      ? agent
      : SessionAgent.SINGLE_AGENT;
  }
  return sessionMode === SessionMode.WORKFORCE && WORKFORCE_MODE_ENABLED
    ? SessionAgent.WORKFORCE
    : SessionAgent.SINGLE_AGENT;
}

/** Design is a step; every other stored value means a normal build run. */
export function resolveSessionRunMode(
  sessionMode: SessionModeType | null | undefined
): SessionRunModeType {
  return sessionMode === SessionMode.DESIGN
    ? SessionRunMode.DESIGN
    : SessionRunMode.IMPLEMENT;
}

/** Fold the two independent controls back into the single wire value. */
export function toSessionMode(
  agent: SessionAgentType,
  runMode: SessionRunModeType
): SessionModeType {
  if (runMode === SessionRunMode.DESIGN) return SessionMode.DESIGN;
  return agent === SessionAgent.WORKFORCE && WORKFORCE_MODE_ENABLED
    ? SessionMode.WORKFORCE
    : SessionMode.SINGLE_AGENT;
}

/**
 * Design sessions run one agent, so they share the single-agent visuals
 * (work log, nav lead, plan-phase checks) rather than the workforce ones.
 */
export function runsSingleAgent(
  mode: SessionModeType | null | undefined
): boolean {
  return mode === SessionMode.SINGLE_AGENT || mode === SessionMode.DESIGN;
}

type SessionModeAgent = {
  type?: string;
};

type SessionModeMessage = {
  step?: string;
  taskAssigning?: SessionModeAgent[];
};

type SessionModeTask = {
  sessionMode?: SessionModeType;
  taskAssigning?: SessionModeAgent[];
  taskInfo?: unknown[];
  taskRunning?: unknown[];
  messages?: SessionModeMessage[];
};

function hasSingleAgent(agents: SessionModeAgent[] | undefined) {
  return (agents ?? []).some((agent) => agent.type === 'single_agent');
}

function hasWorkforceAgent(agents: SessionModeAgent[] | undefined) {
  return (agents ?? []).some(
    (agent) => agent.type && agent.type !== 'single_agent'
  );
}

/**
 * Resolve a task's session mode from its data.
 *
 * Pass `fallback: null` to detect the "not yet determined" case — useful
 * while a project/session is still loading, so the UI can render a neutral
 * state instead of flashing the wrong mode (workforce → single-agent).
 */
export function inferSessionModeFromTask(
  task: SessionModeTask | null | undefined,
  fallback: SessionModeType | null = SessionMode.WORKFORCE
): SessionModeType | null {
  if (!task) return fallback;
  if (task.sessionMode) return task.sessionMode;

  if (hasSingleAgent(task.taskAssigning)) {
    return SessionMode.SINGLE_AGENT;
  }
  if (hasWorkforceAgent(task.taskAssigning)) {
    return SessionMode.WORKFORCE;
  }

  const messages = task.messages ?? [];
  if (
    messages.some(
      (message) =>
        message.step === AgentStep.TO_SUB_TASKS ||
        hasWorkforceAgent(message.taskAssigning)
    )
  ) {
    return SessionMode.WORKFORCE;
  }

  if ((task.taskInfo?.length ?? 0) > 0 || (task.taskRunning?.length ?? 0) > 0) {
    return SessionMode.WORKFORCE;
  }

  return fallback;
}
