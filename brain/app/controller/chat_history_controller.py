# ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========
# Portions Copyright 2026 Simon Ugorji. All Rights Reserved.
from __future__ import annotations

import asyncio
import json
import logging
import threading
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body

from app.component.environment import env

logger = logging.getLogger("chat_history_controller")
router = APIRouter()


@dataclass
class Message:
    id: str
    step: str | None
    content: str
    reasoning: str | None = None
    # Execution Summary rows for the turn, persisted with the END message so the
    # panel can re-render the summary after a reload (the live tool log is not
    # persisted). Stored opaquely: the route keeps the raw posted dict, so this
    # field is only here to document the shape.
    activities: list[dict] | None = None
    # Parsed verification receipts, persisted before the raw tool I/O is dropped.
    testRuns: list[dict] | None = None
    attaches: list[dict] = field(default_factory=list)
    fileList: list[dict] = field(default_factory=list)
    agent_name: str | None = None
    createdAt: str | None = None


@dataclass
class Turn:
    chatId: str
    queryId: str
    userMessage: dict | None = None
    otherMessages: list[dict] = field(default_factory=list)
    # Session mode ("workforce" | "single-agent") the conversation ran in, so a
    # reload can show the correct mode chip instead of defaulting. Persisted with
    # the user message; never cleared by later assistant appends.
    sessionMode: str | None = None
    # Token usage for this turn, summed into the conversation total on the usage
    # overview. Set when the turn completes; never lowered by later appends.
    tokens: int = 0
    # Size of the LATEST single model request for this conversation (input +
    # output tokens), reported by the Brain's `request_usage` events. Unlike
    # `tokens` (cumulative billed spend), this is the real context-window gauge,
    # and it only ever moves forward (a late/duplicate smaller value must not
    # un-warn a conversation that crossed a threshold). Persisted so the gauge
    # survives a reload instead of resetting to 0 and falling back to a coarse
    # transcript estimate.
    lastRequestTokens: int = 0


def _turns_root() -> Path:
    root = Path.home() / ".undisclosed" / "turns"
    # Allow override for tests
    override = env("UNDISCLOSED_TURNS_ROOT", "").strip()
    if override:
        root = Path(override).expanduser()
    root.mkdir(parents=True, exist_ok=True)
    return root


def _turn_path(chat_id: str, query_id: str) -> Path:
    safe_chat = str(chat_id).replace("/", "_")
    safe_query = str(query_id).replace("/", "_")
    return _turns_root() / safe_chat / f"turn_{safe_query}.json"


def _atomic_write_json(path: Path, payload: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def _read_json(path: Path) -> Any | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


def _load_turn(chat_id: str, query_id: str) -> Turn:
    p = _turn_path(chat_id, query_id)
    data = _read_json(p) or {}
    turn = Turn(chatId=chat_id, queryId=query_id)
    turn.userMessage = data.get("userMessage")
    turn.otherMessages = list(data.get("otherMessages") or [])
    turn.sessionMode = data.get("sessionMode")
    turn.tokens = int(data.get("tokens") or 0)
    turn.lastRequestTokens = int(data.get("lastRequestTokens") or 0)
    return turn


def _save_turn(turn: Turn) -> None:
    p = _turn_path(turn.chatId, turn.queryId)
    _atomic_write_json(p, asdict(turn))


@router.post("/chat/{chat_id}/turns/{query_id}/messages")
async def post_message(
    chat_id: str,
    query_id: str,
    role: str = Body(..., embed=True),
    message: dict = Body(..., embed=True),
    session_mode: str | None = Body(None, embed=True),
    tokens: int | None = Body(None, embed=True),
    last_request_tokens: int | None = Body(None, embed=True),
):
    """Append a message to a turn; upsert turn by (chatId, queryId)."""
    turn = _load_turn(chat_id, query_id)
    # Persist the conversation's session mode when provided (sent with the user
    # message). Only set it when given so later assistant appends never null it.
    if session_mode:
        turn.sessionMode = session_mode
    # Token usage arrives when the turn completes (sent with the final assistant
    # message). Keep the max so a late 0 never wipes a real count.
    if tokens:
        turn.tokens = max(turn.tokens, int(tokens))
    # Context-window gauge for the conversation: the largest single request so
    # far. Keep the max so a late/duplicate smaller value never lowers it.
    if last_request_tokens:
        turn.lastRequestTokens = max(turn.lastRequestTokens, int(last_request_tokens))
    if role == "user":
        turn.userMessage = message
    else:
        # Upsert by id: a streamed assistant message is persisted once when it
        # is first added and again when it is later updated (e.g. the END step
        # gets its fileList merged in). Replace-in-place so the latest version
        # wins instead of silently dropping the update.
        msg_id = message.get("id")
        if msg_id:
            for i, existing in enumerate(turn.otherMessages):
                if existing.get("id") == msg_id:
                    turn.otherMessages[i] = message
                    break
            else:
                turn.otherMessages.append(message)
        else:
            turn.otherMessages.append(message)
    _save_turn(turn)
    return asdict(turn)


def _list_turns_sync(chat_id: str) -> list[dict]:
    root = _turns_root() / str(chat_id).replace("/", "_")
    if not root.exists():
        return []
    timed: list[tuple[float, dict]] = []
    for p in root.glob("turn_*.json"):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            logger.warning("Failed to read turn file", extra={"path": str(p)}, exc_info=True)
            continue
        ts = 0.0
        try:
            ca = (data.get("userMessage") or {}).get("createdAt")
            if ca:
                ts = datetime.fromisoformat(str(ca).replace("Z", "+00:00")).timestamp()
        except Exception:
            ts = 0.0
        if not ts:
            try:
                ts = p.stat().st_mtime
            except Exception:
                ts = 0.0
        timed.append((ts, data))
    timed.sort(key=lambda t: t[0])
    return [data for _, data in timed]


@router.get("/chat/{chat_id}/turns")
async def list_turns(chat_id: str):
    """Return ordered array of turns for a chatId."""
    # parsing every turn is file IO; keep it off the event loop
    return await asyncio.to_thread(_list_turns_sync, chat_id)


@router.get("/chat/{chat_id}/turns/{query_id}")
async def get_turn(chat_id: str, query_id: str):
    turn = _load_turn(chat_id, query_id)
    return asdict(turn)


# --------------------------------------------------------------------------- #
# Message feedback (thumbs up / down)                                          #
#                                                                              #
# Purely LOCAL: the panel's per-answer thumbs post here instead of a cloud     #
# server (which doesn't exist in the standalone app). One small JSON file,     #
# keyed by the assistant message id, upserted under a lock so concurrent votes #
# don't clobber each other. `rating: null` clears a vote (lets the user undo   #
# or switch). The Stats panel derives its tally from GET /feedback/map.        #
# --------------------------------------------------------------------------- #

_FEEDBACK_LOCK = threading.Lock()

Rating = str  # "up" | "down"


def _feedback_path() -> Path:
    override = env("UNDISCLOSED_FEEDBACK_FILE", "").strip()
    if override:
        p = Path(override).expanduser()
    else:
        p = Path.home() / ".undisclosed" / "feedback.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _read_feedback() -> dict[str, dict[str, Any]]:
    data = _read_json(_feedback_path()) or {}
    msgs = data.get("messages")
    return msgs if isinstance(msgs, dict) else {}


def _write_feedback(messages: dict[str, dict[str, Any]]) -> None:
    _atomic_write_json(_feedback_path(), {"messages": messages})


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@router.post("/feedback")
async def post_feedback(
    message_id: str = Body(..., embed=True),
    rating: str | None = Body(None, embed=True),
    chat_id: str | None = Body(None, embed=True),
):
    """Upsert (or clear, when rating is null) the thumbs rating for a message."""
    mid = (message_id or "").strip()
    if not mid:
        return {"ok": False, "detail": "message_id required"}
    norm = (rating or "").strip().lower()
    if norm not in ("up", "down", ""):
        return {"ok": False, "detail": "rating must be 'up', 'down' or null"}
    with _FEEDBACK_LOCK:
        messages = _read_feedback()
        if norm == "":
            messages.pop(mid, None)
        else:
            prev = messages.get(mid) or {}
            messages[mid] = {
                "rating": norm,
                "chatId": chat_id or prev.get("chatId"),
                "createdAt": prev.get("createdAt") or _now_iso(),
                "updatedAt": _now_iso(),
            }
        _write_feedback(messages)
    return {"ok": True, "rating": norm or None}


@router.get("/feedback/map")
async def get_feedback_map():
    """All ratings keyed by message id: `{ "<id>": {rating, updatedAt} }`.

    The panel uses this to restore each answer's thumb after a reload and to
    derive the aggregate tally (up/down/recent) shown in the Stats panel.
    """
    return _read_feedback()
   