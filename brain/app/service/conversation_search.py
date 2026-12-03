# ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========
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
# ========= Copyright 2026 Simon Ugorji. All Rights Reserved. =========
"""Full-text search across every persisted turn.

The turn store is JSON files, so title-only filtering cannot answer "where did
we discuss X". This module keeps a SQLite FTS5 index of the message bodies next
to the turn store and refreshes it incrementally from (mtime, size) signatures,
so a query stays in the millisecond range without a background indexer.

The index is a cache: deleting it only costs one rebuild, never data.
"""

from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import time
from collections.abc import Iterable
from pathlib import Path
from typing import Any

logger = logging.getLogger("conversation_search")

# incremental scan is cheap but not free; skip it while the user is typing
_SYNC_MIN_INTERVAL_SECONDS = 1.5
# keep query latency flat on pathological input
_MAX_TERMS = 8
# the panel shows one row per conversation, with its best matching message
_DEFAULT_PER_CONVERSATION = 1
_MAX_SNIPPET_CHARS = 220

_TERM_RE = re.compile(r"\w[\w./-]*", re.UNICODE)
_HIGHLIGHT_OPEN = "\x02"
_HIGHLIGHT_CLOSE = "\x03"

_lock = threading.RLock()
_conn: sqlite3.Connection | None = None
_conn_path: str | None = None
_last_sync = 0.0


def _turns_root() -> Path:
    override = os.environ.get("UNDISCLOSED_TURNS_ROOT", "").strip()
    root = (
        Path(override).expanduser()
        if override
        else Path.home() / ".undisclosed" / "turns"
    )
    root.mkdir(parents=True, exist_ok=True)
    return root


def _db_path() -> Path:
    override = os.environ.get("UNDISCLOSED_SEARCH_DB", "").strip()
    path = (
        Path(override).expanduser()
        if override
        else Path.home() / ".undisclosed" / "search" / "messages.db"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    return path


def reset() -> None:
    """Drop the cached connection (tests, or after the store moves)."""
    global _conn, _conn_path, _last_sync
    with _lock:
        if _conn is not None:
            try:
                _conn.close()
            except sqlite3.Error:
                pass
        _conn = None
        _conn_path = None
        _last_sync = 0.0


def _create_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS indexed_files (
            path TEXT PRIMARY KEY,
            mtime_ns INTEGER NOT NULL,
            size INTEGER NOT NULL
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS messages USING fts5(
            chat_id UNINDEXED,
            message_id UNINDEXED,
            role UNINDEXED,
            created_at UNINDEXED,
            path UNINDEXED,
            body,
            tokenize="unicode61 tokenchars '_/.-'"
        );
        """
    )


def _connection() -> sqlite3.Connection:
    global _conn, _conn_path
    path = str(_db_path())
    if _conn is not None and _conn_path == path:
        return _conn
    if _conn is not None:
        reset()
    conn = sqlite3.connect(path, check_same_thread=False, timeout=5.0)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    _create_schema(conn)
    _conn = conn
    _conn_path = path
    return conn


def _scan_turn_files(root: Path) -> dict[str, tuple[int, int]]:
    """Map relative turn path -> (mtime_ns, size) for every turn file."""
    found: dict[str, tuple[int, int]] = {}
    try:
        chat_dirs = list(os.scandir(root))
    except OSError:
        return found
    for chat in chat_dirs:
        if not chat.is_dir():
            continue
        try:
            entries = list(os.scandir(chat.path))
        except OSError:
            continue
        for entry in entries:
            if not entry.name.startswith("turn_") or not entry.name.endswith(
                ".json"
            ):
                continue
            try:
                stat = entry.stat()
            except OSError:
                continue
            found[f"{chat.name}/{entry.name}"] = (stat.st_mtime_ns, stat.st_size)
    return found


def _clean_text(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    return value.strip()


def _messages_for_file(path: Path) -> list[tuple[str, str, str, str, str, str]]:
    """Extract indexable messages from one turn file."""
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    chat_id = str(data.get("chatId") or path.parent.name.replace("_", "/"))
    rows: list[tuple[str, str, str, str, str, str]] = []

    user = data.get("userMessage") or {}
    body = _clean_text(user.get("content"))
    if body:
        rows.append(
            (
                chat_id,
                str(user.get("id") or ""),
                "user",
                str(user.get("createdAt") or ""),
                str(path),
                body,
            )
        )

    for message in data.get("otherMessages") or []:
        if not isinstance(message, dict):
            continue
        body = _clean_text(message.get("content"))
        if not body:
            continue
        rows.append(
            (
                chat_id,
                str(message.get("id") or ""),
                "assistant",
                str(message.get("createdAt") or ""),
                str(path),
                body,
            )
        )
    return rows


def _sync(conn: sqlite3.Connection, root: Path) -> None:
    global _last_sync
    scan = _scan_turn_files(root)
    known = {
        row[0]: (row[1], row[2])
        for row in conn.execute("SELECT path, mtime_ns, size FROM indexed_files")
    }
    changed = [rel for rel, sig in scan.items() if known.get(rel) != sig]
    removed = [rel for rel in known if rel not in scan]
    if not changed and not removed:
        _last_sync = time.monotonic()
        return

    started = time.monotonic()
    with conn:
        for rel in removed:
            conn.execute(
                "DELETE FROM messages WHERE path = ?", (str(root / rel),)
            )
            conn.execute("DELETE FROM indexed_files WHERE path = ?", (rel,))
        for rel in changed:
            absolute = str(root / rel)
            if rel in known:
                conn.execute("DELETE FROM messages WHERE path = ?", (absolute,))
            rows = _messages_for_file(root / rel)
            if rows:
                conn.executemany(
                    "INSERT INTO messages "
                    "(chat_id, message_id, role, created_at, path, body) "
                    "VALUES (?, ?, ?, ?, ?, ?)",
                    rows,
                )
            mtime_ns, size = scan[rel]
            conn.execute(
                "INSERT INTO indexed_files (path, mtime_ns, size) "
                "VALUES (?, ?, ?) "
                "ON CONFLICT(path) DO UPDATE SET "
                "mtime_ns = excluded.mtime_ns, size = excluded.size",
                (rel, mtime_ns, size),
            )
    _last_sync = time.monotonic()
    logger.info(
        "conversation index synced: %d changed, %d removed in %.2fs",
        len(changed),
        len(removed),
        time.monotonic() - started,
    )


def _terms(query: str) -> list[str]:
    terms: list[str] = []
    for match in _TERM_RE.findall(query.lower()):
        term = match.strip(".-/")
        if term and term not in terms:
            terms.append(term)
        if len(terms) >= _MAX_TERMS:
            break
    return terms


def _match_expression(terms: Iterable[str], operator: str = " AND ") -> str:
    # quoting neutralizes FTS5 operators in user input; the trailing * asks for
    # a prefix match, which is what makes typing ahead useful
    return operator.join(f'"{term}"*' for term in terms)


def _conversation_hits(
    conn: sqlite3.Connection, term: str
) -> dict[str, tuple[int, str]]:
    rows = conn.execute(
        "SELECT chat_id, count(*), max(created_at) FROM messages "
        "WHERE messages MATCH ? GROUP BY chat_id",
        (f'"{term}"*',),
    ).fetchall()
    return {row[0]: (row[1], row[2] or "") for row in rows}


def _snippet(body: str, terms: list[str]) -> str:
    lowered = body.lower()
    best_index = -1
    best_term = terms[0] if terms else ""
    # the longest term is the most specific thing the user typed, so highlight
    # it when it appears at all
    for term in sorted(terms, key=len, reverse=True):
        index = lowered.find(term)
        if index >= 0:
            best_index, best_term = index, term
            break
    if best_index < 0:
        return " ".join(body.split())[:_MAX_SNIPPET_CHARS]

    start = max(0, best_index - 60)
    end = min(len(body), best_index + len(best_term) + 120)
    fragment = body[start:end]
    relative = best_index - start
    fragment = (
        fragment[:relative]
        + _HIGHLIGHT_OPEN
        + fragment[relative : relative + len(best_term)]
        + _HIGHLIGHT_CLOSE
        + fragment[relative + len(best_term) :]
    )
    fragment = " ".join(fragment.split())
    if start > 0:
        fragment = "..." + fragment
    if end < len(body):
        fragment = fragment + "..."
    return fragment


def _snippets_for_chat(
    conn: sqlite3.Connection,
    chat_id: str,
    terms: list[str],
    limit: int,
) -> list[dict[str, str]]:
    if len(terms) > 1:
        rows = conn.execute(
            "SELECT message_id, role, created_at, body FROM messages "
            "WHERE messages MATCH ? AND chat_id = ? LIMIT 5",
            (_match_expression(terms), chat_id),
        ).fetchall()
        seen = {row[0] for row in rows}
    else:
        rows, seen = [], set()

    for row in conn.execute(
        "SELECT message_id, role, created_at, body FROM messages "
        "WHERE messages MATCH ? AND chat_id = ? LIMIT 40",
        (_match_expression(terms, " OR "), chat_id),
    ).fetchall():
        if row[0] not in seen:
            rows.append(row)

    def coverage(row: tuple[Any, ...]) -> int:
        lowered = str(row[3]).lower()
        return sum(1 for term in terms if term in lowered)

    rows = sorted(
        rows, key=lambda row: (coverage(row), row[2] or ""), reverse=True
    )
    return [
        {
            "message_id": row[0],
            "role": row[1],
            "created_at": row[2],
            "snippet": _snippet(row[3], terms),
        }
        for row in rows[:limit]
    ]


def _substring_candidates(
    conn: sqlite3.Connection,
    query: str,
    allowed_chat_ids: set[str] | None,
) -> dict[str, tuple[int, int, str]]:
    """Fallback for queries that only match inside a token (``gentPanel``)."""
    needle = query.strip().lower()
    if len(needle) < 3:
        return {}
    rows = conn.execute(
        "SELECT chat_id, created_at FROM messages "
        "WHERE body LIKE ? ORDER BY rowid DESC LIMIT 200",
        (f"%{needle}%",),
    ).fetchall()
    found: dict[str, tuple[int, int, str]] = {}
    for chat_id, created_at in rows:
        if allowed_chat_ids is not None and chat_id not in allowed_chat_ids:
            continue
        coverage, total, latest = found.get(chat_id, (0, 0, ""))
        found[chat_id] = (
            coverage + 1,
            total + 1,
            max(latest, created_at or ""),
        )
    return found


def search_conversations(
    query: str,
    *,
    allowed_chat_ids: set[str] | None = None,
    limit: int = 20,
    per_conversation: int = _DEFAULT_PER_CONVERSATION,
) -> list[dict[str, Any]]:
    """Rank conversations by how many query terms they contain.

    Coverage comes first (a conversation matching every term beats one that
    matches a frequent term many times), then recency, then raw hit count.
    """
    terms = _terms(query)
    # a single character would prefix-match almost every row
    if not terms or (len(terms) == 1 and len(terms[0]) < 2):
        return []

    with _lock:
        conn = _connection()
        if time.monotonic() - _last_sync >= _SYNC_MIN_INTERVAL_SECONDS:
            _sync(conn, _turns_root())

        hits_by_term = {term: _conversation_hits(conn, term) for term in terms}
        candidates: dict[str, tuple[int, int, str]] = {}
        for chat_id in set().union(
            *(hits.keys() for hits in hits_by_term.values())
        ):
            if allowed_chat_ids is not None and chat_id not in allowed_chat_ids:
                continue
            coverage = sum(
                1 for hits in hits_by_term.values() if chat_id in hits
            )
            total = sum(
                hits[chat_id][0]
                for hits in hits_by_term.values()
                if chat_id in hits
            )
            latest = max(
                (
                    hits[chat_id][1]
                    for hits in hits_by_term.values()
                    if chat_id in hits
                ),
                default="",
            )
            candidates[chat_id] = (coverage, total, latest)

        if not candidates:
            candidates = _substring_candidates(
                conn, query, allowed_chat_ids
            )

        ranked = sorted(
            candidates.items(),
            key=lambda item: (item[1][0], item[1][2], item[1][1]),
            reverse=True,
        )[:limit]
        return [
            {
                "project_id": chat_id,
                "match_count": meta[1],
                "matches": _snippets_for_chat(
                    conn, chat_id, terms, per_conversation
                ),
            }
            for chat_id, meta in ranked
        ]
