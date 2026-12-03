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

/**
 * One-shot "open this conversation at that message" request from History
 * search. The history panel cannot reach the transcript, and the transcript
 * mounts only after the conversation hydrates, so the request waits here until
 * a mounted transcript finds the message and scrolls to it.
 */

import { create } from 'zustand';

interface MessageScrollTarget {
  projectId: string;
  messageId: string;
  /** bumps on every request so re-picking the same hit scrolls again */
  nonce: number;
}

interface MessageScrollState {
  target: MessageScrollTarget | null;
  request: (projectId: string, messageId: string) => void;
  clear: () => void;
}

export const useMessageScrollStore = create<MessageScrollState>((set) => ({
  target: null,
  request: (projectId, messageId) =>
    set((state) => ({
      target: {
        projectId,
        messageId,
        nonce: (state.target?.nonce ?? 0) + 1,
      },
    })),
  clear: () => set({ target: null }),
}));
