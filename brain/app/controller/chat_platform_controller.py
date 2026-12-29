# ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========
# Portions Copyright 2026 Simon Ugorji. All Rights Reserved.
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
"""
Local chat-history / user platform API.

This controller makes eigent-theia self-contained: it serves the REST
surface that the agent panel and History sidebar expect (`/api/v1/user/*`,
`/api/v1/chat/histories*`, `/api/v1/chat/history/*`) using LOCAL persistence
under `~/.undisclosed/`. No external eigent/server Docker stack is required.

History records are projected from the already-persisted turn store that the
agent brain writes (`~/.undisclosed/turns/<chatId>/turn_*.json`), so the data shown
here is real conversation data, not fabricated.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import uuid
from pathlib import Path
from typing import Any

from enum import IntEnum
from fastapi import APIRouter, Body, Query, HTTPException, Response
from pydantic import BaseModel, Field, AliasChoices, field_validator

from app.component.environment import default_env_path, env
from app.service.conversation_search import search_conversations
from app.utils.model_capabilities import model_capability_tags

logger = logging.getLogger("chat_platform_controller")
router = APIRouter()


# --------------------------------------------------------------------------
# Persistence helpers (local, under ~/.undisclosed)
# --------------------------------------------------------------------------

def _home() -> Path:
    return Path.home() / ".undisclosed"


def _turns_root() -> Path:
    root = Path.home() / ".undisclosed" / "turns"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _task_key(chat_id: str) -> str:
    # chat dir names in the turn store already have / sanitized
    return str(chat_id).replace("/", "_")


def _iter_turn_files(chat_dir: Path) -> list[Path]:
    if not chat_dir.is_dir():
        return []

    def get_turn_time(p: Path) -> float:
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            um = data.get("userMessage") or {}
            ca = um.get("createdAt")
            if ca:
                from datetime import datetime
                try:
                    return datetime.fromisoformat(ca.replace("Z", "+00:00")).timestamp()
                except Exception:
                    pass
        except Exception:
            pass
        try:
            return os.path.getmtime(p)
        except Exception:
            return 0.0

    files = list(chat_dir.glob("turn_*.json"))
    files.sort(key=get_turn_time)
    return files


def _load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("unreadable turn json (skipped): %s", path, exc_info=True)
        return None


# --------------------------------------------------------------------------
# Local space scoping
# --------------------------------------------------------------------------
# eigent-theia is a single-tenant, on-device brain: every persisted turn
# belongs to one local/personal scope. The agent UI derives its *active space
# id* from the local user's "legacy space" (`legacy_<userId>`; userId defaults
# to `local` => `legacy_local`) and then queries the grouped-history endpoint
# with that id. Persisted turns are not tagged with a space id, so we must
# expose them under whichever local/personal scope the UI is viewing rather
# than hard-matching a made-up id (previously `"default"`) and returning
# nothing (the "No conversations yet" symptom).

_DEFAULT_LOCAL_USER_ID = "local"


def _local_space_id() -> str:
    """Canonical personal-space id that history records are served under."""
    user = os.environ.get("UNDISCLOSED_LOCAL_USER_ID", "") or _DEFAULT_LOCAL_USER_ID
    return f"legacy_{user}"


def _is_personal_space_id(req: str | None) -> bool:
    """True when `req` refers to this brain's single local/personal scope."""
    if not req:
        return True
    norm = (req or "").strip().lower()
    if norm in {"default", "local"}:
        return True
    if norm == _local_space_id().lower():
        return True
    # Any legacy/personal derivation still maps to this one-tenant brain.
    if norm.startswith("legacy_") or norm.startswith("personal_"):
        return True
    return False


# --------------------------------------------------------------------------
# History projection
# --------------------------------------------------------------------------

def _folder_space_id_for_root(root_path: str) -> str | None:
    """Return the folder Space id for a filesystem root, registering the folder
    in folder_spaces.json if it isn't known yet. Mirrors the Spaces API scheme
    (`folder_<sha256(normalized root)>`) so ids are stable and match."""
    import hashlib
    if not root_path or not root_path.strip():
        return None
    root = os.path.normpath(os.path.expanduser(root_path.strip()))
    if not os.path.isdir(root):
        return None
    reg_path = _home() / "folder_spaces.json"
    reg: dict = {}
    if reg_path.exists():
        try:
            reg = json.loads(reg_path.read_text(encoding="utf-8"))
        except Exception:
            reg = {}
    by_root = reg.setdefault("by_root", {})
    entry = by_root.get(root)
    if entry and entry.get("id"):
        return entry["id"]
    from datetime import datetime, timezone
    fsid = "folder_" + hashlib.sha256(root.encode("utf-8")).hexdigest()[:16]
    by_root[root] = {
        "id": fsid,
        "name": os.path.basename(root.rstrip("/\\")) or root,
        "root_path": root,
        "conversations": (entry or {}).get("conversations", {}),
        "created_at": (entry or {}).get("created_at") or datetime.now(timezone.utc).isoformat(),
    }
    tmp = reg_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(reg_path)
    return fsid


def _bind_conversation_to_folder(space_id: str, project_id: str, name: str | None = None) -> None:
    """Record project_id as a conversation of the folder Space identified by
    space_id (matching the Spaces API's folder_spaces.json schema). No-op if the
    folder is unknown."""
    import time as _time
    reg_path = _home() / "folder_spaces.json"
    reg: dict = {}
    if reg_path.exists():
        try:
            reg = json.loads(reg_path.read_text(encoding="utf-8"))
        except Exception:
            reg = {}
    by_root = reg.setdefault("by_root", {})
    for _root, entry in by_root.items():
        if entry.get("id") == space_id:
            convs = entry.setdefault("conversations", {})
            if project_id not in convs:
                from datetime import datetime, timezone
                convs[project_id] = {
                    "name": name or project_id,
                    "added_at": datetime.now(timezone.utc).isoformat(),
                }
            elif name:
                convs[project_id]["name"] = name
            tmp = reg_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(reg_path)
            return


def recover_orphan_folder_bindings() -> int:
    """Re-bind conversation folders that lost their folder entry.

    A chat that started before the folder binding was written ends up in the
    turn store without a folder, so History for that folder never lists it.
    The project run directories record the Space and query id of every turn,
    so match on the query id and restore the missing bindings.
    """
    try:
        reg_path = _home() / "folder_spaces.json"
        if not reg_path.exists():
            return 0
        reg = json.loads(reg_path.read_text(encoding="utf-8"))
        by_root = reg.get("by_root") or {}
        folders = {e.get("id"): e for e in by_root.values() if e.get("id")}
        bound = {
            cid
            for e in by_root.values()
            for cid in (e.get("conversations") or {})
        }
        root = _turns_root()
        orphans = [
            d for d in root.iterdir() if d.is_dir() and d.name not in bound
        ]
        if not orphans or not folders:
            return 0

        query_folder: dict[str, str] = {}
        spaces_dir = _home() / "user_0" / "spaces"
        if spaces_dir.is_dir():
            for space_dir in spaces_dir.iterdir():
                if space_dir.name not in folders:
                    continue
                projects_dir = space_dir / "projects"
                if not projects_dir.is_dir():
                    continue
                for project_dir in projects_dir.iterdir():
                    runs_dir = project_dir / "runs"
                    if not runs_dir.is_dir():
                        continue
                    for run_dir in runs_dir.iterdir():
                        query_folder.setdefault(
                            run_dir.name.split("-", 1)[0], space_dir.name
                        )
        if not query_folder:
            return 0

        from datetime import datetime, timezone

        recovered = 0
        for chat_dir in orphans:
            folder_id = None
            for turn_file in chat_dir.glob("turn_*.json"):
                query_key = turn_file.stem.split("_", 1)[-1].split("-", 1)[0]
                if query_key in query_folder:
                    folder_id = query_folder[query_key]
                    break
            if not folder_id:
                continue
            folders[folder_id].setdefault("conversations", {})[chat_dir.name] = {
                "name": chat_dir.name,
                "added_at": datetime.now(timezone.utc).isoformat(),
            }
            recovered += 1
        if recovered:
            tmp = reg_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(reg, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(reg_path)
            logger.info("recovered %d orphan conversation bindings", recovered)
        return recovered
    except Exception:
        logger.warning("orphan folder binding repair failed", exc_info=True)
        return 0


def _folder_conversation_ids_for_space(space_id: str) -> set[str]:
    """Conversation ids bound to a folder Space, read from the folder registry
    (folder_spaces.json). Keeps grouped-history scoping consistent with the
    Spaces API without importing it (avoids a circular import)."""
    try:
        reg_path = _home() / "folder_spaces.json"
        if not reg_path.exists():
            return set()
        reg = json.loads(reg_path.read_text(encoding="utf-8"))
        for _root, entry in (reg.get("by_root", {}) or {}).items():
            if entry.get("id") == space_id:
                return set((entry.get("conversations", {}) or {}).keys())
    except Exception:
        logger.warning("Failed to read folder registry for %s", space_id, exc_info=True)
    return set()


_HISTORY_CACHE_LOCK = threading.Lock()
_history_cache: dict[str, Any] = {"fingerprint": None, "items": [], "by_chat": {}}


def _turn_store_fingerprint(root: Path) -> tuple:
    """Cheap stat-only snapshot of every turn file, to detect a stale cache.

    Reading the turn JSON is ~20x slower than stat-ing the files, so the cache
    key comes from names, mtimes and sizes only.
    """
    entries: list[tuple] = []
    for chat_dir in sorted(root.iterdir()):
        if not chat_dir.is_dir():
            continue
        files: list[tuple] = []
        for p in chat_dir.glob("turn_*.json"):
            try:
                st = p.stat()
            except OSError:
                continue
            files.append((p.name, st.st_mtime_ns, st.st_size))
        if files:
            files.sort()
            entries.append((chat_dir.name, tuple(files)))
    return tuple(entries)


def _folder_space_by_conversation() -> dict[str, str]:
    """Conversation id -> folder Space id, from the folder registry."""
    try:
        reg = json.loads((_home() / "folder_spaces.json").read_text(encoding="utf-8"))
    except Exception:
        return {}
    space_by_conv: dict[str, str] = {}
    for entry in (reg.get("by_root", {}) or {}).values():
        space_id = (entry or {}).get("id")
        if not space_id:
            continue
        for conv_id in ((entry or {}).get("conversations", {}) or {}):
            space_by_conv.setdefault(str(conv_id), space_id)
    return space_by_conv


def _history_item_for_chat(chat_dir: Path) -> dict | None:
    chat_id = chat_dir.name.replace("_", "/")

    turns: list[tuple[float, str, int]] = []
    for p in chat_dir.glob("turn_*.json"):
        try:
            mtime = p.stat().st_mtime
        except OSError:
            continue
        data = _load_json(p) or {}
        um = data.get("userMessage") or {}
        content = (um.get("content") or "").strip()
        # Token usage persisted with each turn is the conversation's
        # running total, so the max across turns is the final total.
        turns.append((mtime, content, int(data.get("tokens") or 0)))
    if not turns:
        return None

    # earliest-first so the opening prompt is the conversation's first turn
    turns.sort(key=lambda t: t[0])
    opening_prompt = next((c for _, c, _ in turns if c), "")
    total_tokens = max(toks for _, _, toks in turns)
    created_at = _iso(turns[0][0])
    updated_at = _iso(turns[-1][0])

    # Human-readable label from the opening prompt (first line, trimmed) —
    # never the raw chat id like "1788447783606-908".
    title = opening_prompt.splitlines()[0][:80] if opening_prompt else ""
    conversation_label = title or "Untitled conversation"

    return {
        "id": 0,
        "task_id": chat_id,
        "project_id": chat_id,
        "space_id": "",
        "question": opening_prompt or conversation_label,
        "language": "",
        "model_platform": "",
        "model_type": "",
        "max_retries": 3,
        "project_name": conversation_label,
        "summary": None,
        "tokens": total_tokens,
        "status": 2,  # ChatStatus.done
        "created_at": created_at,
        "updated_at": updated_at,
    }


def _build_history_items() -> list[dict]:
    """
    Project HistoryTask records from the persisted turn store.

    Each chat directory under ~/.undisclosed/turns/ is treated as one task entry;
    its question comes from the first userMessage, timestamps from file mtime,
    status = 2 (done). Schema matches agent-ui/src/types/history.d.ts.

    Results are cached per chat directory, so a turn write only reparses the
    conversation that changed. Run from a worker thread; it must not block the
    event loop.
    """
    root = _turns_root()
    if not root.exists():
        return []
    with _HISTORY_CACHE_LOCK:
        fingerprint = (str(root), _turn_store_fingerprint(root))
        if _history_cache["fingerprint"] == fingerprint:
            return list(_history_cache["items"])

        previous_fingerprint = _history_cache["fingerprint"]
        previous_by_chat = _history_cache["by_chat"]
        previous_signatures = (
            dict(previous_fingerprint[1])
            if previous_fingerprint and previous_fingerprint[0] == fingerprint[0]
            else {}
        )

        by_chat: dict[str, dict | None] = {}
        for chat_name, signature in fingerprint[1]:
            if (
                previous_signatures.get(chat_name) == signature
                and chat_name in previous_by_chat
            ):
                by_chat[chat_name] = previous_by_chat[chat_name]
            else:
                by_chat[chat_name] = _history_item_for_chat(root / chat_name)

        space_by_conv = _folder_space_by_conversation()
        items: list[dict] = []
        for chat_name, item in by_chat.items():
            if not item:
                continue
            items.append(
                {
                    **item,
                    # a conversation carries its folder's Space, not the personal
                    # catch-all, so opening it never switches the UI to that space
                    "space_id": space_by_conv.get(chat_name) or _local_space_id(),
                }
            )

        # newest first
        items.sort(key=lambda t: (t.get("created_at") or ""), reverse=True)
        # assign stable sequential ids after sort
        for idx, t in enumerate(items, start=1):
            t["id"] = idx

        _history_cache["fingerprint"] = fingerprint
        _history_cache["items"] = items
        _history_cache["by_chat"] = by_chat
        return list(items)


def _iso(epoch: float) -> str:
    from datetime import datetime, timezone

    return datetime.fromtimestamp(epoch, tz=timezone.utc).isoformat()


def _group_items(items: list[dict]) -> list[dict]:
    from collections import OrderedDict

    groups: "OrderedDict[str, dict]" = OrderedDict()
    for task in items:
        pid = task["project_id"]
        g = groups.setdefault(
            pid,
            {
                "project_id": pid,
                "space_id": task.get("space_id"),
                "project_name": task.get("project_name") or f"Project {pid}",
                "total_tokens": 0,
                "task_count": 0,
                "total_triggers": 0,
                "latest_task_date": task.get("created_at")
                or task.get("updated_at") or "",
                "last_prompt": task.get("question") or "",
                "tasks": [],
                "total_completed_tasks": 0,
                "total_ongoing_tasks": 0,
                "average_tokens_per_task": 0,
            },
        )
        g["tasks"].append(task)
        g["task_count"] += 1
        g["total_tokens"] += task.get("tokens") or 0
        td = task.get("created_at") or task.get("updated_at") or ""
        if td > (g["latest_task_date"] or ""):
            g["latest_task_date"] = td
        if task.get("status") == 2:
            g["total_completed_tasks"] += 1
        elif task.get("status") == 1:
            g["total_ongoing_tasks"] += 1

    result = []
    for g in groups.values():
        g["tasks"] = sorted(
            g["tasks"],
            key=lambda t: t.get("created_at") or "",
            reverse=True,
        )
        g["average_tokens_per_task"] = (
            round(g["total_tokens"] / g["task_count"]) if g["task_count"] else 0
        )
        result.append(g)
    result.sort(key=lambda g: g.get("latest_task_date") or "", reverse=True)
    return result


# --------------------------------------------------------------------------
# Routes
# --------------------------------------------------------------------------

@router.post("/user/auto-login")
async def auto_login(payload: dict | None = None):
    """Local auto-login: return a fixed local identity + a session token."""
    _ = payload
    email = os.environ.get("UNDISCLOSED_LOCAL_EMAIL", "local@eigent.local")
    name = os.environ.get("UNDISCLOSED_LOCAL_NAME", "Local User")
    token = str(uuid.uuid4())
    return {
        "token": token,
        "email": email,
        "name": name,
        "user_id": "local",
        "tenant_id": "default",
    }


@router.get("/chat/histories")
async def list_histories(
    page: int = Query(1, ge=1),
    size: int = Query(200, ge=1, le=1000),
):
    items = await asyncio.to_thread(_build_history_items)
    total = len(items)
    start = (page - 1) * size
    return {
        "items": items[start : start + size],
        "total": total,
        "page": page,
        "size": size,
    }


@router.get("/chat/histories/grouped")
async def grouped_histories(
    include_tasks: bool = Query(True),
    space_id: str | None = Query(None),
):
    items = await asyncio.to_thread(_build_history_items)
    if space_id and not _is_personal_space_id(space_id):
        if space_id.startswith("folder_"):
            # Folder Space: scope to the conversations bound to that folder (the
            # Spaces API records them in folder_spaces.json). Without this the
            # naive `t.space_id == space_id` match found nothing — every item is
            # tagged with the personal space id — so the History panel, which
            # polls this endpoint filtered by the active folder space, showed
            # everything until reload and then wiped to empty.
            owned = _folder_conversation_ids_for_space(space_id)
            items = [
                {**t, "space_id": space_id}
                for t in items
                if (t.get("task_id") or t.get("project_id")) in owned
            ]
        else:
            # Unknown remote space id → nothing on this single-tenant brain.
            items = [t for t in items if t.get("space_id") == space_id]
    projects = _group_items(items)
    if not include_tasks:
        for g in projects:
            g["tasks"] = []
    total_tokens = sum(g.get("total_tokens") or 0 for g in projects)
    total_tasks = sum(g.get("task_count") or 0 for g in projects)
    return {
        "projects": projects,
        "total_projects": len(projects),
        "total_tasks": total_tasks,
        "total_tokens": total_tokens,
    }


@router.get("/chat/histories/grouped/{project_id}")
async def grouped_history_project(project_id: str, include_tasks: bool = Query(True)):
    key = _task_key(project_id)
    chat_dir = _turns_root() / key
    if not chat_dir.is_dir():
        # empty project -> valid empty shape
        g = {
            "project_id": project_id,
            "space_id": _local_space_id(),
            "total_tokens": 0,
            "task_count": 0,
            "total_triggers": 0,
            "latest_task_date": "",
            "last_prompt": "",
            "tasks": [],
            "total_completed_tasks": 0,
            "total_ongoing_tasks": 0,
            "average_tokens_per_task": 0,
        }
        return g
    all_items = await asyncio.to_thread(_build_history_items)
    items = [t for t in all_items if t["project_id"] == project_id]
    groups = _group_items(items)
    g = groups[0] if groups else {}
    if not include_tasks:
        g["tasks"] = []
    return g


@router.get("/chat/search")
async def search_chat_history(
    q: str = Query(..., min_length=1),
    space_id: str | None = Query(None),
    limit: int = Query(20, ge=1, le=50),
):
    """Search inside conversation messages, not just conversation titles."""
    allowed: set[str] | None = None
    if space_id and not _is_personal_space_id(space_id):
        if not space_id.startswith("folder_"):
            # unknown remote space id: this single-tenant brain owns nothing in it
            return {"query": q, "results": []}
        allowed = _folder_conversation_ids_for_space(space_id)

    # the index does file IO and SQLite work; keep it off the event loop
    results = await asyncio.to_thread(
        search_conversations, q, allowed_chat_ids=allowed, limit=limit
    )
    return {"query": q, "results": results}


@router.get("/chat/history/{history_id}")
async def get_history(history_id: str):
    items = await asyncio.to_thread(_build_history_items)
    # accept both numeric id and task_id / project_id
    for t in items:
        if (
            str(t.get("id")) == str(history_id)
            or t.get("task_id") == history_id
            or t.get("project_id") == history_id
        ):
            return t
    return {"error": "not_found", "message": f"history {history_id} not found"}


@router.delete("/chat/history/{history_id}")
async def delete_history(history_id: str):
    """
    Delete a history record. Locks are released by removing the persisted
    turns for that chatId so the record no longer projects.
    """
    key = _task_key(history_id)
    chat_dir = _turns_root() / key
    removed = 0
    if chat_dir.is_dir():
        for p in _iter_turn_files(chat_dir):
            try:
                p.unlink()
                removed += 1
            except OSError:
                logger.warning("could not delete turn file: %s", p)
        # remove empty chat dir
        try:
            chat_dir.rmdir()
        except OSError:
            pass
    return {"deleted": history_id, "removed_turns": removed}


@router.put("/chat/project/{project_id}/name")
async def rename_project(project_id: str, new_name: str = Query(...)):
    """
    Rename a project. The frontend sends `new_name` as a query parameter
    (`PUT /api/v1/chat/project/{projectId}/name?new_name=...`). We persist an
    override map so the new name survives restarts.
    """
    override_path = _home() / "project_names.json"
    data: dict = {}
    if override_path.exists():
        try:
            data = json.loads(override_path.read_text(encoding="utf-8"))
        except Exception:
            data = {}
    data[str(project_id)] = new_name
    override_path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return {"project_id": project_id, "project_name": new_name}


@router.post("/chat/history")
async def create_history(data: dict = Body(...)):
    from datetime import datetime
    project_id = data.get("project_id") or data.get("task_id")
    project_name = data.get("project_name") or data.get("question")
    if project_id and project_name:
        await rename_project(project_id, project_name)

    # Bind the conversation to its folder Space so it shows under that folder's
    # History (and survives reload). The client sends space_id here but does not
    # otherwise POST the folder binding, so do it on the brain. project_id now
    # equals the chat/turn id (the UI aligns them), so this binds the same id the
    # History projection reads.
    space_id = data.get("space_id")
    space_root_path = data.get("space_root_path")
    try:
        if project_id and space_id and str(space_id).startswith("folder_"):
            _bind_conversation_to_folder(str(space_id), str(project_id), project_name)
        elif project_id and space_root_path:
            # space_id wasn't a folder id (rootless scratch space), but we know
            # the open folder — bind by its path so the conversation still shows
            # under that folder's History.
            fsid = _folder_space_id_for_root(str(space_root_path))
            if fsid:
                _bind_conversation_to_folder(fsid, str(project_id), project_name)
    except Exception:
        logger.warning(
            "Failed to bind %s to folder (space_id=%s root=%s)",
            project_id, space_id, space_root_path, exc_info=True
        )

    now_iso = datetime.now().isoformat()
    return {
        "id": 1,
        "task_id": data.get("task_id") or project_id,
        "project_id": project_id,
        "run_id": data.get("run_id") or data.get("task_id") or project_id,
        "space_id": data.get("space_id") or _local_space_id(),
        "question": data.get("question") or "",
        "project_name": project_name,
        "status": data.get("status", 2),
        "tokens": data.get("tokens", 0),
        "summary": data.get("summary"),
        "created_at": now_iso,
        "updated_at": now_iso,
    }


@router.put("/chat/history/{history_id}")
async def update_history(history_id: str, data: dict = Body(...)):
    project_name = data.get("project_name")
    if project_name:
        await rename_project(history_id, project_name)

    return {
        "id": history_id,
        "task_id": history_id,
        "project_id": history_id,
        "project_name": project_name,
        **data
    }


@router.get("/server/capabilities")
async def get_server_capabilities():
    return {
        "features": {
            "connector_gateway": {
                "enabled": False,
                "provider": None,
                "reason": "standalone"
            }
        }
    }


# --------------------------------------------------------------------------
# Providers Endpoint Group
# --------------------------------------------------------------------------

class VaildStatus(IntEnum):
    not_valid = 1
    is_valid = 2


class ProviderIn(BaseModel):
    provider_name: str
    model_type: str
    api_key: str
    endpoint_url: str = ""
    encrypted_config: dict | None = None
    is_valid: VaildStatus = Field(
        default=VaildStatus.not_valid,
        validation_alias=AliasChoices("is_valid", "is_vaild"),
    )
    prefer: bool = False

    @field_validator("is_valid", mode="before")
    @classmethod
    def normalize_is_valid(cls, value):
        if isinstance(value, bool):
            return VaildStatus.is_valid if value else VaildStatus.not_valid
        return value


class ProviderPreferIn(BaseModel):
    provider_id: int


def _providers_file() -> Path:
    return _home() / "providers.json"


def _load_providers() -> list[dict]:
    p_file = _providers_file()
    if not p_file.exists():
        return []
    try:
        return json.loads(p_file.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("Unreadable providers JSON: %s", p_file, exc_info=True)
        return []


def _save_providers(providers: list[dict]) -> None:
    p_file = _providers_file()
    try:
        p_file.write_text(json.dumps(providers, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        logger.error("Failed to save providers JSON: %s", p_file, exc_info=True)


def _with_capabilities(provider: dict) -> dict:
    # Derived on read: providers.json stays the user's raw config, and a row
    # added by any path gets tags without a migration.
    return {
        **provider,
        "capabilities": model_capability_tags(
            provider.get("provider_name"), provider.get("model_type")
        ),
    }


@router.get("/providers")
async def get_providers(
    keyword: str | None = None,
    prefer: bool | None = None,
):
    providers = _load_providers()
    filtered = []
    for p in providers:
        if keyword and keyword.lower() not in p.get("provider_name", "").lower():
            continue
        if prefer is not None and p.get("prefer") != prefer:
            continue
        filtered.append(_with_capabilities(p))
    return filtered


@router.get("/providers/capabilities")
async def preview_provider_capabilities(
    provider_name: str | None = None,
    model_type: str | None = None,
):
    """Capability tags for a model that is not saved yet.

    Same derivation as the saved rows and the agent tools, so the tag a user
    sees while typing is the tag the agent will act on.
    """
    return {
        "capabilities": model_capability_tags(provider_name, model_type),
    }


@router.get("/provider")
async def get_provider(id: int):
    providers = _load_providers()
    for p in providers:
        if p.get("id") == id:
            return _with_capabilities(p)
    raise HTTPException(status_code=404, detail="Provider not found")


@router.post("/provider")
async def create_provider(data: ProviderIn):
    providers = _load_providers()
    new_id = max([p.get("id", 0) for p in providers] or [0]) + 1
    new_provider = {
        "id": new_id,
        "user_id": "local",
        "provider_name": data.provider_name,
        "model_type": data.model_type,
        "api_key": data.api_key,
        "endpoint_url": data.endpoint_url,
        "encrypted_config": data.encrypted_config,
        "prefer": data.prefer,
        "is_valid": int(data.is_valid),
    }
    providers.append(new_provider)
    _save_providers(providers)
    return new_provider


@router.put("/provider/{id}")
async def update_provider(id: int, data: ProviderIn):
    providers = _load_providers()
    for p in providers:
        if p.get("id") == id:
            p["provider_name"] = data.provider_name
            p["model_type"] = data.model_type
            p["api_key"] = data.api_key
            p["endpoint_url"] = data.endpoint_url
            p["encrypted_config"] = data.encrypted_config
            p["prefer"] = data.prefer
            p["is_valid"] = int(data.is_valid)
            _save_providers(providers)
            return p
    raise HTTPException(status_code=404, detail="Provider not found")


@router.delete("/provider/{id}")
async def delete_provider(id: int):
    providers = _load_providers()
    initial_len = len(providers)
    providers = [p for p in providers if p.get("id") != id]
    if len(providers) == initial_len:
        raise HTTPException(status_code=404, detail="Provider not found")
    _save_providers(providers)
    return Response(status_code=204)


@router.post("/provider/prefer")
async def set_provider_prefer(data: ProviderPreferIn):
    providers = _load_providers()
    success = False
    for p in providers:
        if p.get("id") == data.provider_id:
            p["prefer"] = True
            success = True
        else:
            p["prefer"] = False
    if not success:
        raise HTTPException(status_code=404, detail="Provider not found")
    _save_providers(providers)
    return {"success": True}


# --------------------------------------------------------------------------
# Configs Endpoint Group
# --------------------------------------------------------------------------

class ConfigIn(BaseModel):
    config_name: str
    config_value: str
    config_group: str


def _configs_file() -> Path:
    return _home() / "configs.json"


def _load_configs() -> list[dict]:
    c_file = _configs_file()
    if not c_file.exists():
        return []
    try:
        return json.loads(c_file.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("Unreadable configs JSON: %s", c_file, exc_info=True)
        return []


def _save_configs(configs: list[dict]) -> None:
    c_file = _configs_file()
    try:
        c_file.write_text(json.dumps(configs, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        logger.error("Failed to save configs JSON: %s", c_file, exc_info=True)


@router.get("/configs")
async def list_configs(
    config_group: str | None = None,
):
    configs = _load_configs()
    if config_group:
        return [c for c in configs if c.get("config_group") == config_group]
    return configs


@router.get("/configs/{config_id}")
async def get_config(config_id: int):
    configs = _load_configs()
    for c in configs:
        if c.get("id") == config_id:
            return c
    raise HTTPException(status_code=404, detail="Configuration not found")


@router.post("/configs")
async def create_config(data: ConfigIn):
    configs = _load_configs()
    new_id = max([c.get("id", 0) for c in configs] or [0]) + 1
    new_config = {
        "id": new_id,
        "user_id": "local",
        "config_name": data.config_name,
        "config_value": data.config_value,
        "config_group": data.config_group,
    }
    configs.append(new_config)
    _save_configs(configs)
    return new_config


@router.put("/configs/{config_id}")
async def update_config(config_id: int, data: ConfigIn):
    configs = _load_configs()
    for c in configs:
        if c.get("id") == config_id:
            c["config_name"] = data.config_name
            c["config_value"] = data.config_value
            c["config_group"] = data.config_group
            _save_configs(configs)
            return c
    raise HTTPException(status_code=404, detail="Configuration not found")


@router.delete("/configs/{config_id}")
async def delete_config(config_id: int):
    configs = _load_configs()
    initial_len = len(configs)
    configs = [c for c in configs if c.get("id") != config_id]
    if len(configs) == initial_len:
        raise HTTPException(status_code=404, detail="Configuration not found")
    _save_configs(configs)
    return Response(status_code=204)


def _config_info_map() -> dict[str, dict]:
    """Built-in integrations and the env vars each needs. Single source of
    truth for the Connectors UI (which token fields to render) AND the
    writable-key allowlist enforced by the /config/env endpoints below."""
    return {
        "Slack": {
            "env_vars": ["SLACK_BOT_TOKEN", "SLACK_SIGNING_SECRET", "SLACK_APP_TOKEN"],
            "toolkit": "slack_toolkit",
            "trigger": "slack_trigger",
        },
        "Lark": {
            "env_vars": ["LARK_APP_ID", "LARK_APP_SECRET"],
            "toolkit": "lark_toolkit",
        },
        "Notion": {
            "env_vars": ["MCP_REMOTE_CONFIG_DIR"],
            "toolkit": "notion_mcp_toolkit",
        },
        "X(Twitter)": {
            "env_vars": [
                "TWITTER_CONSUMER_KEY",
                "TWITTER_CONSUMER_SECRET",
                "TWITTER_ACCESS_TOKEN",
                "TWITTER_ACCESS_TOKEN_SECRET",
            ],
            "toolkit": "twitter_toolkit",
        },
        "WhatsApp": {
            "env_vars": ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID"],
            "toolkit": "whatsapp_toolkit",
        },
        "LinkedIn": {
            "env_vars": [
                "LINKEDIN_CLIENT_ID",
                "LINKEDIN_CLIENT_SECRET",
                "LINKEDIN_ACCESS_TOKEN",
                "LINKEDIN_REFRESH_TOKEN",
            ],
            "toolkit": "linkedin_toolkit",
        },
        "Reddit": {
            "env_vars": [
                "REDDIT_CLIENT_ID",
                "REDDIT_CLIENT_SECRET",
                "REDDIT_USER_AGENT",
            ],
            "toolkit": "reddit_toolkit",
        },
        "Search": {
            "env_vars": ["GOOGLE_API_KEY", "SEARCH_ENGINE_ID", "EXA_API_KEY"],
            "toolkit": "search_toolkit",
        },
        "Audio Analysis": {
            "env_vars": [],
            "toolkit": "audio_analysis_toolkit",
        },
        "Code Execution": {
            "env_vars": [],
            "toolkit": "code_execution_toolkit",
        },
        "Craw4ai": {
            "env_vars": [],
            "toolkit": "craw4ai_toolkit",
        },
        "Dalle": {
            "env_vars": [],
            "toolkit": "dalle_toolkit",
        },
        "Edgeone Pages MCP": {
            "env_vars": [],
            "toolkit": "edgeone_pages_mcp_toolkit",
        },
        "Excel": {
            "env_vars": [],
            "toolkit": "excel_toolkit",
        },
        "Figma": {
            "env_vars": ["FIGMA_ACCESS_TOKEN"],
            "toolkit": "figma_toolkit",
        },
        "Juice": {
            # Matches the key JuiceToolkit.get_can_use_tools() gates on, so the
            # Connectors UI can enable design mode without editing .env.
            "env_vars": ["JUICE_API_KEY"],
            "toolkit": "juice_toolkit",
        },
        "File Write": {
            "env_vars": [],
            "toolkit": "file_write_toolkit",
        },
        "Github": {
            # Must match the key GithubToolkit.get_can_use_tools() gates on
            # (GITHUB_ACCESS_TOKEN); GITHUB_TOKEN here left the tool disabled
            # even after the user set a token via the Connectors UI.
            "env_vars": ["GITHUB_ACCESS_TOKEN"],
            "toolkit": "github_toolkit",
        },
        "MongoDB": {
            # Must match the key MongoDBToolkit.get_can_use_tools() gates on
            # (MONGO_URL); the read-only query toolkit stays disabled until a
            # connection string is set via the Connectors UI or .env.
            "env_vars": ["MONGO_URL"],
            "toolkit": "mongodb_toolkit",
        },
        "Google Calendar": {
            "env_vars": [
                "GOOGLE_CLIENT_ID",
                "GOOGLE_CLIENT_SECRET",
                "GOOGLE_REFRESH_TOKEN",
            ],
            "toolkit": "google_calendar_toolkit",
        },
        "Google Drive MCP": {
            "env_vars": [],
            "toolkit": "google_drive_mcp_toolkit",
        },
        "Google Gmail": {
            "env_vars": [
                "GOOGLE_CLIENT_ID",
                "GOOGLE_CLIENT_SECRET",
                "GOOGLE_REFRESH_TOKEN",
                "GMAIL_GOOGLE_CLIENT_ID",
                "GMAIL_GOOGLE_CLIENT_SECRET",
                "GMAIL_GOOGLE_REFRESH_TOKEN",
            ],
            "toolkit": "google_gmail_native_toolkit",
        },
        "Image Analysis": {
            "env_vars": [],
            "toolkit": "image_analysis_toolkit",
        },
        "MCP Search": {
            "env_vars": [],
            "toolkit": "mcp_search_toolkit",
        },
        "PPTX": {
            "env_vars": [],
            "toolkit": "pptx_toolkit",
        },
        "RAG": {
            "env_vars": ["OPENAI_API_KEY"],
            "toolkit": "rag_toolkit",
        },
    }


@router.get("/config/info")
async def get_config_info(show_all: bool = False):
    return _config_info_map()


class EnvValuesIn(BaseModel):
    """A batch of env-var writes. An empty/blank value clears (unsets) the key."""

    values: dict[str, str]


def _allowed_env_keys() -> set[str]:
    """Keys the /config/env endpoints may read or write — exactly the env vars
    advertised by built-in integrations. Anything else is rejected so this can
    never be used to set arbitrary process/env variables."""
    keys: set[str] = set()
    for meta in _config_info_map().values():
        for key in meta.get("env_vars", []) or []:
            keys.add(key)
    return keys


@router.get("/config/env")
async def get_config_env():
    """Report which built-in integration env keys currently hold a value.

    Returns booleans only — never the secret values themselves — so the UI can
    show connected/not-connected without ever shipping tokens back to the
    client.
    """
    return {key: bool((env(key) or "").strip()) for key in _allowed_env_keys()}


@router.post("/config/env")
async def set_config_env(data: EnvValuesIn):
    """Upsert integration tokens into ``~/.undisclosed/.env`` (the file
    ``env()`` reads live), so a user can set their own keys from the app. Only
    allowlisted keys are written; a blank value unsets the key.
    """
    from dotenv import set_key, unset_key

    allowed = _allowed_env_keys()
    env_path = default_env_path
    Path(env_path).parent.mkdir(parents=True, exist_ok=True)
    Path(env_path).touch(exist_ok=True)

    written: list[str] = []
    cleared: list[str] = []
    rejected: list[str] = []
    for key, value in (data.values or {}).items():
        if key not in allowed:
            rejected.append(key)
            continue
        v = (value or "").strip()
        if v:
            set_key(env_path, key, v)
            written.append(key)
        else:
            unset_key(env_path, key)
            cleared.append(key)
    if rejected:
        logger.warning("Rejected non-allowlisted env keys: %s", rejected)
    return {"written": written, "cleared": cleared, "rejected": rejected}


# --------------------------------------------------------------------------
# Sharing and Key Endpoints
# --------------------------------------------------------------------------

@router.get("/user/key")
async def get_user_key():
    return {
        "key": "local-key",
    }


@router.get("/chat/share/info/{token}")
async def get_share_info(token: str):
    return {
        "chat_id": "local",
        "share_token": token,
    }


@router.post("/chat/share")
async def create_share():
    return {
        "share_token": "local-token",
    }


# --------------------------------------------------------------------------
# Remote Sub-Agents Endpoints
# --------------------------------------------------------------------------

class RemoteSubAgentProviderIn(BaseModel):
    provider_name: str
    model_type: str
    api_key: str
    endpoint_url: str = ""
    encrypted_config: dict | None = None
    enabled: bool = True


def _remote_sub_agents_file() -> Path:
    return _home() / "remote_sub_agents.json"


def _load_remote_sub_agents() -> list[dict]:
    f = _remote_sub_agents_file()
    if not f.exists():
        return []
    try:
        return json.loads(f.read_text(encoding="utf-8"))
    except Exception:
        logger.warning("Unreadable remote sub agents JSON: %s", f, exc_info=True)
        return []


def _save_remote_sub_agents(items: list[dict]) -> None:
    f = _remote_sub_agents_file()
    try:
        f.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        logger.error("Failed to save remote sub agents JSON: %s", f, exc_info=True)


@router.get("/remote-sub-agent-providers")
async def list_remote_sub_agent_providers(
    provider_name: str | None = None,
):
    providers = _load_remote_sub_agents()
    if provider_name:
        return [p for p in providers if p.get("provider_name") == provider_name]
    return providers


@router.post("/remote-sub-agent-providers")
async def create_remote_sub_agent_provider(data: RemoteSubAgentProviderIn):
    providers = _load_remote_sub_agents()
    new_id = max([p.get("id", 0) for p in providers] or [0]) + 1
    new_provider = {
        "id": new_id,
        "provider_name": data.provider_name,
        "model_type": data.model_type,
        "api_key": data.api_key,
        "endpoint_url": data.endpoint_url,
        "encrypted_config": data.encrypted_config,
        "enabled": data.enabled,
    }
    providers.append(new_provider)
    _save_remote_sub_agents(providers)
    return new_provider


@router.put("/remote-sub-agent-providers/{provider_id}")
async def update_remote_sub_agent_provider(provider_id: int, data: RemoteSubAgentProviderIn):
    providers = _load_remote_sub_agents()
    for p in providers:
        if p.get("id") == provider_id:
            p["provider_name"] = data.provider_name
            p["model_type"] = data.model_type
            p["api_key"] = data.api_key
            p["endpoint_url"] = data.endpoint_url
            p["encrypted_config"] = data.encrypted_config
            p["enabled"] = data.enabled
            _save_remote_sub_agents(providers)
            return p
    raise HTTPException(status_code=404, detail="Remote sub-agent provider not found")


@router.delete("/remote-sub-agent-providers/{provider_id}")
async def delete_remote_sub_agent_provider(provider_id: int):
    providers = _load_remote_sub_agents()
    initial_len = len(providers)
    providers = [p for p in providers if p.get("id") != provider_id]
    if len(providers) == initial_len:
        raise HTTPException(status_code=404, detail="Remote sub-agent provider not found")
    _save_remote_sub_agents(providers)
    return Response(status_code=204)


@router.get("/chat/steps/playback/{task_id}")
async def chat_steps_playback(task_id: str, delay_time: float = Query(0.0)):
    from fastapi.responses import StreamingResponse
    import asyncio

    def sse_json(event: str, data: Any) -> str:
        return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"

    async def event_generator():
        safe_chat = str(task_id).replace("/", "_")
        chat_dir = _turns_root() / safe_chat
        
        if not chat_dir.is_dir():
            yield sse_json("error", {"error": "not_found", "message": "No playback data found for this task."})
            return

        turn_files = _iter_turn_files(chat_dir)
        for p in turn_files:
            try:
                turn = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue

            user_msg = turn.get("userMessage") or {}
            other_msgs = list(turn.get("otherMessages") or [])

            # 1. Stream 'confirmed' event
            question = user_msg.get("content") or ""
            raw_attaches = user_msg.get("attaches") or []
            
            def derive_name(path: str) -> str:
                return path.replace("\\", "/").split("/")[-1]

            attaches = []
            for a in raw_attaches:
                fp = a.get("filePath")
                if fp:
                    attaches.append({
                        "filePath": fp,
                        "fileName": a.get("fileName") or derive_name(fp),
                        "fileId": fp,
                        "source": "upload"
                    })

            confirmed_payload = {
                "step": "confirmed",
                "data": {
                    "question": question,
                    "attaches": [a["filePath"] for a in attaches],
                    "selections": user_msg.get("selections") or [],
                }
            }
            yield sse_json("confirmed", confirmed_payload)
            if delay_time > 0:
                await asyncio.sleep(delay_time)

            # 2. Stream all other assistant messages
            for msg in other_msgs:
                step_name = msg.get("step") or "single_agent"
                payload = {
                    "step": step_name,
                    "data": {
                        "message": msg.get("content") or "",
                        "content": msg.get("content") or "",
                        "id": msg.get("id"),
                        "agent_name": msg.get("agent_name"),
                        "createdAt": msg.get("createdAt"),
                        "attaches": msg.get("attaches") or [],
                        "fileList": msg.get("fileList") or [],
                        "reasoning": msg.get("reasoning"),
                        # Execution Summary snapshot, replayed so the panel
                        # rebuilds the summary from history (not just live runs).
                        "activities": msg.get("activities"),
                        # Verification receipts travel with the summary.
                        "testRuns": msg.get("testRuns"),
                    }
                }
                
                event_name = msg.get("agent_name") or step_name
                if not event_name or event_name == "null":
                    event_name = "single_agent"

                yield sse_json(event_name, payload)
                if delay_time > 0:
                    await asyncio.sleep(delay_time)

        # No explicit terminator: the frontend's fetchEventSource `onclose`
        # finalizes the task when the stream ends. Emitting a synthetic `end`
        # step here would collide with a turn's real END answer and render a
        # spurious "Playback finished." message.

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream"
    )
