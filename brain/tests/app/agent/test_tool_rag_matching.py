# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

import logging

import pytest

from app.agent.tool_rag import (
    ToolRAGSelector,
    _apply_desired,
    _core_toolkit_names,
    _is_core,
    _parse_router_reply,
    _tool_owner_index,
    route_capabilities,
)

pytestmark = pytest.mark.unit


class _FakeTool:
    def __init__(self, name: str, toolkit: str, description: str = "fake") -> None:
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


@pytest.fixture(autouse=True)
def _skip_embeddings(monkeypatch):
    monkeypatch.setattr(ToolRAGSelector, "_init_embeddings", lambda self: None)


async def _fake_backend(*args, **kwargs):  # pragma: no cover - never called
    raise AssertionError("model backend must not be used in unit tests")


def _catalog_selector() -> ToolRAGSelector:
    tools = [
        _FakeTool("grep_search", "CodeSearchToolkit"),
        _FakeTool("list_dir", "CodeSearchToolkit"),
        _FakeTool("create_task", "MCP:Asana"),
        _FakeTool("list_tasks", "MCP:Asana"),
        _FakeTool("send_email", "MCP:Gmail"),
        _FakeTool("web_search_mcp", "MCP:web-search"),
    ]
    return ToolRAGSelector(tools)


def test_test_runner_is_an_always_on_core_toolkit():
    assert "Test Runner Toolkit" in _core_toolkit_names()

    tools = [
        _FakeTool(name, "Test Runner Toolkit")
        for name in ("coverage_gap_plan", "run_tests", "read_test_skill")
    ]
    selector = ToolRAGSelector(tools)

    # Core, not retrievable: a coverage check must never need load_capability
    # or a query that happens to embed close to "coverage".
    assert selector.core_names == {
        "coverage_gap_plan",
        "run_tests",
        "read_test_skill",
    }
    assert selector.loadable_toolkits() == {}


def test_user_named_mcp_servers_are_never_core():
    core_markers = (
        "MCP:filesystem",
        "MCP:web-search",
        "MCP:notes",
        "MCP:MessageBroker",
    )
    for toolkit in core_markers:
        assert not _is_core(_FakeTool("x", toolkit)), toolkit

    assert _is_core(_FakeTool("write_to_file", "File Toolkit"))
    assert _is_core(_FakeTool("run_command", "Terminal Toolkit"))


def test_capability_matching_is_exact_not_substring():
    selector = _catalog_selector()

    # The loaded toolkits are exactly the non-core ones: core tools never enter
    # retrieval, so they are not addressable through load_capability either.
    assert set(selector.loadable_toolkits()) == {
        "MCP:Asana",
        "MCP:Gmail",
        "MCP:web-search",
    }

    # "search" used to match "MCP:web-search" because the matcher was a
    # bidirectional substring test.
    assert selector.tools_for_capabilities(["search"]) == []

    names = [
        t.get_function_name()
        for t in selector.tools_for_capabilities(["web-search"])
    ]
    assert names == ["web_search_mcp"]


def test_bare_mcp_is_not_a_wildcard():
    selector = _catalog_selector()
    assert selector.tools_for_capabilities(["mcp"]) == []


def test_bare_server_name_is_an_alias_for_its_mcp_capability():
    selector = _catalog_selector()

    for wanted in ("Asana", "asana", "MCP:Asana", "mcp asana"):
        names = {
            t.get_function_name()
            for t in selector.tools_for_capabilities([wanted])
        }
        assert names == {"create_task", "list_tasks"}, wanted


def test_router_reply_parses_exact_names_and_reports_invented_ones():
    catalog = ["MCP:Asana", "MCP:Gmail", "CodeSearchToolkit"]

    chosen, unmatched = _parse_router_reply(
        "Asana, MCP:Gmail", catalog
    )
    assert chosen == ["MCP:Asana", "MCP:Gmail"]
    assert unmatched == []

    assert _parse_router_reply("none", catalog) == ([], [])
    assert _parse_router_reply("", catalog) == ([], [])

    # A hallucinated name must not look like a deliberate "none".
    chosen, unmatched = _parse_router_reply("Notion, Asana", catalog)
    assert chosen == ["MCP:Asana"]
    assert unmatched == ["Notion"]

    chosen, unmatched = _parse_router_reply("- Notion", catalog)
    assert chosen == []
    assert unmatched == ["Notion"]


def test_router_reply_accepts_a_tool_name_for_its_toolkit():
    selector = _catalog_selector()
    catalog = ["MCP:Asana", "MCP:web-search"]

    # The model answers with tool names about half the time; that used to read
    # as "none" and silently drop the capability.
    chosen, unmatched = _parse_router_reply(
        "create_task, web_search_mcp",
        catalog,
        _tool_owner_index(selector),
    )
    assert chosen == ["MCP:Asana", "MCP:web-search"]
    assert unmatched == []

    chosen, unmatched = _parse_router_reply(
        "MCP:Asana: create_task",
        catalog,
        _tool_owner_index(selector),
    )
    assert chosen == ["MCP:Asana"]
    assert unmatched == []

    # A core tool is always attached: naming it is not a router failure and must
    # not trigger the embedding fallback.
    chosen, unmatched = _parse_router_reply(
        "grep_search", catalog, _tool_owner_index(selector)
    )
    assert chosen == []
    assert unmatched == []


class _Agent:
    def __init__(self, names: list[str]) -> None:
        self.tool_dict: dict[str, object] = {name: object() for name in names}

    def remove_tool(self, name: str) -> None:
        self.tool_dict.pop(name, None)

    def add_tools(self, tools) -> None:
        for tool in tools:
            self.tool_dict[tool.get_function_name()] = tool


def test_apply_desired_repairs_the_diff_and_logs_it(caplog):
    selector = _catalog_selector()
    agent = _Agent(["create_task", "send_email"])

    with caplog.at_level(logging.INFO, logger="tool_rag"):
        _apply_desired(agent, selector, {"create_task"})

    # send_email was routed out this turn; create_task stays attached.
    assert set(agent.tool_dict) == {"create_task"}
    assert "tool-rag reconcile: desired=1" in caplog.text
    assert "removed=1" in caplog.text


class _StubChatAgent:
    reply = "none"

    def __init__(self, *args, **kwargs) -> None:
        pass

    async def astep(self, prompt: str):
        content = _StubChatAgent.reply

        class _Msg:
            pass

        msg = _Msg()
        msg.content = content

        class _Resp:
            pass

        resp = _Resp()
        resp.msg = msg
        return resp


@pytest.mark.asyncio
async def test_router_falls_back_when_it_names_only_unknown_capabilities(
    monkeypatch,
):
    import camel.agents

    monkeypatch.setattr(camel.agents, "ChatAgent", _StubChatAgent)
    selector = _catalog_selector()

    _StubChatAgent.reply = "Notion"
    assert await route_capabilities("file a task", selector, object()) is None

    _StubChatAgent.reply = "none"
    assert await route_capabilities("hii", selector, object()) == []

    _StubChatAgent.reply = "Asana"
    assert await route_capabilities("file a task", selector, object()) == [
        "MCP:Asana"
    ]
