# Copyright (c) 2026 Simon Ugorji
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

"""Tests for the Slack mirror of approval prompts: posting, parsing a reply,
and resolving the blocked tool call from that reply."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest

from app.service import slack_approval

pytestmark = pytest.mark.unit


@pytest.fixture(autouse=True)
def _clear_registry():
    slack_approval._pending.clear()
    yield
    slack_approval._pending.clear()


def _fake_client():
    client = MagicMock()
    client.chat_postMessage = AsyncMock()
    return client


def _thread_link(monkeypatch, channel_id="C1", thread_ts="1.1"):
    monkeypatch.setattr(
        "app.controller.trigger_controller.slack_thread_for_project",
        lambda project_id: {
            "channel_id": channel_id,
            "thread_ts": thread_ts,
        },
    )


class TestParseDecision:
    def test_approve_with_mention_and_id(self):
        assert slack_approval.parse_decision("<@U0BOT> approve 1a2b3c4d") == (
            "approved",
            "1a2b3c4d",
        )

    def test_deny_without_id(self):
        assert slack_approval.parse_decision("Deny") == ("denied", "")

    def test_plain_message_is_not_a_decision(self):
        assert (
            slack_approval.parse_decision("approved the plan already") is None
        )


class TestNotify:
    @pytest.mark.asyncio
    async def test_posts_into_linked_thread_and_registers(self, monkeypatch):
        _thread_link(monkeypatch)
        client = _fake_client()
        monkeypatch.setattr(slack_approval, "_bot_client", lambda: client)
        manager = MagicMock()

        await slack_approval.notify_slack_approval(
            approval_id="abc123",
            manager=manager,
            project_id="project_1",
            tool_name="git_push",
            detail="git push origin main",
            working_directory="/tmp/repo",
            timeout_s=300,
        )

        kwargs = client.chat_postMessage.await_args.kwargs
        assert kwargs["channel"] == "C1"
        assert kwargs["thread_ts"] == "1.1"
        assert "approve abc123" in kwargs["text"]
        assert slack_approval._pending["abc123"] == ("C1", "1.1", manager)

    @pytest.mark.asyncio
    async def test_unlinked_conversation_posts_nothing(self, monkeypatch):
        monkeypatch.setattr(
            "app.controller.trigger_controller.slack_thread_for_project",
            lambda project_id: None,
        )
        client = _fake_client()
        monkeypatch.setattr(slack_approval, "_bot_client", lambda: client)

        await slack_approval.notify_slack_approval(
            approval_id="abc123",
            manager=MagicMock(),
            project_id="project_1",
            tool_name="git_push",
        )

        client.chat_postMessage.assert_not_awaited()
        assert slack_approval._pending == {}


class TestHandleDecisionReply:
    @pytest.mark.asyncio
    async def test_matching_id_resolves_and_forgets(self, monkeypatch):
        manager = MagicMock()
        manager.resolve = MagicMock(return_value=True)
        slack_approval._pending["abc123"] = ("C1", "1.1", manager)
        monkeypatch.setattr(slack_approval, "_bot_client", lambda: None)

        handled = await slack_approval.handle_decision_reply(
            {
                "text": "<@U0BOT> approve abc123",
                "thread_ts": "1.1",
                "user": "U04",
            },
            channel_id="C1",
        )

        assert handled is True
        manager.resolve.assert_called_once_with(
            "abc123", "approved", decided_by="slack:U04"
        )
        assert slack_approval._pending == {}

    @pytest.mark.asyncio
    async def test_bare_decision_uses_the_only_pending_request(
        self, monkeypatch
    ):
        manager = MagicMock()
        manager.resolve = MagicMock(return_value=True)
        slack_approval._pending["abc123"] = ("C1", "1.1", manager)
        monkeypatch.setattr(slack_approval, "_bot_client", lambda: None)

        handled = await slack_approval.handle_decision_reply(
            {"text": "<@U0BOT> deny", "ts": "1.1", "user": "U04"},
            channel_id="C1",
        )

        assert handled is True
        manager.resolve.assert_called_once_with(
            "abc123", "denied", decided_by="slack:U04"
        )

    @pytest.mark.asyncio
    async def test_ambiguous_bare_decision_is_left_to_the_trigger(self):
        slack_approval._pending["aaa"] = ("C1", "1.1", MagicMock())
        slack_approval._pending["bbb"] = ("C1", "1.1", MagicMock())

        handled = await slack_approval.handle_decision_reply(
            {"text": "approve", "thread_ts": "1.1"}, channel_id="C1"
        )

        assert handled is False
        assert len(slack_approval._pending) == 2

    @pytest.mark.asyncio
    async def test_other_thread_does_not_resolve(self):
        manager = MagicMock()
        slack_approval._pending["abc123"] = ("C1", "2.2", manager)

        handled = await slack_approval.handle_decision_reply(
            {"text": "approve abc123", "thread_ts": "1.1"}, channel_id="C1"
        )

        assert handled is False
        manager.resolve.assert_not_called()
