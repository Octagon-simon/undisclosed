# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""The router reads context without writing rules; the turn reads it once."""

from unittest.mock import MagicMock

import pytest

import app.service.single_agent_service as svc

pytestmark = pytest.mark.unit


def _lock() -> MagicMock:
    lock = MagicMock()
    lock.run_context = None  # disables the durable memory read
    lock.conversation_history = []
    return lock


def test_read_context_never_writes_rules(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(svc, "record_turn_rules", lambda lock, prompt: calls.append(prompt))

    assert svc._read_single_agent_context(_lock(), None, "always use ruff") == ""
    assert calls == []


def test_build_context_writes_rules(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(svc, "record_turn_rules", lambda lock, prompt: calls.append(prompt))

    svc._build_single_agent_context(_lock(), None, "always use ruff")
    assert calls == ["always use ruff"]


def test_prebuilt_context_is_not_rebuilt(monkeypatch):
    def _boom(*args, **kwargs):
        raise AssertionError("context was read twice in one turn")

    monkeypatch.setattr(svc, "_build_single_agent_context", _boom)

    prompt, background = svc._build_single_agent_prompt(
        _lock(), "what about the second file?", [], prebuilt_context="CTX"
    )

    assert prompt == "what about the second file?"
    assert background == "CTX"


def test_router_snippet_keeps_the_tail_of_a_long_context():
    context = "\n".join(f"line {i}" for i in range(500)) + "\nLATEST TURN"

    snippet = svc._router_context_snippet(context, max_chars=200)

    assert snippet.endswith("LATEST TURN")
    assert snippet.startswith("(earlier context truncated)")
    assert len(snippet) <= 200 + len("(earlier context truncated)\n")


def test_router_snippet_is_unchanged_when_short():
    assert svc._router_context_snippet("user: hi") == "user: hi"
    assert svc._router_context_snippet("") == ""
