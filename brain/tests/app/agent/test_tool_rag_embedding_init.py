# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""The tool index must be built off the event loop, once, and cached."""

import asyncio
import threading
import time
from typing import Any

import pytest

import app.agent.tool_rag as tr
from app.agent.tool_rag import ToolRAGSelector, reconcile_agent_tools_async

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


class _Agent:
    def __init__(self) -> None:
        self.tool_dict: dict[str, object] = {}

    def remove_tool(self, name: str) -> None:
        self.tool_dict.pop(name, None)

    def add_tools(self, tools) -> None:
        for tool in tools:
            self.tool_dict[tool.get_function_name()] = tool


class _FakeEmbedder:
    """Two-axis embeddings: "asana" text on one axis, everything else on the other."""

    batches: list[int] = []
    fail = False

    def __init__(self, *args, **kwargs) -> None:
        pass

    def __call__(self, texts):
        if type(self).fail:
            raise RuntimeError("no model")
        type(self).batches.append(len(texts))
        return [
            [1.0, 0.0] if "asana" in str(t).lower() else [0.0, 1.0]
            for t in texts
        ]


@pytest.fixture(autouse=True)
def _isolated(monkeypatch):
    _FakeEmbedder.batches = []
    _FakeEmbedder.fail = False
    tr._EMBED_CACHE.clear()
    monkeypatch.setattr(
        "chromadb.utils.embedding_functions.DefaultEmbeddingFunction",
        _FakeEmbedder,
    )


def _tools() -> list[Any]:
    return [
        _FakeTool("create_task", "MCP:Asana", "create an asana task"),
        _FakeTool("list_tasks", "MCP:Asana", "list asana tasks"),
        _FakeTool("render_chart", "Chart Toolkit", "draw a chart"),
    ]


def test_constructor_does_no_embedding_work(monkeypatch):
    def _boom(self):
        raise AssertionError("embedding work belongs off the constructor")

    monkeypatch.setattr(ToolRAGSelector, "_init_embeddings", _boom)
    selector = ToolRAGSelector(_tools())

    assert not selector.embeddings_ready()
    # pending, so the turn runs on core tools rather than the whole catalog
    assert selector.select_names("create an asana task") == set(selector.core_names)


@pytest.mark.asyncio
async def test_ensure_ready_encodes_once_and_is_idempotent():
    selector = ToolRAGSelector(_tools())

    assert await selector.ensure_ready() is True
    assert await selector.ensure_ready() is True

    # one catalog encode; the 1-item model-load probe only runs on a cache hit
    assert _FakeEmbedder.batches == [3]
    assert selector.embeddings_ready()


@pytest.mark.asyncio
async def test_vectors_are_cached_across_selectors():
    first = ToolRAGSelector(_tools())
    await first.ensure_ready()

    second = ToolRAGSelector(_tools())
    await second.ensure_ready()

    # the catalog is not re-encoded: only the 1-item model-load probe runs
    assert [n for n in _FakeEmbedder.batches if n > 1] == [3]
    assert second.embeddings_ready()


@pytest.mark.asyncio
async def test_a_changed_catalog_rebuilds_the_index():
    await ToolRAGSelector(_tools()).ensure_ready()

    changed = _tools() + [_FakeTool("new_tool", "New Toolkit", "brand new")]
    await ToolRAGSelector(changed).ensure_ready()

    assert [n for n in _FakeEmbedder.batches if n > 1] == [3, 4]


@pytest.mark.asyncio
async def test_unavailable_embeddings_keep_every_tool():
    _FakeEmbedder.fail = True
    selector = ToolRAGSelector(_tools())

    assert await selector.ensure_ready() is False
    assert not selector.embeddings_ready()
    assert selector.select_names("anything") == set(selector.core_names) | {
        "create_task",
        "list_tasks",
        "render_chart",
    }


@pytest.mark.asyncio
async def test_init_never_parks_the_event_loop(monkeypatch):
    release = threading.Event()

    class _BlockingEmbedder(_FakeEmbedder):
        def __call__(self, texts):
            release.wait(2.0)
            return super().__call__(texts)

    monkeypatch.setattr(
        "chromadb.utils.embedding_functions.DefaultEmbeddingFunction",
        _BlockingEmbedder,
    )
    selector = ToolRAGSelector(_tools())
    selector.start_warmup()

    started = time.perf_counter()
    for _ in range(5):
        await asyncio.sleep(0.01)
    elapsed = time.perf_counter() - started

    assert elapsed < 0.5, "the loop was blocked by embedding init"
    assert not selector.embeddings_ready()

    release.set()
    assert await asyncio.wait_for(selector.ensure_ready(), 3.0) is True


@pytest.mark.asyncio
async def test_async_reconcile_selects_after_the_index_is_ready():
    selector = ToolRAGSelector(_tools())
    agent = _Agent()

    await reconcile_agent_tools_async(agent, selector, "create an asana task")

    assert "create_task" in agent.tool_dict
    assert "list_tasks" in agent.tool_dict
    assert "render_chart" not in agent.tool_dict
