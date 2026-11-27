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

"""Mirror approval prompts into Slack and resolve them from a reply.

The in-app card stays the primary surface. This adds a second one so a user who
is away from the machine can still decide: the request is posted into the Slack
thread the conversation already uses, and a reply of ``approve <id>`` /
``deny <id>`` wakes the blocked tool call.

The registry is in-process and short-lived by design: an entry exists only while
a tool call is blocked on the approval (bounded by the approval timeout).
"""

from __future__ import annotations

import logging
import re
from typing import Any

logger = logging.getLogger(__name__)

# approval_id -> (channel_id, thread_ts, approval manager)
_pending: dict[str, tuple[str, str, Any]] = {}

_MENTION_RE = re.compile(r"<@[^>]+>")
_DECISION_RE = re.compile(r"^(approve|deny)\b\s*(\S+)?")
_DECISIONS = {"approve": "approved", "deny": "denied"}


def _bot_client() -> Any | None:
    from app.component.environment import env

    token = (env("SLACK_BOT_TOKEN") or "").strip()
    if not token:
        return None
    from slack_sdk.web.async_client import AsyncWebClient

    return AsyncWebClient(token=token)


def _reply_target(project_id: str | None) -> tuple[str, str] | None:
    """Slack thread this conversation last posted in, if any."""
    if not project_id:
        return None
    from app.controller import trigger_controller

    link = trigger_controller.slack_thread_for_project(project_id)
    channel_id = (link or {}).get("channel_id")
    thread_ts = (link or {}).get("thread_ts")
    if not channel_id or not thread_ts:
        return None
    return str(channel_id), str(thread_ts)


def _prompt_text(
    approval_id: str,
    tool_name: str,
    detail: str,
    working_directory: str | None,
    timeout_s: float,
) -> str:
    lines = [f":lock: approval needed for *{tool_name}*"]
    if detail:
        lines.append(f"```{detail[:400]}```")
    if working_directory:
        lines.append(f"in `{working_directory}`")
    lines.append(f"expires in {int(timeout_s)}s")
    lines.append(
        f"reply `@undisclosed approve {approval_id}` "
        f"or `@undisclosed deny {approval_id}`"
    )
    return "\n".join(lines)


async def notify_slack_approval(
    *,
    approval_id: str,
    manager: Any,
    project_id: str | None,
    tool_name: str,
    detail: str = "",
    working_directory: str | None = None,
    timeout_s: float = 300.0,
) -> None:
    """Post the pending approval into the conversation's Slack thread."""
    try:
        target = _reply_target(project_id)
        if target is None:
            return
        client = _bot_client()
        if client is None:
            return
        channel_id, thread_ts = target
        # Register first: the user can reply before the post returns.
        _pending[approval_id] = (channel_id, thread_ts, manager)
        await client.chat_postMessage(
            channel=channel_id,
            thread_ts=thread_ts,
            text=_prompt_text(
                approval_id, tool_name, detail, working_directory, timeout_s
            ),
        )
    except Exception:
        _pending.pop(approval_id, None)
        logger.warning(
            "failed to post approval prompt to slack", exc_info=True
        )


def forget_slack_approval(approval_id: str) -> None:
    """Drop a settled approval so a late reply cannot resolve it again."""
    _pending.pop(approval_id, None)


def parse_decision(text: str) -> tuple[str, str] | None:
    """(decision, approval_id) from a reply body, or None if it is not one."""
    cleaned = _MENTION_RE.sub("", text or "").strip()
    match = _DECISION_RE.match(cleaned.lower())
    if not match:
        return None
    return _DECISIONS[match.group(1)], match.group(2) or ""


def _candidates(channel_id: str, thread_ts: str) -> list[str]:
    return [
        approval_id
        for approval_id, (channel, thread, _manager) in _pending.items()
        if channel == channel_id and thread == thread_ts
    ]


async def handle_decision_reply(
    event: dict[str, Any], *, channel_id: str | None
) -> bool:
    """Resolve a pending approval from an inbound Slack reply.

    Returns True when the message was a decision for a live approval, so the
    caller skips the normal trigger dispatch (a decision must not spawn a run).
    """
    if not channel_id:
        return False
    parsed = parse_decision(str(event.get("text") or ""))
    if parsed is None:
        return False
    decision, approval_id = parsed
    thread_ts = str(event.get("thread_ts") or event.get("ts") or "")
    candidates = _candidates(channel_id, thread_ts)
    if approval_id:
        if approval_id not in candidates:
            return False
    elif len(candidates) == 1:
        approval_id = candidates[0]
    else:
        return False

    _channel, _thread, manager = _pending[approval_id]
    decided_by = f"slack:{event.get('user') or 'unknown'}"
    if not manager.resolve(approval_id, decision, decided_by=decided_by):
        return False
    forget_slack_approval(approval_id)
    await _post_confirmation(channel_id, thread_ts, decision, decided_by)
    return True


async def _post_confirmation(
    channel_id: str, thread_ts: str, decision: str, decided_by: str
) -> None:
    if not thread_ts:
        return
    client = _bot_client()
    if client is None:
        return
    verb = "approved" if decision == "approved" else "denied"
    try:
        await client.chat_postMessage(
            channel=channel_id,
            thread_ts=thread_ts,
            text=f"{verb} from Slack ({decided_by}); the run is continuing.",
        )
    except Exception:
        logger.debug("failed to post approval confirmation", exc_info=True)


__all__ = [
    "forget_slack_approval",
    "handle_decision_reply",
    "notify_slack_approval",
    "parse_decision",
]
