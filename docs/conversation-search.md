# Deep search across conversations

Date: 2026-12-02
Scope: making the History panel's search box find a term that appears in a
message body, not only in the generated conversation title.

## 1. The problem

The panel filtered `navProjects` on `title`. A conversation whose title says
"Auth refactor" is invisible when you remember it as "the time we fixed the
token refresh loop". Other assistants search the transcript, so this had to
search message text.

The transcript is already on disk: `~/.undisclosed/turns/<chatId>/turn_*.json`,
with `userMessage.content` and `otherMessages[].content`. On this machine that
is 547 conversations, 5,424 turn files, 136 MB of JSON, 8,604 messages
(1.76 MB of user text, 7.3 MB of assistant text). Nothing else needs to be
invented: the data was there, there was just no index over it.

## 2. Options and why FTS5 won

| Option | Measured on the real store | Verdict |
| --- | --- | --- |
| Load every conversation into the panel and filter in the browser | 136 MB of JSON over HTTP, no incremental path | Rejected |
| Server scan per keystroke, no index | 0.5 s to parse all turn files, per query | Rejected |
| SQLite FTS5 index (stdlib `sqlite3`) | 0.9 s one-time build, 19.3 MB, 0.5-4 ms per query | **Chosen** |
| Trigram tokenizer for substring search | larger index, weak ranking, still no phrases | Only as a fallback (see below) |
| Vector / semantic search | MiniLM loads in 0.8 s and embeds ~35 ms per message, so ~5 min for 8.6k messages plus a model dependency | Deferred, see section 4 |

FTS5 is in the Python stdlib (`sqlite3` 3.54 here), needs no service, no model
download, and its index is a rebuildable cache. Deleting it costs one second,
never data.

### Tree-sitter does not help here

The brain already ships tree-sitter (`app/agent/toolkit/code_query_toolkit.py`),
but it parses **code structure**: definitions, callers, imports. Conversation
messages are prose and markdown, so there is no AST to query. Tree-sitter is
the right tool for "who calls `bar()`" in the workspace; it is the wrong tool
for "where did we discuss the sidebar flicker". Text search is.

### What the index looks like

`brain/app/service/conversation_search.py`, database at
`~/.undisclosed/search/messages.db`:

- `messages` is an FTS5 table with `chat_id`, `message_id`, `role`,
  `created_at`, `path` (all `UNINDEXED`) plus the searchable `body`.
  Tokenizer is `unicode61` with `tokenchars '_/.-'`, so `space_id`,
  `AgentPanelHistory` and `src/app.tsx` survive as single tokens.
- `indexed_files` stores `(mtime_ns, size)` per turn file. A query re-scans the
  directory (stat only), re-parses only changed files, and drops rows for
  deleted conversations. The scan is throttled to once every 1.5 s so typing
  does not stat 5,424 files per keystroke.

### Ranking

1. Coverage: how many of the query's terms appear anywhere in the conversation.
   A conversation containing "sidebar" and "flicker" beats one that says
   "sidebar" forty times.
2. Recency of the latest matching message.
3. Total hit count.

Prefix matching (`"side"*`) makes typing ahead useful. If a query matches no
token at all (for example `gentPanelHist`, a fragment of an identifier), a
`LIKE '%term%'` pass over the table handles it; that costs 3-15 ms.

The response is one entry per conversation with its best matching message,
plus `match_count`:

```json
{"query": "sidebar flicker", "results": [
  {"project_id": "1796...", "match_count": 3,
   "matches": [{"message_id": "...", "role": "assistant",
                "created_at": "2026-11-20T02:16:30.913Z",
                "snippet": "...the \\u0002sidebar\\u0003 flicker..."}]}
]}
```

Snippets wrap the matched term in `\u0002` / `\u0003`, so the client can bold
it without trusting HTML.

### Endpoint and scoping

`GET /api/v1/chat/search?q=...&space_id=...` in
`brain/app/controller/chat_platform_controller.py`. It reuses the same
space rules as `GET /chat/histories/grouped`: personal space sees everything,
a `folder_*` space sees only the conversations bound to it
(`_folder_conversation_ids_for_space`), any other space id sees nothing. The
SQLite work runs in `asyncio.to_thread`, so a 1 s cold build does not block the
event loop.

### Panel

`agent-ui/src/components/CodeAgentWorkspace/AgentPanelHistory.tsx` keeps the
instant local title filter and adds a debounced (250 ms) message search. While
a query is active it renders "Matching messages" (title, best snippet with the
term bolded, hit count) followed by title-only matches that have no message
hit. Clicking either opens the conversation through the same `handleSelect`
path the normal list uses.

## 3. Verification

- `brain/tests/app/controller/test_conversation_search.py`: 6 tests covering
  assistant-message hits, coverage ranking, substring fallback, deletion from
  the index, folder-space scoping through the endpoint, and empty queries.
- Real store, scratch database: first query 1.08 s (build + search), second
  query 4 ms, `space_id` 0.5 ms, substring fallback 15 ms.
- `npx tsc -p tsconfig.build.json --noEmit` clean, `npx eslint` on the changed
  files clean, `npm run build:agent-ui` builds and syncs the bundle.

## 4. Known limits

- **No jump to the matched message.** Clicking a result opens the conversation
  at the bottom; the transcript has no per-message anchors yet. Adding them
  means a `data-message-id` on the rendered message rows plus a scroll request
  in `ChatStore`.
- **Vector search is deferred, not dismissed.** The local embedder is real:
  `chromadb.utils.embedding_functions.DefaultEmbeddingFunction` (MiniLM, 384
  dims) is already used by the memory subsystem, the ONNX model is cached in
  `~/.cache/chroma`, it loads in 0.8 s and embeds 16 short texts in 0.56 s.
  Indexing all 8,604 messages is roughly five minutes of CPU on first run and
  adds a per-turn embed on write. For this corpus, lexical search answers the
  common queries in single-digit milliseconds, so semantic recall is a second
  layer, not a replacement. When it is worth doing, the hook point is
  `_messages_for_file` (one row per message) and a parallel Chroma collection
  keyed by `chat_id + message_id`; results would be merged after the FTS
  candidates, and only when lexical search returns nothing.
- **Assistant messages include tool narration**, so a match can land on a work
  log line rather than the final answer. That is still a correct hit, just a
  noisier one; filtering by `step` is the lever if it becomes annoying.
- Translations: the three new `layout.*` keys are English only; other locales
  fall back to English (`fallbackLng`, `i18n/index.ts:61`).
