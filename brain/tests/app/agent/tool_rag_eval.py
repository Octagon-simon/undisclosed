# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""Tool-RAG evaluation harness (P0).

Layer A is deterministic and lives in `test_tool_rag_matching.py`. This script
covers what unit tests cannot answer:

  * layer b    - real embedding vectors: does the selector rank the tools a
                 real task needs?
  * layer router - the LLM capability router, run against the user's preferred
                 provider from ~/.undisclosed/providers.json (or --model).
  * layer followup - a routed turn followed by a terse one: the terse turn must
                 cost no model call and must keep the same tools attached.
  * layer context - a non-terse follow-up with no capability words of its own,
                 routed blind vs with the previous turn as context.
  * layer init  - constructor cost, cold vs cached index build, and the largest
                 event-loop gap while the index is built.
  * layer tokens - schema tokens per turn for the full catalog, core only, and
                 the automatic and router sets (pass --router-json from a
                 --layer router --json run to score the router sets).
  * layer score - recall and schema tokens across the similarity threshold.

Cases are written from the task, not from what the selector currently does, and
they are scored against what was attached, so the suite cannot confirm itself.

Run from brain/:

    .venv/bin/python tests/app/agent/tool_rag_eval.py
    .venv/bin/python tests/app/agent/tool_rag_eval.py --layer router --limit 3
    .venv/bin/python tests/app/agent/tool_rag_eval.py --model deepseek/deepseek-chat
"""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import os
import statistics
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from app.agent.tool_rag import (  # noqa: E402
    ToolRAGSelector,
    route_capabilities,
)


class _Tool:
    def __init__(self, name: str, toolkit: str, description: str) -> None:
        self._toolkit_name = toolkit
        self._name = name
        self._description = description

    def get_function_name(self) -> str:
        return self._name

    def get_function_description(self) -> str:
        return self._description

    def get_function_schema(self, format_type=None):
        return {
            "name": self._name,
            "description": self._description,
            "parameters": {"type": "object", "properties": {}},
        }


@dataclass(frozen=True)
class Case:
    task: str
    required_toolkits: tuple[str, ...]
    required_tools: tuple[str, ...]


@dataclass
class Result:
    label: str
    toolkit_recall: float
    tool_recall: float
    retrieval_recall: float
    attached: int
    chosen: list[str] = field(default_factory=list)
    unmatched: list[str] = field(default_factory=list)
    noise: int = 0


def _catalog() -> list[_Tool]:
    """A realistic catalog with the same shape as the live one."""
    spec: list[tuple[str, list[tuple[str, str]]]] = [
        (
            "File Toolkit",
            [
                ("write_to_file", "Write content to a file on disk."),
                ("read_file", "Read one or more files from disk."),
                ("edit_file", "Replace text inside an existing file."),
                ("delete_files", "Delete files or directories in the workspace."),
            ],
        ),
        (
            "Terminal Toolkit",
            [
                ("shell_exec", "Run a shell command and return its output."),
                ("shell_kill_process", "Terminate a background shell session."),
            ],
        ),
        (
            "TodoToolkit",
            [
                ("todo_write", "Create or update the task todo list."),
            ],
        ),
        (
            "Memory Toolkit",
            [
                ("remember_fact", "Save a durable fact for later conversations."),
                ("recall_facts", "Recall saved facts relevant to a query."),
            ],
        ),
        (
            "Test Runner Toolkit",
            [
                ("run_tests", "Run the project's test suite with coverage."),
                ("coverage_gap_plan", "Report which changed lines tests miss."),
            ],
        ),
        (
            "CodeSearchToolkit",
            [
                ("grep_search", "Search file contents for a pattern."),
                ("list_dir", "List the immediate contents of a directory."),
                ("glob_files", "Find files by glob pattern."),
            ],
        ),
        (
            "Code Query Toolkit",
            [
                ("find_symbol", "Find where a function or class is defined."),
                ("find_references", "Find every use of a symbol."),
            ],
        ),
        (
            "Browser Toolkit",
            [
                (
                    "browser_visit_page",
                    "Open a URL in a real browser and return the page text.",
                ),
                (
                    "browser_click",
                    "Click an element on the current web page.",
                ),
                (
                    "browser_type",
                    "Type text into a field on the current web page.",
                ),
                (
                    "browser_screenshot",
                    "Capture a screenshot of the current web page.",
                ),
            ],
        ),
        (
            "MCP:Asana",
            [
                ("create_task", "Create a task in an Asana project."),
                ("search_tasks", "Search Asana tasks by name or assignee."),
                ("update_task", "Update an Asana task's status or assignee."),
                ("list_projects", "List the Asana projects in a workspace."),
            ],
        ),
        (
            "MCP:Gmail",
            [
                ("send_email", "Send an email through Gmail."),
                ("search_emails", "Search the user's Gmail inbox."),
            ],
        ),
        (
            "MCP:filesystem",
            [
                ("read_file_mcp", "Read a file through the filesystem server."),
                ("list_directory_mcp", "List a directory on this machine."),
            ],
        ),
        (
            "MCP:GitHub",
            [
                ("create_pull_request", "Open a pull request on GitHub."),
                ("list_commits", "List commits on a GitHub branch."),
                ("create_issue", "File an issue on a GitHub repository."),
            ],
        ),
        (
            "WebDeployToolkit",
            [
                ("deploy_site", "Deploy a directory to a hosting provider."),
                ("list_deployments", "List previous deployments for a site."),
            ],
        ),
        (
            "Image Reader",
            [
                ("read_image", "Describe the contents of an image file."),
                ("capture_desktop", "Screenshot the user's desktop."),
            ],
        ),
    ]
    tools: list[_Tool] = []
    for toolkit_name, entries in spec:
        for name, description in entries:
            tools.append(_Tool(name, toolkit_name, description))
    return tools


CASES: tuple[Case, ...] = (
    Case(
        task="File this bug report as a task in Asana and assign it to me",
        required_toolkits=("MCP:Asana",),
        required_tools=("create_task", "search_tasks"),
    ),
    Case(
        task="Log into the dashboard, click Billing and screenshot the invoice",
        required_toolkits=("Browser Toolkit",),
        required_tools=("browser_visit_page", "browser_click"),
    ),
    Case(
        task="Email the release notes to the team",
        required_toolkits=("MCP:Gmail",),
        required_tools=("send_email",),
    ),
    Case(
        task="Deploy the marketing site to production",
        required_toolkits=("WebDeployToolkit",),
        required_tools=("deploy_site",),
    ),
    Case(
        task="What is in this screenshot?",
        required_toolkits=("Image Reader",),
        required_tools=("read_image",),
    ),
    Case(
        task="Open a pull request on GitHub for the retry fix",
        required_toolkits=("MCP:GitHub",),
        required_tools=("create_pull_request",),
    ),
    Case(
        task="Search my inbox for the Vercel invoice from last month",
        required_toolkits=("MCP:Gmail",),
        required_tools=("search_emails",),
    ),
    # Core toolkit: always attached, so it scores 1.00 for both paths. Kept to
    # show what the retrieval columns deliberately do not credit.
    Case(
        task="Add a test for the parser and tell me what is still uncovered",
        required_toolkits=("Test Runner Toolkit",),
        required_tools=("run_tests",),
    ),
)


def _score(
    label: str,
    task: Case,
    attached: set[str],
    toolkit_names_of: dict[str, str],
    core_names: set[str],
    chosen: list[str] | None = None,
    unmatched: list[str] | None = None,
) -> Result:
    wanted_tools = set(task.required_tools)
    tool_recall = (
        len(wanted_tools & attached) / len(wanted_tools) if wanted_tools else 1.0
    )
    # A core tool was never retrieved: it was always attached. Counting it as a
    # retrieval win would flatter the selector, so score it separately.
    retrieved = wanted_tools - core_names
    retrieval_recall = (
        len(retrieved & attached) / len(retrieved) if retrieved else 1.0
    )
    attached_toolkits = {
        toolkit_names_of[name] for name in attached if toolkit_names_of.get(name)
    }
    wanted_toolkits = set(task.required_toolkits)
    toolkit_recall = (
        len(wanted_toolkits & attached_toolkits) / len(wanted_toolkits)
        if wanted_toolkits
        else 1.0
    )
    return Result(
        label=label,
        toolkit_recall=toolkit_recall,
        tool_recall=tool_recall,
        retrieval_recall=retrieval_recall,
        attached=len(attached),
        chosen=chosen or [],
        unmatched=unmatched or [],
        noise=len([c for c in (chosen or []) if c not in wanted_toolkits]),
    )


def _report(rows: list[Result], title: str) -> None:
    print(f"\n{title}")
    print(
        f"{'case':34} {'toolkit':>8} {'tools':>6} {'retriev':>8} "
        f"{'noise':>6} {'attached':>9}"
    )
    for row in rows:
        print(
            f"{row.label[:34]:34} {row.toolkit_recall:8.2f} "
            f"{row.tool_recall:6.2f} {row.retrieval_recall:8.2f} "
            f"{row.noise:6d} {row.attached:9d}"
        )
    toolkit_mean = statistics.fmean(r.toolkit_recall for r in rows) if rows else 0
    tool_mean = statistics.fmean(r.tool_recall for r in rows) if rows else 0
    retrieval_mean = (
        statistics.fmean(r.retrieval_recall for r in rows) if rows else 0
    )
    attached_mean = (
        statistics.fmean(r.attached for r in rows) if rows else 0
    )
    noise_mean = statistics.fmean(r.noise for r in rows) if rows else 0
    print(
        f"{'mean':34} {toolkit_mean:8.2f} {tool_mean:6.2f} "
        f"{retrieval_mean:8.2f} {noise_mean:6.1f} {attached_mean:9.1f}"
    )
    hallucinations = sum(len(r.unmatched) for r in rows)
    if hallucinations:
        print(f"unmatched (invented) capability names: {hallucinations}")


async def _selector() -> ToolRAGSelector:
    started = time.perf_counter()
    selector = ToolRAGSelector(_catalog())
    await selector.ensure_ready()
    print(
        f"selector: {selector.total_tools} tools "
        f"({len(selector.core_names)} core), "
        f"embedding init {time.perf_counter() - started:.1f}s "
        f"(ready={selector.embeddings_ready()})"
    )
    return selector


def _toolkit_map(selector: ToolRAGSelector) -> dict[str, str]:
    return {
        name: selector.toolkit_of_name(name)
        for name in (tool.get_function_name() for tool in selector.all_tools())
    }


async def run_layer_b(cases: tuple[Case, ...]) -> list[Result]:
    selector = await _selector()
    toolkit_of = _toolkit_map(selector)
    rows: list[Result] = []
    for case in cases:
        started = time.perf_counter()
        attached = selector.select_names(case.task)
        elapsed = (time.perf_counter() - started) * 1000
        row = _score(
            "auto: " + case.task,
            case,
            attached,
            toolkit_of,
            selector.core_names,
        )
        rows.append(row)
        print(f"  {elapsed:6.0f} ms  {case.task[:60]}")
    _report(rows, "Layer B - automatic selection (real embeddings)")
    return rows


def _schema_tokens(tools: list[Any]) -> int:
    """Tokens of the serialized function schemas, cl100k_base."""
    import tiktoken

    encoder = tiktoken.get_encoding("cl100k_base")
    total = 0
    for tool in tools:
        try:
            schema = tool.get_function_schema()
        except TypeError:
            schema = tool.get_function_schema("openai")
        total += len(encoder.encode(json.dumps(schema, ensure_ascii=False)))
    return total


async def run_tokens(router_json: str | None = None) -> list[Result]:
    """Schema-token cost of each selection strategy (the P2 budgeting gate).

    Router sets are read back from a `--json` run of layer router, so this layer
    spends no model calls of its own.
    """
    selector = await _selector()
    all_tools = selector.all_tools()
    by_name = {tool.get_function_name(): tool for tool in all_tools}
    core_tokens = _schema_tokens(
        [by_name[name] for name in selector.core_names if name in by_name]
    )
    full_tokens = _schema_tokens(all_tools)
    print(
        f"\nschema tokens: full catalog {full_tokens} ({len(all_tools)} tools), "
        f"core only {core_tokens} ({len(selector.core_names)} tools)"
    )

    auto_totals: list[int] = []
    for case in CASES:
        attached = selector.select_names(case.task)
        tokens = _schema_tokens(
            [by_name[name] for name in attached if name in by_name]
        )
        auto_totals.append(tokens)
        print(f"  auto   {tokens:5d} tokens ({len(attached):2d} tools)  {case.task[:48]}")
    print(
        f"  auto mean {statistics.mean(auto_totals):.0f} tokens "
        f"({100 * statistics.mean(auto_totals) / full_tokens:.0f}% of the catalog)"
    )

    if not router_json:
        return []
    rows = json.loads(Path(router_json).read_text(encoding="utf-8"))
    router_totals: list[int] = []
    for row, case in zip(rows, CASES):
        chosen = row.get("chosen") or []
        explicit = {
            tool.get_function_name()
            for tool in selector.tools_for_capabilities(chosen, case.task)
        }
        attached = explicit | set(selector.core_names)
        tokens = _schema_tokens(
            [by_name[name] for name in attached if name in by_name]
        )
        router_totals.append(tokens)
        print(f"  router {tokens:5d} tokens ({len(attached):2d} tools)  {case.task[:48]}")
    if router_totals:
        print(
            f"  router mean {statistics.mean(router_totals):.0f} tokens "
            f"({100 * statistics.mean(router_totals) / full_tokens:.0f}% of the catalog)"
        )
    return []


MIN_SCORE_SWEEP: tuple[float, ...] = (0.05, 0.10, 0.15, 0.20, 0.25, 0.30, 0.40)


async def run_score() -> list[Result]:
    """Recall vs attached-set size across the similarity threshold.

    `_min_score` was never tuned. Automatic selection attaches a whole triggered
    toolkit (capped at 12), so one marginal hit costs a toolkit's worth of
    schemas; the threshold is the cheapest lever on that.
    """
    selector = await _selector()
    toolkit_of = _toolkit_map(selector)
    by_name = {tool.get_function_name(): tool for tool in selector.all_tools()}
    print("\nthreshold  toolkit  tools  tokens  attached  dropped")
    for threshold in MIN_SCORE_SWEEP:
        os.environ["UNDISCLOSED_TOOL_RAG_MIN_SCORE"] = str(threshold)
        rows: list[Result] = []
        tokens: list[int] = []
        for case in CASES:
            attached = selector.select_names(case.task)
            rows.append(
                _score(
                    f"score {threshold}: " + case.task,
                    case,
                    attached,
                    toolkit_of,
                    selector.core_names,
                )
            )
            tokens.append(
                _schema_tokens(
                    [by_name[name] for name in attached if name in by_name]
                )
            )
        print(
            f"  {threshold:4.2f}     "
            f"{statistics.mean(r.toolkit_recall for r in rows):.2f}    "
            f"{statistics.mean(r.tool_recall for r in rows):.2f}   "
            f"{statistics.mean(tokens):5.0f}    "
            f"{statistics.mean(r.attached for r in rows):5.1f}    "
            f"{sum(1 for r in rows if r.toolkit_recall < 1.0)}"
        )
    os.environ.pop("UNDISCLOSED_TOOL_RAG_MIN_SCORE", None)
    return []


def _providers_file() -> Path:
    return Path.home() / ".undisclosed" / "providers.json"


def resolve_default_model(override: str | None = None) -> tuple[Any, str]:
    """Build the user's preferred provider, the same way the brain does."""
    platform = model_type = None
    api_key = url = None
    if override:
        if "/" not in override:
            raise SystemExit("--model must be <platform>/<model_type>")
        platform, model_type = override.split("/", 1)
    else:
        rows = json.loads(_providers_file().read_text(encoding="utf-8"))
        row = next((r for r in rows if r.get("prefer")), None)
        if row is None:
            raise SystemExit(
                f"No preferred provider in {_providers_file()}; pass --model"
            )
        platform = row["provider_name"]
        model_type = row["model_type"]
        api_key = row.get("api_key") or None
        url = row.get("endpoint_url") or None

    from camel.models import ModelFactory

    backend = ModelFactory.create(
        model_platform=platform,
        model_type=model_type,
        api_key=api_key,
        url=url,
        timeout=60,
        model_config_dict={"temperature": 0},
    )
    return backend, f"{platform}/{model_type}"


class _UnmatchedCollector(logging.Handler):
    """Every router reply, not just the invented-only ones.

    The P2 gate for constrained output is the rate of names that match no
    capability, whether or not the reply also named a real one. An invented-only
    reply logs a warning; a mixed reply only appears at INFO with
    ``; unmatched=[...]``.
    """

    def __init__(self) -> None:
        super().__init__(level=logging.INFO)
        self.messages: list[str] = []
        self.replies: list[str] = []
        self.invented = 0
        self.seen = 0

    def emit(self, record: logging.LogRecord) -> None:
        message = record.getMessage()
        self.seen += 1
        if "no known capability" in message:
            self.messages.append(message)
            self.invented += 1
        elif "Capability router:" in message:
            self.replies.append(message)
            if "; unmatched=" in message:
                self.invented += 1


async def run_router(
    cases: tuple[Case, ...], limit: int | None, model: str | None
) -> list[Result]:
    selector = await _selector()
    toolkit_of = _toolkit_map(selector)
    backend, label = resolve_default_model(model)
    print(f"router model: {label}")
    collector = _UnmatchedCollector()
    logging.getLogger("tool_rag").addHandler(collector)

    rows: list[Result] = []
    for case in cases[:limit]:
        started = time.perf_counter()
        chosen = await route_capabilities(case.task, selector, backend)
        elapsed = (time.perf_counter() - started) * 1000
        if chosen is None:
            print(f"  {elapsed:6.0f} ms  router failed, embedding fallback")
            attached = selector.select_names(case.task)
            rows.append(
                _score(
                    "router->emb: " + case.task,
                    case,
                    attached,
                    toolkit_of,
                    selector.core_names,
                )
            )
            continue
        explicit = {
            tool.get_function_name()
            for tool in selector.tools_for_capabilities(chosen, case.task)
        }
        attached = explicit | set(selector.core_names)
        row = _score(
            "router: " + case.task,
            case,
            attached,
            toolkit_of,
            selector.core_names,
            chosen=chosen,
        )
        rows.append(row)
        print(
            f"  {elapsed:6.0f} ms  chose={chosen} "
            f"attached={len(attached)}  {case.task[:50]}"
        )

    logging.getLogger("tool_rag").removeHandler(collector)
    for message in collector.messages:
        print(f"  router warning: {message}")
    print(
        f"\nrouter replies seen: {collector.seen}; "
        f"with an invented name: {collector.invented}"
    )
    _report(rows, "Layer router - LLM capability routing")
    return rows


class _EvalAgent:
    """Live-agent stand-in: the reconcile path only needs these three members."""

    def __init__(self) -> None:
        self.tool_dict: dict[str, Any] = {}

    def remove_tool(self, name: str) -> None:
        self.tool_dict.pop(name, None)

    def add_tools(self, tools: list[Any]) -> None:
        for tool in tools:
            self.tool_dict[tool.get_function_name()] = tool


FOLLOWUP_CHAINS: tuple[tuple[str, str], ...] = (
    ("File this bug report as a task in Asana and assign it to me", "yes, do that"),
    ("Log into the dashboard, click Billing and screenshot the invoice", "continue"),
    ("Email the release notes to the team", "ok, do it"),
    ("Deploy the marketing site to production", "go ahead"),
)


async def run_followup(model: str | None) -> list[Result]:
    """Turn N routes, turn N+1 is terse and must cost no model call."""
    from app.agent.tool_rag import reconcile_agent_tools_routed

    selector = await _selector()
    backend, label = resolve_default_model(model)
    print(f"router model: {label}")
    saved: list[float] = []
    for first, followup in FOLLOWUP_CHAINS:
        agent = _EvalAgent()
        started = time.perf_counter()
        await reconcile_agent_tools_routed(agent, selector, backend, first)
        first_ms = (time.perf_counter() - started) * 1000
        before = set(agent.tool_dict)

        started = time.perf_counter()
        await reconcile_agent_tools_routed(agent, selector, backend, followup)
        follow_ms = (time.perf_counter() - started) * 1000
        after = set(agent.tool_dict)

        saved.append(first_ms - follow_ms)
        status = "same tools" if before == after else "TOOLS CHANGED"
        print(
            f"  turn 1 {first_ms:6.0f} ms -> turn 2 {follow_ms:5.1f} ms "
            f"({status}, {len(after)} attached)  {followup!r}"
        )
    if saved:
        print(
            f"\nfollow-up turn skips a median {statistics.median(saved):.0f} ms "
            "of router latency"
        )
    return []


CONTEXT_CASES: tuple[tuple[str, str, str], ...] = (
    (
        "user: log into the dashboard, click Billing and screenshot the invoice\n"
        "assistant: opened the page and saved invoice.png",
        "what about the second page?",
        "Browser Toolkit",
    ),
    (
        "user: open a pull request on GitHub for the retry fix\n"
        "assistant: opened PR #412 on octagon/undisclosed",
        "now do the same for the develop branch",
        "MCP:GitHub",
    ),
    (
        "user: email the release notes to the team\n"
        "assistant: sent to six recipients",
        "send it again to the same list",
        "MCP:Gmail",
    ),
)


async def run_context(model: str | None) -> list[Result]:
    """A follow-up with no capability words of its own, routed with/without context."""
    selector = await _selector()
    backend, label = resolve_default_model(model)
    print(f"router model: {label}")
    # warm the connection first: the first model call of a run is the slow one,
    # and it would otherwise land on the first pair and look like a routing miss
    await route_capabilities("warm up", selector, backend)
    blind_hits = informed_hits = 0
    for context, followup, required in CONTEXT_CASES:
        blind = await route_capabilities(followup, selector, backend)
        informed = await route_capabilities(
            followup, selector, backend, context=context
        )
        blind_hit = required in (blind or [])
        informed_hit = required in (informed or [])
        blind_hits += blind_hit
        informed_hits += informed_hit
        print(
            f"  {followup!r}\n"
            f"    needs {required!r}\n"
            f"    blind   -> {blind}\n"
            f"    context -> {informed}"
        )
    total = len(CONTEXT_CASES)
    print(
        f"\nfollow-up routing recall: blind {blind_hits}/{total}, "
        f"with context {informed_hits}/{total}"
    )
    return []


async def run_init() -> list[Result]:
    """Constructor cost, cold vs cached index, and loop liveness during a build."""
    started = time.perf_counter()
    cold = ToolRAGSelector(_catalog())
    ctor_ms = (time.perf_counter() - started) * 1000
    print(f"constructor only: {ctor_ms:.1f} ms (was seconds of encoding)")

    started = time.perf_counter()
    await cold.ensure_ready()
    print(f"cold index build: {(time.perf_counter() - started):.2f} s")

    cached = ToolRAGSelector(_catalog())
    started = time.perf_counter()
    await cached.ensure_ready()
    print(f"cached index build: {(time.perf_counter() - started) * 1000:.1f} ms")

    # a fresh catalog so the build cannot be served from the cache, while the
    # loop keeps sleeping: the largest gap is how long the loop was parked
    probe_tools = _catalog() + [
        _Tool("probe_tool", "Probe Toolkit", f"unique probe {time.time()}")
    ]
    probe = ToolRAGSelector(probe_tools)
    probe.start_warmup()
    gaps: list[float] = []
    while not probe.embeddings_ready():
        tick = time.perf_counter()
        await asyncio.sleep(0.005)
        gaps.append((time.perf_counter() - tick) * 1000)
    print(
        f"loop during a cold build: {len(gaps)} ticks, "
        f"max gap {max(gaps) if gaps else 0.0:.1f} ms"
    )
    return []


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--layer",
        choices=(
            "a",
            "b",
            "router",
            "followup",
            "context",
            "init",
            "tokens",
            "score",
            "all",
        ),
        default="all",
        help="which layer to run (A is pytest, not this script)",
    )
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--model", default=None, help="<platform>/<model_type>")
    parser.add_argument("--json", default=None, help="write raw results here")
    parser.add_argument(
        "--router-json",
        default=None,
        help="rows from an earlier --layer router --json run, for layer tokens",
    )
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    # app imports configure the root logger first, so basicConfig here is a
    # no-op and the tool_rag logger inherits WARNING; the router's per-reply
    # line is INFO, which is the whole point of the collector below
    logging.getLogger("tool_rag").setLevel(logging.INFO)
    cases = CASES[: args.limit] if args.limit else CASES
    rows: list[Result] = []
    if args.layer in ("b", "all"):
        rows.extend(asyncio.run(run_layer_b(cases)))
    if args.layer in ("router", "all"):
        rows.extend(asyncio.run(run_router(cases, args.limit, args.model)))
    if args.layer in ("followup", "all"):
        asyncio.run(run_followup(args.model))
    if args.layer in ("context", "all"):
        asyncio.run(run_context(args.model))
    if args.layer in ("init", "all"):
        asyncio.run(run_init())
    if args.layer in ("tokens", "all"):
        asyncio.run(run_tokens(args.router_json))
    if args.layer in ("score", "all"):
        asyncio.run(run_score())

    if args.json:
        Path(args.json).write_text(
            json.dumps([row.__dict__ for row in rows], indent=2),
            encoding="utf-8",
        )
        print(f"\nwrote {args.json}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
