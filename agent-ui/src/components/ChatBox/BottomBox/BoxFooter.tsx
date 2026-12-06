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

import { ProjectModeToggle } from '@/components/Workspace/ProjectModeToggle';
import { useIsCompactWidth } from '@/hooks/useIsCompactWidth';
import type { SessionAgentType, SessionRunModeType } from '@/types/constants';
import { ModelSelect } from './ModelSelect';

/**
 * Below this footer width the agent and mode controls collapse to icon-only so
 * everything stays on a single row.
 */
const COMPACT_WIDTH_THRESHOLD = 520;

export interface BoxFooterProps {
  /** Who runs the task. */
  sessionAgent: SessionAgentType;
  onSessionAgentChange?: (agent: SessionAgentType) => void;
  /** How the next run works. */
  runMode: SessionRunModeType;
  onRunModeChange?: (mode: SessionRunModeType) => void;
  /** Project whose pinned model the model selector reads and writes. */
  projectId?: string | null;
  /**
   * Project-setup controls: interactive on the workspace composer only.
   * Once the project has started both controls render read-only.
   */
  interactive?: boolean;
  disabled?: boolean;
}

/**
 * BoxFooter — project-setup row under BoxMain in the BottomBox shell.
 * Left: agent and mode controls. Right: default/project-pinned model control.
 */
export function BoxFooter({
  sessionAgent,
  onSessionAgentChange,
  runMode,
  onRunModeChange,
  projectId,
  interactive = false,
  disabled = false,
}: BoxFooterProps) {
  const [footerRef, compact] = useIsCompactWidth<HTMLDivElement>(
    COMPACT_WIDTH_THRESHOLD
  );

  return (
    <div
      ref={footerRef}
      className="flex w-full items-center justify-between gap-2 px-3 py-1"
    >
      <div className="flex min-w-0 shrink items-center gap-1">
        <ProjectModeToggle
          agent={sessionAgent}
          runMode={runMode}
          onAgentChange={onSessionAgentChange}
          onRunModeChange={onRunModeChange}
          readOnly={!interactive}
          compact={compact}
          className="shrink-0"
        />
      </div>
      <div className="flex min-w-0 shrink items-center gap-1">
        <ModelSelect
          disabled={disabled}
          projectId={projectId}
          readOnly={!interactive && !projectId}
        />
      </div>
    </div>
  );
}
