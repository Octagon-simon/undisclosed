# ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========
# Portions Copyright 2026 Simon Ugorji. All Rights Reserved.
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========

"""Local, embeddings-based tool selection ("tool RAG").

Function-calling is stateless: every tool's schema is re-sent on every LLM call.
With ~15 toolkits enabled plus a connected MCP catalog, that's easily 60-100+
tool schemas (tens of thousands of tokens) on EVERY step of EVERY turn. This
selector cuts that by exposing, per turn, only:

  * a small always-on CORE set (file / terminal / todo / memory / ask-human),
  * plus the top-K tools most semantically relevant to the user's message.

It reuses the same LOCAL MiniLM embeddings (chromadb's DefaultEmbeddingFunction)
already used by the memory layer — nothing leaves the machine, no extra heavy
deps. Degrades safely: if embeddings are unavailable or anything fails, it keeps
ALL tools (no capability loss, just no savings).
"""

import asyncio
import hashlib
import logging
import math
import re
from collections import OrderedDict
from typing import Any

from app.component.environment import env

logger = logging.getLogger("tool_rag")

# Toolkits ALWAYS exposed — the small primitives almost any task needs, named
# EXACTLY as `toolkit_name()` returns them. Bigger, situational capabilities
# (browser, MCP connectors, web-deploy, …) are NOT here: tool-RAG attaches them
# WHEN the message calls for them (atomic-toolkit pulls the whole toolkit so it's
# never a dead-end fragment).
#
# Exact names, not markers: MCP server keys are user-supplied, so a substring
# match on "file"/"search"/"message" makes `MCP:filesystem` or `MCP:web-search`
# permanently attached, which bypasses retrieval for the most common connectors.
_CORE_TOOLKITS: tuple[str, ...] = (
    "Human Toolkit",
    "File Toolkit",
    "Terminal Toolkit",
    "TodoToolkit",
    "Memory Toolkit",
    "Note Taking Toolkit",
    # Skills are user-attachable from the chatbox (a `#skill-name` pill); the
    # skill tools must ALWAYS be present so the agent can load an attached skill
    # this turn instead of the router filtering them out.
    "SkillToolkit",
    # Cached repo digest (understand_project) instead of blind-grepping a
    # project it already explored.
    "Project Context Toolkit",
    # Surgical tree-sitter lookups (find_symbol / find_references / context_at).
    "Code Query Toolkit",
    # Capped grep_search + list_dir, so the agent reaches for them instead of
    # spraying shell_exec greps to find code.
    "CodeSearchToolkit",
    "Search Toolkit",
    # Verification primitive: the prompt makes a coverage-gap plan mandatory
    # after test runs, so gating it behind RAG would strand the agent mid-check.
    "Test Runner Toolkit",
)


def _core_toolkit_names() -> tuple[str, ...]:
    return _CORE_TOOLKITS


def tool_rag_enabled() -> bool:
    """On by default; set UNDISCLOSED_TOOL_RAG=0 to disable."""
    return str(env("UNDISCLOSED_TOOL_RAG", "1")).strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }


def _default_top_k() -> int:
    try:
        return max(1, int(env("UNDISCLOSED_TOOL_RAG_TOPK", "12")))
    except (TypeError, ValueError):
        return 12


def _min_score() -> float:
    """Minimum cosine similarity for a tool (and its toolkit) to be attached.
    Weak/no-intent messages (e.g. "hii") score below this, so ONLY the core
    tools are exposed instead of ballooning to whole toolkits. The agent can
    still pull anything in on demand via `load_capability`. Tune with
    UNDISCLOSED_TOOL_RAG_MIN_SCORE.

    0.15 sits inside the measured recall plateau (harness: recall 1.00 from 0.05
    to 0.25, collapse at 0.30) and attaches ~17% fewer schema tokens than 0.10.
    """
    try:
        return float(env("UNDISCLOSED_TOOL_RAG_MIN_SCORE", "0.15"))
    except (TypeError, ValueError):
        return 0.15


def _max_per_toolkit() -> int:
    """Cap tools attached from a single toolkit during AUTOMATIC selection.
    Atomic loading of a huge MCP toolkit (30 tools, ~40K tokens of schemas) is
    re-sent every step — so the auto-pass takes only the most relevant N. Tune
    with UNDISCLOSED_TOOL_RAG_MAX_PER_TOOLKIT."""
    try:
        return max(1, int(env("UNDISCLOSED_TOOL_RAG_MAX_PER_TOOLKIT", "12")))
    except (TypeError, ValueError):
        return 12


def _max_per_toolkit_explicit() -> int:
    """Cap when the agent EXPLICITLY requests a toolkit via `load_capability`.
    Much higher than the auto cap: the whole point of the escape hatch is to pull
    in a capability that auto-selection missed (e.g. a connector's `search_*`
    tool), so re-applying the small query-ranked auto cap here would hand back the
    SAME partial set and leave the agent unable to reach the tool it asked for.
    Only a pathologically huge MCP hits this ceiling. Tune with
    UNDISCLOSED_TOOL_RAG_LOAD_CAP."""
    try:
        return max(1, int(env("UNDISCLOSED_TOOL_RAG_LOAD_CAP", "60")))
    except (TypeError, ValueError):
        return 60


def _toolkit_of(tool: Any) -> str:
    return str(getattr(tool, "_toolkit_name", "") or "")


def _tool_name(tool: Any) -> str:
    getter = getattr(tool, "get_function_name", None)
    if callable(getter):
        try:
            return str(getter())
        except Exception:
            pass
    return str(getattr(tool, "__name__", "") or "")


def _tool_text(tool: Any) -> str:
    name = _tool_name(tool)
    desc = ""
    getter = getattr(tool, "get_function_description", None)
    if callable(getter):
        try:
            desc = str(getter() or "")
        except Exception:
            desc = ""
    return f"{name}. {desc}".strip()


def _cap_key(name: Any) -> str:
    """Comparison key: lowercase alphanumerics, so matching is exact not substring."""
    return re.sub(r"[^a-z0-9]+", "", str(name or "").lower())


_CORE_TOOLKIT_KEYS: frozenset[str] = frozenset(
    _cap_key(name) for name in _CORE_TOOLKITS
)


def _capability_matches(wanted_key: str, toolkit_name: str) -> bool:
    """Exact match, plus a bare server name as an alias for `MCP:<server>`.

    Without the alias the router's natural "Asana" answer stops matching
    "MCP:Asana" and strict parsing makes routing worse than substring matching.
    """
    if not wanted_key:
        return False
    tk_key = _cap_key(toolkit_name)
    return wanted_key == tk_key or tk_key == f"mcp{wanted_key}"


def _is_core(tool: Any) -> bool:
    return _cap_key(_toolkit_of(tool)) in _CORE_TOOLKIT_KEYS


# A terse continuation ("yes", "do it", "and then?") carries no capability signal
# of its own: it refers to the turn before it. Routing it asks the model to guess
# with less context than the turn it continues, and pays a full model round trip
# to do it.
_TERSE_WORDS: frozenset[str] = frozenset(
    {
        "yes", "yeah", "yea", "yep", "yup", "ok", "okay", "sure", "correct",
        "right", "no", "nope", "nah", "proceed", "continue", "go", "going",
        "ahead", "next", "keep", "on", "it", "that", "this", "those", "these",
        "them", "now", "then", "and", "also", "same", "again", "retry", "try",
        "run", "test", "tests", "the", "fix", "change", "update", "do",
        "please", "why", "how", "what", "really", "huh", "hmm", "hmmm",
        "wait", "thanks", "thank", "you", "cool", "great", "perfect", "nice",
        "good", "done", "awesome", "stop", "cancel", "skip", "abort", "lol",
        "hi", "hii", "hey", "hello", "yo", "there",
    }
)


def is_terse_followup(query: str, max_words: int = 4) -> bool:
    """True when the message only continues the previous turn.

    Every word has to be a continuation word, so a two-word topic switch like
    "check slack" still routes. Over-matching is the failure to avoid: a reused
    tool set can be pulled wider by `load_capability`, a skipped router call
    cannot be taken back.
    """
    text = (query or "").strip().lower()
    if not text:
        return True
    text = re.sub(r"[^a-z0-9\s?]+", " ", text)
    words = re.findall(r"[a-z0-9]+", text)
    if not words:
        return "?" in text
    if len(words) > max_words:
        return False
    return all(word in _TERSE_WORDS for word in words)


def _router_timeout() -> float:
    """Hard ceiling for the routing call.

    The router only NARROWS the tool set; past this deadline the embedding path
    (same recall on the fixture catalog) is a better trade than a later first
    token. Measured router calls ran 1.3-3.6 s.
    """
    try:
        return max(0.2, float(env("UNDISCLOSED_TOOL_ROUTER_TIMEOUT", "3.0")))
    except (TypeError, ValueError):
        return 3.0


def _cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na == 0.0 or nb == 0.0:
        return 0.0
    return dot / (na * nb)


# Embedding index lifecycle. "pending" is the only state that filters nothing
# but also attaches nothing: the catalog is unchanged until the index exists.
_EMBED_PENDING = "pending"
_EMBED_READY = "ready"
_EMBED_UNAVAILABLE = "unavailable"

# Hard ceiling on waiting for the index at selection time. Past it the turn runs
# on core tools + load_capability; the build keeps going for the next turn.
_INIT_WAIT_SECONDS = 20.0

# Tool catalogs repeat across agents (every new agent rebuilds the same set), so
# the vectors are cached process-wide. Key includes a hash of the embedded TEXTS
# and the chromadb version: a description edit or a chromadb upgrade would
# otherwise serve vectors from a different model.
_EMBED_CACHE: "OrderedDict[str, list[list[float]]]" = OrderedDict()
_EMBED_CACHE_MAX = 8


def _embed_cache_key(texts: list[str]) -> str:
    digest = hashlib.sha256("\x00".join(texts).encode("utf-8")).hexdigest()[:32]
    try:
        import chromadb

        version = str(getattr(chromadb, "__version__", "") or "")
    except Exception:
        version = ""
    return f"{version}:{digest}"


def _embed_cache_get(key: str) -> list[list[float]] | None:
    cached = _EMBED_CACHE.get(key)
    if cached is None:
        return None
    _EMBED_CACHE.move_to_end(key)
    return cached


def _embed_cache_put(key: str, vectors: list[list[float]]) -> None:
    _EMBED_CACHE[key] = vectors
    _EMBED_CACHE.move_to_end(key)
    while len(_EMBED_CACHE) > _EMBED_CACHE_MAX:
        _EMBED_CACHE.popitem(last=False)


class ToolRAGSelector:
    """Selects a per-turn subset of tools: core + top-K by semantic relevance."""

    def __init__(self, tools: list[Any], top_k: int | None = None):
        self.top_k = top_k if top_k is not None else _default_top_k()
        self._by_name: dict[str, Any] = {}
        self.core_names: set[str] = set()
        self._rag_names: list[str] = []
        # Toolkit of each retrievable tool + its sibling names, so selection can
        # be ATOMIC: exposing a fragment of a toolkit (e.g. browser_visit_page
        # without browser_type/click) makes the model conclude it "can't browse"
        # and give up. When any tool of a toolkit is relevant, expose them all.
        self._toolkit_of_name: dict[str, str] = {}
        self._rag_names_by_toolkit: dict[str, list[str]] = {}
        for tool in tools:
            name = _tool_name(tool)
            if not name:
                continue
            self._by_name[name] = tool
            if _is_core(tool):
                self.core_names.add(name)
            else:
                self._rag_names.append(name)
                tk = _toolkit_of(tool)
                self._toolkit_of_name[name] = tk
                if tk:
                    self._rag_names_by_toolkit.setdefault(tk, []).append(name)
        self._embedder: Any | None = None
        self._rag_embs: list[list[float]] | None = None
        #loading MiniLM and encoding the whole catalog costs seconds; doing it
        #here parked the event loop on the first turn of every agent, so the
        #index is built on demand (ensure_ready / start_warmup) instead
        self._embed_state: str = _EMBED_PENDING if self._rag_names else _EMBED_READY
        self._init_task: asyncio.Task | None = None
        #what the last turn exposed, so a terse follow-up can reuse it verbatim
        self.last_desired: set[str] = set()

    def embeddings_ready(self) -> bool:
        return self._embed_state == _EMBED_READY and self._rag_embs is not None

    def start_warmup(self) -> None:
        """Start building the embedding index in a worker thread, without waiting.

        Call it a whole model round trip before selection needs the index (agent
        build, or the top of a turn) so the encoding overlaps that wait.
        """
        if self._embed_state != _EMBED_PENDING or self._init_task is not None:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task = loop.create_task(asyncio.to_thread(self._init_embeddings))
        task.add_done_callback(
            lambda t: None if t.cancelled() else t.exception()
        )
        self._init_task = task

    async def ensure_ready(self) -> bool:
        """Await the embedding index (built off the event loop). True when usable.

        Idempotent and safe to call from every turn: a ready or permanently
        unavailable selector returns immediately.
        """
        if self._embed_state != _EMBED_PENDING:
            return self.embeddings_ready()
        self.start_warmup()
        if self._init_task is None:
            return False
        try:
            await asyncio.wait_for(
                asyncio.shield(self._init_task), timeout=_INIT_WAIT_SECONDS
            )
        except TimeoutError:
            logger.warning(
                "Tool-RAG embedding index still building after %.0fs; "
                "continuing without it",
                _INIT_WAIT_SECONDS,
            )
        except Exception:
            logger.warning("Tool-RAG embedding init failed", exc_info=True)
        return self.embeddings_ready()

    def _init_embeddings(self) -> None:
        """Build the index. Runs in a worker thread, never on the event loop."""
        if not self._rag_names:
            self._embed_state = _EMBED_READY
            return
        try:
            from chromadb.utils import embedding_functions

            texts = [_tool_text(self._by_name[n]) for n in self._rag_names]
            key = _embed_cache_key(texts)
            cached = _embed_cache_get(key)
            self._embedder = embedding_functions.DefaultEmbeddingFunction()
            if cached is not None:
                self._rag_embs = cached
                #cached vectors skip the batch encode that would otherwise load
                #the ONNX session, so probe here: the first query encode in
                #select_names must not pay the model load on the loop thread.
                #best-effort: a failed probe keeps the cached vectors usable
                try:
                    self._embedder(["warmup"])
                except Exception:
                    logger.debug("Tool-RAG warmup probe failed", exc_info=True)
            else:
                self._rag_embs = list(self._embedder(texts))
                _embed_cache_put(key, self._rag_embs)
            self._embed_state = _EMBED_READY
            logger.info(
                "Tool-RAG ready: %d core, %d retrievable tools%s",
                len(self.core_names),
                len(self._rag_names),
                " (cached vectors)" if cached is not None else "",
            )
        except Exception:
            # No embeddings -> keep all tools (no filtering).
            logger.warning(
                "Tool-RAG embeddings unavailable; keeping all tools",
                exc_info=True,
            )
            self._embedder = None
            self._rag_embs = None
            self._embed_state = _EMBED_UNAVAILABLE

    @property
    def total_tools(self) -> int:
        return len(self._by_name)

    def all_tools(self) -> list[Any]:
        return list(self._by_name.values())

    def get(self, name: str) -> Any | None:
        return self._by_name.get(name)

    def toolkit_of_name(self, name: str) -> str:
        """Toolkit tag of a known tool, core or retrievable ("" if unknown)."""
        tool = self._by_name.get(name)
        return _toolkit_of(tool) if tool is not None else ""

    def select_names(self, query: str) -> set[str]:
        """Names to expose for this turn: core + top-K relevant (or all on
        failure)."""
        selected = set(self.core_names)
        if not self._rag_names:
            return selected
        # Index still building: core only, instead of attaching the whole
        # catalog for the one turn before it is ready.
        if self._embed_state == _EMBED_PENDING:
            return selected
        if self._embedder is None or self._rag_embs is None:
            return selected | set(self._rag_names)
        q = (query or "").strip()
        if not q:
            return selected  # nothing to match on -> core only
        try:
            qv = list(self._embedder([q])[0])
            scored = sorted(
                (
                    (_cosine(qv, emb), name)
                    for emb, name in zip(self._rag_embs, self._rag_names)
                ),
                reverse=True,
            )
            threshold = _min_score()
            max_per = _max_per_toolkit()
            score_by_name = {name: s for s, name in scored}
            triggered: set[str] = set()
            for score, name in scored[: self.top_k]:
                # scored is sorted DESC — once below the relevance bar, stop, so
                # a no-intent message ("hii") exposes ONLY core instead of
                # ballooning to whole toolkits.
                if score < threshold:
                    break
                tk = self._toolkit_of_name.get(name)
                if tk:
                    triggered.add(tk)
                else:
                    selected.add(name)
            # Attach each triggered toolkit's MOST RELEVANT tools (capped), not
            # all — a full MCP toolkit is ~40K tokens of schemas re-sent per step.
            for tk in triggered:
                selected.update(self._top_names_for_toolkit(tk, score_by_name, max_per))
        except Exception:
            logger.warning(
                "Tool-RAG selection failed; keeping all tools", exc_info=True
            )
            return selected | set(self._rag_names)
        return selected

    def select_tools(self, query: str) -> list[Any]:
        names = self.select_names(query)
        return [self._by_name[n] for n in names if n in self._by_name]

    # --- on-demand capability loading (the `load_capability` meta-tool) ---

    def loadable_toolkits(self) -> dict[str, list[Any]]:
        """Non-core toolkits the agent can pull in on demand: name -> tools."""
        out: dict[str, list[Any]] = {}
        for name in self._rag_names:
            tk = self._toolkit_of_name.get(name)
            if tk:
                out.setdefault(tk, []).append(self._by_name[name])
        return out

    def capability_catalog(self) -> list[str]:
        """Loadable toolkit names, for the system prompt + meta-tool."""
        return sorted(self.loadable_toolkits().keys())

    def core_toolkit_names(self) -> list[str]:
        """Core toolkits present on this agent, for the router prompt."""
        names = {_toolkit_of(self._by_name[n]) for n in self.core_names}
        return sorted(name for name in names if name)

    def _score_names(self, query: str) -> dict[str, float]:
        """name -> cosine score for `query` ({} if no embedder/query)."""
        q = (query or "").strip()
        if self._embedder is None or self._rag_embs is None or not q:
            return {}
        try:
            qv = list(self._embedder([q])[0])
            return {
                name: _cosine(qv, emb)
                for emb, name in zip(self._rag_embs, self._rag_names)
            }
        except Exception:
            return {}

    def _top_names_for_toolkit(
        self, tk: str, score_by_name: dict[str, float], n: int
    ) -> list[str]:
        names = self._rag_names_by_toolkit.get(tk, [])
        if len(names) <= n:
            return list(names)
        return sorted(
            names, key=lambda x: score_by_name.get(x, 0.0), reverse=True
        )[:n]

    def tools_for_capabilities(
        self, names: list[str], query: str | None = None
    ) -> list[Any]:
        """Match requested capability names to toolkits and return their tools.

        This backs the `load_capability` escape hatch, so it returns the FULL
        requested toolkit (up to a high safety ceiling) — NOT the small,
        query-ranked auto cap. The agent only calls this when auto-selection
        missed the tool it needs (e.g. a connector's `search_*`), and capping by
        the same query here would hand back the same partial set (the exact bug
        that left the agent unable to reach Asana's `search_objects`)."""
        wanted = [key for key in (_cap_key(n) for n in (names or [])) if key]
        if not wanted:
            return []
        max_per = _max_per_toolkit_explicit()
        score_by_name = self._score_names(query) if query else {}
        result: list[Any] = []
        for tk, tools in self.loadable_toolkits().items():
            if not any(_capability_matches(w, tk) for w in wanted):
                continue
            if len(tools) > max_per:
                if score_by_name:
                    tools = sorted(
                        tools,
                        key=lambda t: score_by_name.get(_tool_name(t), 0.0),
                        reverse=True,
                    )[:max_per]
                else:
                    tools = tools[:max_per]
            result.extend(tools)
        return result

    def capability_catalog_detailed(self) -> str:
        """Compact catalog for the LLM router: toolkit name + a few tool names
        as a purpose hint. Deliberately NOT full schemas — that would re-add the
        token bloat we're avoiding."""
        lines: list[str] = []
        for tk, tools in sorted(self.loadable_toolkits().items()):
            sample = ", ".join(_tool_name(t) for t in tools[:6])
            lines.append(f"- {tk}: {sample}")
        return "\n".join(lines)


def _tool_owner_index(selector: "ToolRAGSelector") -> dict[str, str]:
    """Tool key -> toolkit, so a tool name in the reply names its toolkit."""
    return {
        _cap_key(_tool_name(tool)): _toolkit_of(tool)
        for tool in selector.all_tools()
    }


def _parse_router_reply(
    text: str,
    catalog: list[str],
    tool_owner: dict[str, str] | None = None,
) -> tuple[list[str], list[str]]:
    """(chosen, unmatched) from the router's comma-separated reply.

    Invented names come back in `unmatched` instead of folding into "none".
    `tool_owner` (tool key -> toolkit) lets a tool name stand for its toolkit,
    which is what the model answers with about half the time.
    """
    raw = (text or "").strip()
    if not raw or raw.strip(" .!").lower() == "none":
        return [], []
    chosen: list[str] = []
    unmatched: list[str] = []
    # "MCP:Asana: create_task" is one capability plus a tool: split a colon that
    # is followed by whitespace, not the one inside "MCP:Asana".
    for piece in re.split(r"[,;\n|]+|:\s+", raw):
        label = piece.strip(" \t-*•`\"'.")
        key = _cap_key(label)
        if not key or key == "none":
            continue
        match = next(
            (tk for tk in catalog if _capability_matches(key, tk)), None
        )
        if match is None and tool_owner:
            owner = tool_owner.get(key, "")
            if owner:
                # a core tool names a core toolkit: always attached, so it is
                # neither a pick to apply nor an invented name
                match = owner if owner in catalog else ""
        if match is None:
            unmatched.append(label)
        elif match and match not in chosen:
            chosen.append(match)
    return chosen, unmatched


def _router_task_message(
    question: str,
    context: str,
    listing: str,
    always_on: list[str],
) -> str:
    """The router's user turn.

    `always_on` names the toolkits attached every turn. Without it the router
    answers "what toolkit writes a file?" with a listed connector
    (`MCP:filesystem`) even though a built-in toolkit covers the task.
    """
    context_block = f"Recent context:\n{context}\n\n" if context else ""
    builtin_block = (
        "Already available on every turn, never name these:\n"
        f"{', '.join(always_on)}\n\n"
        if always_on
        else ""
    )
    return (
        f"Task:\n{question}\n\n"
        f"{context_block}"
        f"{builtin_block}"
        f"Available capabilities:\n{listing}\n\n"
        "Name a capability only when the task needs something the "
        "already-available toolkits do not provide. Otherwise reply "
        "'none'.\n\n"
        "Which capabilities are needed?"
    )


async def route_capabilities(
    question: str,
    selector: "ToolRAGSelector",
    model_backend: Any,
    context: str = "",
) -> list[str] | None:
    """Ask the LLM which capabilities (toolkits) a task needs, from a COMPACT
    catalog (names + sample tools, not schemas). Returns the chosen toolkit
    names, [] for none, or None on failure so the caller can fall back to
    embedding selection. Reuses the agent's own model (a throwaway, memory-
    isolated ChatAgent) — one small call in, a few names out.

    `context` is the turn's recent background. Without it a follow-up that is
    not terse ("what about the second file?") routes with no idea what it
    refers to.
    """
    q = (question or "").strip()
    ctx = (context or "").strip()
    catalog = selector.loadable_toolkits()
    if not q or not catalog:
        logger.info(
            "Capability router skipped (q=%s, catalog=%d, model=%s)",
            bool(q),
            len(catalog),
            model_backend is not None,
        )
        return []
    if model_backend is None:
        logger.warning("Capability router: no model_backend; using embeddings")
        return None
    try:
        from camel.agents import ChatAgent
        from camel.messages import BaseMessage

        router = ChatAgent(
            BaseMessage.make_assistant_message(
                role_name="ToolRouter",
                content=(
                    "You are a tool-capability router. Given a task and a list "
                    "of available capabilities, reply with ONLY the exact "
                    "capability names (as written) that the task will need, "
                    "comma-separated. If none are needed, reply exactly 'none'. "
                    "Do not explain. When the task is a follow-up, use the "
                    "recent context to work out what it refers to; answer for "
                    "the current task only."
                ),
            ),
            model=model_backend,
        )
        listing = selector.capability_catalog_detailed()
        response = await asyncio.wait_for(
            router.astep(
                _router_task_message(
                    q, ctx, listing, selector.core_toolkit_names()
                )
            ),
            timeout=_router_timeout(),
        )
        text = ""
        try:
            text = (response.msg.content or "").strip()
        except Exception:
            text = ""
        chosen, unmatched = _parse_router_reply(
            text, list(catalog), _tool_owner_index(selector)
        )
        logger.info(
            "Capability router: %s -> %s%s",
            q[:60],
            chosen or "none",
            f"; unmatched={unmatched}" if unmatched else "",
        )
        if not chosen and unmatched:
            # Invented names only: that is a router failure, not "none". Fall
            # back to embeddings instead of silently shipping core tools.
            logger.warning(
                "Capability router named no known capability (%s); "
                "falling back to embeddings",
                unmatched,
            )
            return None
        return chosen
    except TimeoutError:
        logger.warning(
            "Capability router exceeded %.1fs; using embeddings",
            _router_timeout(),
        )
        return None
    except Exception:
        logger.warning(
            "Capability router failed; falling back to embeddings",
            exc_info=True,
        )
        return None


def _apply_desired(
    agent: Any, selector: ToolRAGSelector, desired: set[str]
) -> None:
    """Add/remove ONLY selector-managed tools so the live agent's tool set
    equals `desired` (core + selected). Anything a toolkit added dynamically —
    including tools loaded via load_capability — is left untouched."""
    current = set(getattr(agent, "tool_dict", {}) or {})
    managed = set(selector._by_name)
    removed = sorted((current & managed) - desired)
    added = sorted(
        name
        for name in desired - current
        if selector.get(name) is not None
    )
    #the per-turn measurement: bad routing shows up as tools vanishing between
    #turns, so log what changed and not just the final size
    logger.info(
        "tool-rag reconcile: desired=%d before=%d added=%d removed=%d "
        "added_names=%s removed_names=%s",
        len(desired),
        len(current),
        len(added),
        len(removed),
        added[:12],
        removed[:12],
    )
    for name in removed:
        try:
            agent.remove_tool(name)
        except Exception:
            logger.debug("remove_tool failed for %s", name, exc_info=True)
    to_add = [selector.get(name) for name in added]
    if to_add:
        from app.utils.listen.toolkit_listen import tolerate_tool_kwargs

        agent.add_tools([tolerate_tool_kwargs(tool) for tool in to_add])
    selector.last_desired = set(desired)


def reconcile_agent_tools(agent: Any, selector: ToolRAGSelector, query: str) -> None:
    """Embedding path: expose core + threshold-matched tools for `query`.
    Best-effort — failures leave tools as-is. Synchronous: an index that is
    still building yields core tools, not a stalled turn."""
    try:
        _apply_desired(agent, selector, selector.select_names(query))
    except Exception:
        logger.warning("Tool-RAG reconcile failed; leaving tools", exc_info=True)


async def reconcile_agent_tools_async(
    agent: Any, selector: ToolRAGSelector, query: str
) -> None:
    """Embedding path that waits for the index first (built off the loop)."""
    try:
        await selector.ensure_ready()
    except Exception:
        logger.debug("Tool-RAG embedding wait failed", exc_info=True)
    reconcile_agent_tools(agent, selector, query)


async def reconcile_agent_tools_routed(
    agent: Any,
    selector: ToolRAGSelector,
    model_backend: Any,
    query: str,
    context: str = "",
) -> None:
    """Router path: let the LLM pick which capabilities the task needs (from a
    compact catalog), expose core + those. Falls back to the embedding path on
    any router failure. Best-effort — failures leave tools as-is.

    A terse follow-up skips the router entirely and reuses the previous turn's
    set: the message has no capability words to route on, and the router call is
    the most expensive part of an otherwise-warm turn (1.3-3.6 s measured)."""
    try:
        if is_terse_followup(query):
            if selector.last_desired:
                logger.info(
                    "tool-rag follow-up: router skipped, reusing %d tools "
                    "from the previous turn",
                    len(selector.last_desired),
                )
                _apply_desired(agent, selector, set(selector.last_desired))
                return
            logger.info(
                "tool-rag follow-up: router skipped, no previous selection"
            )
            reconcile_agent_tools(agent, selector, query)
            return
        # Build the index under the router call instead of before it.
        selector.start_warmup()
        routed = await route_capabilities(
            query, selector, model_backend, context=context
        )
        if routed is None:
            # embedding fallback needs the index itself, so wait for it here
            await reconcile_agent_tools_async(agent, selector, query)
            return
        desired = set(selector.core_names)
        for tool in selector.tools_for_capabilities(routed, query):
            name = _tool_name(tool)
            if name:
                desired.add(name)
        _apply_desired(agent, selector, desired)
    except Exception:
        logger.warning(
            "Routed reconcile failed; leaving tools", exc_info=True
        )


# --------------------------------------------------------------------------
# Reusable factory helpers (shared by single-agent + workforce workers)
# --------------------------------------------------------------------------

_LOADABLE_CAPS_TEMPLATE = (
    "\n\n<loadable_capabilities>\n"
    "These tool capabilities are NOT loaded by default. The moment a task "
    "needs one, call load_capability([...]) with the name(s) below, then use "
    "the tools it returns:\n{items}\n</loadable_capabilities>"
)


def workforce_tool_rag_enabled() -> bool:
    """Whether workforce WORKERS defer tools behind load_capability.

    Default OFF. Unlike the single agent (whose run_turn RE-SELECTS tools every
    turn), the workforce run loop has NO per-turn reconcile hook — so a worker is
    frozen at build time with only core tools + load_capability. When that
    catalog path fails (empty catalog / the model not driving load_capability),
    the worker is left with NO shell/file tools and gives up ("the only available
    action is load_capability"). Giving workers their full tool set is correct
    until a per-turn reconcile exists for the workforce loop. Set
    UNDISCLOSED_WORKFORCE_TOOL_RAG=1 to opt back in.
    """
    return str(env("UNDISCLOSED_WORKFORCE_TOOL_RAG", "0")).strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }


def prepare_tool_rag(
    tools: list[Any],
    system_message: str,
    *,
    enabled: bool = True,
) -> tuple[list[Any], str, "ToolRAGSelector | None"]:
    """Build a lean initial tool set for an agent + the loadable-capabilities
    prompt section. FAIL-SOFT: on any error (or when tool-RAG is disabled) it
    returns the tools + system_message unchanged and a None selector, so a
    caller can never end up WORSE than shipping every tool.

    ``enabled=False`` bypasses RAG for this caller (used by workforce workers,
    which have no per-turn reconcile — see workforce_tool_rag_enabled).

    Returns ``(initial_tools, system_message, selector)``.
    """
    if not enabled or not tool_rag_enabled():
        return tools, system_message, None
    try:
        selector = ToolRAGSelector(tools)
        if not selector.total_tools:
            return tools, system_message, None
        initial_tools = selector.select_tools("")
        catalog = selector.capability_catalog()
        if catalog:
            items = "\n".join(f"- {name}" for name in catalog)
            system_message = system_message + _LOADABLE_CAPS_TEMPLATE.format(
                items=items
            )
        logger.info(
            "Tool-RAG: agent starts with %d core tools (of %d)",
            len(initial_tools),
            selector.total_tools,
        )
        return initial_tools, system_message, selector
    except Exception:
        logger.warning("prepare_tool_rag failed; using all tools", exc_info=True)
        return tools, system_message, None


def attach_load_capability(
    agent: Any,
    selector: "ToolRAGSelector | None",
    question: str,
) -> None:
    """Stash the selector on the agent and wire the ``load_capability`` meta-tool
    so the agent can pull whole toolkits in mid-task. Best-effort / no-op when
    there's no selector."""
    if selector is None:
        return
    agent._tool_rag_selector = selector
    try:
        from camel.toolkits import FunctionTool

        _selector = selector
        _agent_ref = agent

        def load_capability(capabilities: list[str]) -> str:
            """Attach additional tool capabilities (toolkits) when the current
            task needs them and they are not already available.

            Args:
                capabilities: Names of the capabilities to load, taken from the
                    <loadable_capabilities> list in your context
                    (e.g. ["Browser Toolkit"]).

            Returns:
                A short status describing what was loaded.
            """
            from app.utils.listen.toolkit_listen import tolerate_tool_kwargs

            try:
                tools = _selector.tools_for_capabilities(capabilities, question)
                if not tools:
                    available = ", ".join(_selector.capability_catalog())
                    return (
                        f"No capability matched {capabilities}. "
                        f"Available: {available}"
                    )
                _agent_ref.add_tools(
                    [tolerate_tool_kwargs(tool) for tool in tools]
                )
                return (
                    f"Loaded {capabilities}. Their tools are now available — "
                    "call them on your next step."
                )
            except Exception as exc:  # noqa: BLE001
                return f"Failed to load {capabilities}: {exc}"

        from app.utils.listen.toolkit_listen import tolerate_tool_kwargs

        agent.add_tools(
            [tolerate_tool_kwargs(FunctionTool(load_capability))]
        )
    except Exception:
        logger.warning("load_capability meta-tool wiring failed", exc_info=True)
