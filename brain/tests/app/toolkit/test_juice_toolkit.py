# Copyright (c) 2026 Simon Ugorji
# SPDX-License-Identifier: Apache-2.0

import httpx
import pytest

from app.agent.toolkit import juice_toolkit
from app.agent.toolkit.juice_toolkit import JuiceToolkit


def fake_env(key, default=None):
    return "ms_live_test" if key == "JUICE_API_KEY" else default


class _FakeClient:
    def __init__(self, post_response, get_responses):
        self.post_response = post_response
        self.get_responses = list(get_responses)
        self.requests = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def post(self, url, headers=None, json=None):
        self.requests.append(("post", url, json))
        return self.post_response

    async def get(self, url, headers=None):
        self.requests.append(("get", url, None))
        return self.get_responses.pop(0)


def test_disabled_without_key(monkeypatch):
    monkeypatch.setattr(juice_toolkit, "env", lambda key, default=None: "")
    assert JuiceToolkit.get_can_use_tools("task-1", "/tmp") == []


@pytest.mark.asyncio
async def test_create_wait_save(monkeypatch, tmp_path):
    monkeypatch.setattr(juice_toolkit, "env", fake_env)
    created = httpx.Response(
        201, json={"id": "gen_1", "status": "pending", "stages": {}}
    )
    done = httpx.Response(
        200,
        json={
            "id": "gen_1",
            "status": "completed",
            "title": "Dream Book",
            "stages": {"page": {"status": "completed"}},
        },
    )
    html = httpx.Response(200, text="<html>dream</html>")
    client = _FakeClient(created, [done, html])
    monkeypatch.setattr(juice_toolkit.httpx, "AsyncClient", lambda **kw: client)

    toolkit = JuiceToolkit("task-1", str(tmp_path))
    job = await toolkit.create_design("a dream journal app")
    assert job == {
        "id": "gen_1",
        "status": "pending",
        "title": None,
        "page_status": None,
    }

    waited = await toolkit.wait_for_design("gen_1")
    assert waited["status"] == "completed"

    saved = await toolkit.save_design_html("gen_1")
    assert saved["bytes"] == len("<html>dream</html>")
    assert (tmp_path / "designs" / "juice-gen_1.html").read_text() == (
        "<html>dream</html>"
    )

    posts = [r for r in client.requests if r[0] == "post"]
    assert posts[0][2] == {"prompt": "a dream journal app", "model": "juice-1"}


@pytest.mark.asyncio
async def test_create_reports_out_of_credits(monkeypatch):
    monkeypatch.setattr(juice_toolkit, "env", fake_env)
    response = httpx.Response(
        402,
        json={
            "error": {
                "code": "INSUFFICIENT_FUNDS",
                "message": "no credits",
                "details": {"billing_url": "https://tryjuice.ai/billing"},
            }
        },
    )
    client = _FakeClient(response, [])
    monkeypatch.setattr(juice_toolkit.httpx, "AsyncClient", lambda **kw: client)

    result = await JuiceToolkit("task-1", "/tmp").create_design("anything")
    assert result["billing_url"] == "https://tryjuice.ai/billing"
    assert "out of credits" in result["error"]
