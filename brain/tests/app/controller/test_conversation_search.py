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
"""Deep search over conversation messages.

The History panel's search box used to filter generated titles only. These
tests pin the behavior the panel now depends on: a term that appears in the
body of a message has to find that conversation, and the ranking has to prefer
the conversation that matches more of what was typed.
"""
import json
from pathlib import Path

import pytest

pytestmark = pytest.mark.unit

from app.controller import chat_platform_controller as ctrl  # noqa: E402
from app.service import conversation_search as search  # noqa: E402


@pytest.fixture
def isolated_brain(tmp_path, monkeypatch):
    home = tmp_path / "undisclosed"
    home.mkdir(parents=True, exist_ok=True)
    turns = home / "turns"
    turns.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(ctrl, "_home", lambda: home)
    monkeypatch.setattr(search, "_turns_root", lambda: turns)
    monkeypatch.setattr(search, "_db_path", lambda: home / "search.db")
    monkeypatch.setattr(search, "_SYNC_MIN_INTERVAL_SECONDS", 0)
    search.reset()
    yield turns
    search.reset()


@pytest.fixture
def client():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    app = FastAPI()
    app.include_router(ctrl.router, prefix="/api/v1")
    with TestClient(app) as test_client:
        yield test_client


def _write_turn(
    turns: Path,
    chat_id: str,
    query_id: str,
    user_content: str,
    replies: list[str] | None = None,
) -> None:
    chat_dir = turns / chat_id.replace("/", "_")
    chat_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "chatId": chat_id,
        "queryId": query_id,
        "userMessage": {
            "id": f"{query_id}-u",
            "content": user_content,
            "createdAt": "2026-01-01T00:00:00.000Z",
        },
        "otherMessages": [
            {
                "id": f"{query_id}-a{index}",
                "step": "end",
                "content": body,
                "createdAt": f"2026-01-01T00:0{index + 1}:00.000Z",
            }
            for index, body in enumerate(replies or [])
        ],
    }
    path = chat_dir / f"turn_{query_id}.json"
    path.write_text(json.dumps(payload), encoding="utf-8")


def test_finds_term_inside_assistant_message(isolated_brain):
    turns = isolated_brain
    _write_turn(
        turns,
        "chat-a",
        "q1",
        "How do we stop the panel from flickering?",
        ["The flicker came from the resize observer firing twice on mount."],
    )

    results = search.search_conversations("resize observer")

    assert [r["project_id"] for r in results] == ["chat-a"]
    snippet = results[0]["matches"][0]["snippet"]
    assert "\x02observer\x03" in snippet
    assert results[0]["matches"][0]["role"] == "assistant"


def test_ranking_prefers_conversations_matching_every_term(isolated_brain):
    turns = isolated_brain
    _write_turn(turns, "chat-loud", "q1", "sidebar " * 40)
    _write_turn(turns, "chat-both", "q2", "The sidebar flicker is back.")

    results = search.search_conversations("sidebar flicker")

    assert results[0]["project_id"] == "chat-both"


def test_substring_fallback_matches_inside_a_token(isolated_brain):
    turns = isolated_brain
    _write_turn(
        turns,
        "chat-b",
        "q1",
        "Look at AgentPanelHistory for the list.",
    )

    results = search.search_conversations("gentPanelHist")

    assert [r["project_id"] for r in results] == ["chat-b"]


def test_deleted_conversation_leaves_the_index(isolated_brain):
    turns = isolated_brain
    _write_turn(turns, "chat-gone", "q1", "unique-needle-here")

    assert search.search_conversations("unique-needle-here")

    for path in (turns / "chat-gone").iterdir():
        path.unlink()
    (turns / "chat-gone").rmdir()

    assert search.search_conversations("unique-needle-here") == []


def test_endpoint_scopes_to_folder_space(isolated_brain, client):
    turns = isolated_brain
    _write_turn(turns, "chat-kept", "q1", "indexing notes for the kept chat")
    _write_turn(turns, "chat-other", "q2", "indexing notes for the other chat")
    home = turns.parent
    (home / "folder_spaces.json").write_text(
        json.dumps(
            {
                "by_root": {
                    "/tmp/project": {
                        "id": "folder_abc",
                        "name": "project",
                        "root_path": "/tmp/project",
                        "conversations": {"chat-kept": "kept"},
                    }
                }
            }
        ),
        encoding="utf-8",
    )

    response = client.get(
        "/api/v1/chat/search", params={"q": "indexing", "space_id": "folder_abc"}
    )
    assert response.status_code == 200
    body = response.json()
    assert [r["project_id"] for r in body["results"]] == ["chat-kept"]

    unscoped = client.get("/api/v1/chat/search", params={"q": "indexing"}).json()
    assert {r["project_id"] for r in unscoped["results"]} == {
        "chat-kept",
        "chat-other",
    }


def test_empty_query_returns_nothing(isolated_brain):
    assert search.search_conversations("   ") == []
