# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""A non-terse follow-up must route with the context it refers to."""

import pytest

import app.agent.tool_rag as tr
from app.agent.tool_rag import (
    ToolRAGSelector,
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
        ]
    )


def _capture_router_prompt(monkeypatch) -> list[str]:
    import camel.agents

    prompts: list[str] = []

    class _Reply:
        msg = type("_Msg", (), {"content": "MCP:Asana"})()

    class _ChatAgent:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def astep(self, prompt: str):
            prompts.append(prompt)
            return _Reply()

    monkeypatch.setattr(camel.agents, "ChatAgent", _ChatAgent)
    return prompts


@pytest.mark.asyncio
async def test_router_prompt_carries_the_recent_context(monkeypatch):
    prompts = _capture_router_prompt(monkeypatch)

    chosen = await route_capabilities(
        "what about the second file?",
        _selector(),
        object(),
        context="user: screenshot the invoice\nassistant: saved invoice.png",
    )

    assert chosen == ["MCP:Asana"]
    assert "Recent context:" in prompts[0]
    assert "screenshot the invoice" in prompts[0]
    assert "what about the second file?" in prompts[0]


@pytest.mark.asyncio
async def test_router_prompt_has_no_context_block_when_empty(monkeypatch):
    prompts = _capture_router_prompt(monkeypatch)

    await route_capabilities("file this as a task", _selector(), object())

    assert "Recent context:" not in prompts[0]


@pytest.mark.asyncio
async def test_reconcile_forwards_the_context_to_the_router(monkeypatch):
    seen: list[str] = []

    async def _spy(question, selector, model_backend, context=""):
        seen.append(context)
        return ["MCP:Asana"]

    monkeypatch.setattr(tr, "route_capabilities", _spy)
    agent = _Agent([])

    await reconcile_agent_tools_routed(
        agent,
        _selector(),
        object(),
        "what about the second file?",
        context="user: open the invoice\nassistant: done",
    )

    assert seen == ["user: open the invoice\nassistant: done"]
    assert "create_task" in agent.tool_dict
    assert "grep_search" in agent.tool_dict


@pytest.mark.asyncio
async def test_terse_followup_still_skips_the_router_with_context(monkeypatch):
    called: list[str] = []

    async def _spy(question, selector, model_backend, context=""):
        called.append(question)
        return ["MCP:Asana"]

    monkeypatch.setattr(tr, "route_capabilities", _spy)
    selector = _selector()
    selector.last_desired = {"grep_search", "create_task"}
    agent = _Agent(["grep_search", "create_task"])

    await reconcile_agent_tools_routed(
        agent, selector, object(), "yes", context="user: open the invoice"
    )

    assert called == []
