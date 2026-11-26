# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""Terse follow-ups must not pay a router call that cannot see what they refer to."""

import logging

import pytest

import app.agent.tool_rag as tr
from app.agent.tool_rag import (
    ToolRAGSelector,
    _apply_desired,
    is_terse_followup,
    reconcile_agent_tools_routed,
    route_capabilities,
)

pytestmark = pytest.mark.unit


class _FakeTool:
    def __init__(self, name: str, toolkit: str) -> None:
        self._toolkit_name = toolkit
        self._name = name

    def get_function_name(self) -> str:
        return self._name

    def get_function_description(self) -> str:
        return "fake"

    def get_function_schema(self, format_type=None):
        return {
            "name": self._name,
            "description": "fake",
            "parameters": {"type": "object", "properties": {}},
        }


class _Agent:
    def __init__(self, names: list[str]) -> None:
        self.tool_dict: dict[str, object] = {name: object() for name in names}

    def remove_tool(self, name: str) -> None:
        self.tool_dict.pop(name, None)

    def add_tools(self, tools) -> None:
        for tool in tools:
            self.tool_dict[tool.get_function_name()] = tool


@pytest.fixture(autouse=True)
def _skip_embeddings(monkeypatch):
    monkeypatch.setattr(ToolRAGSelector, "_init_embeddings", lambda self: None)


def _selector() -> ToolRAGSelector:
    return ToolRAGSelector(
        [
            _FakeTool("grep_search", "CodeSearchToolkit"),
            _FakeTool("create_task", "MCP:Asana"),
            _FakeTool("list_tasks", "MCP:Asana"),
        ]
    )


@pytest.mark.parametrize(
    "text",
    [
        "yes",
        "  Yes.  ",
        "ok, do it",
        "proceed",
        "continue",
        "and then?",
        "keep going",
        "fix it",
        "run the tests",
        "try again",
        "?",
        "",
    ],
)
def test_terse_followups_are_recognised(text):
    assert is_terse_followup(text)


@pytest.mark.parametrize(
    "text",
    [
        "check slack",
        "open figma",
        "email the release notes to the team",
        "what about the other file?",
        "hmm, can you check what we had in this branch first",
        "sí",
    ],
)
def test_new_requests_are_not_treated_as_followups(text):
    assert not is_terse_followup(text)


def test_apply_desired_records_the_applied_set():
    selector = _selector()
    agent = _Agent(["grep_search"])
    _apply_desired(agent, selector, {"grep_search", "create_task"})
    assert selector.last_desired == {"grep_search", "create_task"}


@pytest.mark.asyncio
async def test_terse_followup_reuses_the_previous_set_without_the_router(
    monkeypatch, caplog
):
    routed: list[str] = []

    async def _spy(question, selector, model_backend, context=""):
        routed.append(question)
        return ["MCP:Asana"]

    monkeypatch.setattr(tr, "route_capabilities", _spy)
    selector = _selector()
    agent = _Agent(["grep_search", "create_task", "list_tasks"])
    _apply_desired(agent, selector, {"grep_search", "create_task"})

    with caplog.at_level(logging.INFO, logger="tool_rag"):
        await reconcile_agent_tools_routed(agent, selector, object(), "yes, do that")

    assert routed == []
    assert set(agent.tool_dict) == {"grep_search", "create_task"}
    assert "router skipped" in caplog.text
    assert "reusing 2 tools" in caplog.text


@pytest.mark.asyncio
async def test_terse_first_turn_uses_embeddings_not_the_router(monkeypatch):
    routed: list[str] = []

    async def _spy(question, selector, model_backend, context=""):
        routed.append(question)
        return ["MCP:Asana"]

    monkeypatch.setattr(tr, "route_capabilities", _spy)
    monkeypatch.setattr(
        ToolRAGSelector,
        "select_names",
        lambda self, query: set(self.core_names) | {"grep_search"},
    )
    selector = _selector()
    agent = _Agent([])

    await reconcile_agent_tools_routed(agent, selector, object(), "hii")

    assert routed == []
    assert set(agent.tool_dict) == {"grep_search"}


@pytest.mark.asyncio
async def test_a_real_request_still_routes(monkeypatch):
    routed: list[str] = []

    async def _spy(question, selector, model_backend, context=""):
        routed.append(question)
        return ["MCP:Asana"]

    monkeypatch.setattr(tr, "route_capabilities", _spy)
    selector = _selector()
    agent = _Agent([])

    await reconcile_agent_tools_routed(
        agent, selector, object(), "file this bug as a task in asana"
    )

    assert routed == ["file this bug as a task in asana"]
    assert "create_task" in agent.tool_dict


@pytest.mark.asyncio
async def test_router_deadline_falls_back_to_embeddings(monkeypatch):
    import asyncio

    import camel.agents

    class _SlowChatAgent:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def astep(self, prompt: str):
            await asyncio.sleep(5)

    monkeypatch.setattr(camel.agents, "ChatAgent", _SlowChatAgent)
    monkeypatch.setattr(tr, "_router_timeout", lambda: 0.05)

    assert await route_capabilities("file a task", _selector(), object()) is None
