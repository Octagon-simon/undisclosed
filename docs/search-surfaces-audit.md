# Search surfaces: audit and cleanup

Date: 2026-12-02
Scope: every "find an old chat" search surface in `agent-ui`, checked against the one
host we actually ship: the Theia desktop app (`apps/desktop` + `packages/undisclosed-agent`).

## 1. What the app actually renders

The Theia panel does not load the full `agent-ui` web app. `undisclosed-agent-widget.tsx`
injects `agent-embed.umd.js` (`BUNDLE_JS_PATH`, line 137) and calls `mountAgentPanel`, which
mounts **only** `src/agent-embed/AgentEmbedPanel.tsx`. That file is the whole reachable UI
tree: `ChatBox`, `AgentPanelHistory`, `AgentUsageStats`, and the managed screens.

Everything else in `agent-ui` (`App.tsx`, `routers/index.tsx`, `components/Layout`,
`pages/*`) belongs to the standalone web / Electron shell, which the Theia app never mounts.

Confirmed against the release pipeline, not just the imports: the root `dist` script runs
`dist:brain` + `dist:prepare` + `apps/desktop`, and `dist:prepare` runs
`npm run build:agent-ui`, which is `build:agent-embed` plus `sync:agent-bundle`. The agent-ui
`build` / `build:web` / `dist-electron` targets are never invoked by any root script. So the
web shell is not shipped: it is code left behind, and no user can reach the screens in it.

## 2. Reachability of each search surface

| Surface | Code | Rendered from | Reachable in the app? |
| --- | --- | --- | --- |
| History panel search | `CodeAgentWorkspace/AgentPanelHistory.tsx` (added) | `agent-embed/AgentEmbedPanel.tsx:331` | Yes, this is the panel behind the title-bar History button |
| Chat-history popover search | `HistorySidebar/index.tsx:451` -> `HistorySidebar/SearchInput.tsx` | `components/Layout/index.tsx:114` | No. `Layout` is imported only by `routers/index.tsx:21` (web/Electron shell) |
| Home hub search (spaces/projects/tasks/triggers) | `pages/Home/components/HomeHubToolbar.tsx:223` | `pages/Home/index.tsx:269` -> `/history` route -> `Layout` | No, same web/Electron shell |
| Global search dialog | `GlobalSearch/index.tsx` | `ProjectPageSidebar/index.tsx:340` | No, same web/Electron shell |
| Command-palette style history dialog | `Dialog/SearchHistoryDialog.tsx` | nothing | No. Zero importers anywhere |

Ordering before the audit: the panel the user opens had no search at all, while three other
search UIs existed in code nobody could reach from the app.

## 3. Changed in this pass

### Added: search in the Past conversations panel

`agent-ui/src/components/CodeAgentWorkspace/AgentPanelHistory.tsx`

- A `SearchInput` (`@/components/Dashboard/SearchInput`, default variant) sits under the
  `History` header and above the list, only when there is at least one conversation.
- Titles still filter instantly and locally on `navProjects`, case-insensitive, trimmed.
- Message bodies are searched through the brain: a debounced `GET /api/v1/chat/search`
  returns conversations whose user or assistant messages contain the query, each with its
  best snippet and a hit count. Results render as "Matching messages" with the term bolded,
  followed by "Matching titles" for title hits that have no message hit.
- Clicking a result opens it through the same `handleSelect` path the normal list uses.
- Zero matches renders `layout.search-no-results` instead of the "No conversations yet"
  empty state, so the two states stay distinguishable.
- Keys added: `layout.search-conversations`, `layout.searching`, `layout.search-message-matches`,
  `layout.search-title-matches` in `i18n/locales/en-us/layout.json`. Other locales fall back
  to English (`fallbackLng: English`, `i18n/index.ts:61`).

The index, ranking, endpoint, and the measurements behind choosing FTS5 over vector search
are in `docs/conversation-search.md`.

Verification: backend tests in `brain/tests/app/controller/test_conversation_search.py`,
`npx tsc -p tsconfig.build.json --noEmit` clean, `npx eslint` on the changed files clean,
`npm run build:agent-ui` builds and syncs the bundle the Theia panel loads.

### Removed: dead history search

- `agent-ui/src/components/Dialog/SearchHistoryDialog.tsx` (172 lines): no importer in any
  host.
- `agent-ui/src/components/Dashboard/GroupedHistoryView/*` (1,847 lines): only importer was
  that dialog, so it lost its last consumer. Still in git history if a page needs the grouped
  list again; the types it used come from `@/types/history`, which stays.

## 4. Cleanup backlog (not done here)

1. **The web/Electron shell is unshipped, now confirmed.** `routers/index.tsx` +
   `components/Layout` + `pages/*` are not built by any root script (see section 1).
   `HistorySidebar`, `HomeHub`, `GlobalSearch`, and the `/history` route all hang off them,
   so they are dead weight in the product, not a hidden feature. Removing them is a product
   decision, but there is no user-facing search to preserve there. Deleting them also removes
   `HistorySidebar/SearchInput.tsx`.
2. **`HistorySidebar/SearchInput.tsx` duplicates `Dashboard/SearchInput`.** Two input
   components, different props (`leadingIcon` vs `variant`), same job. If the sidebars go,
   this goes with them; if not, collapse it into `Dashboard/SearchInput`.
3. **Translate `layout.search-conversations`.** Added to `en-us` only; the other nine locale
   folders need the key.
4. **Empty state copy is hardcoded.** `AgentPanelHistory` still renders
   "No conversations yet. Start one with + New" as a literal string, unlike the search
   placeholder. Move it to `layout.*` when the copy pass happens.
5. **Jump to the matched message is done, with one gap.** Clicking a message hit now opens
   the conversation scrolled to that message and outlines it for a moment
   (`store/chatScrollStore.ts` request, `data-message-id` anchors on user and agent
   messages, `ProjectChatContainer` polls until the anchor renders). Message kinds that do
   not render through `AgentMessageCard` or the user bubble (plan cards, notices, approval
   outcomes) have no anchor, so a hit on one of those still opens at the bottom.
