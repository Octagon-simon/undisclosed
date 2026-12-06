# Copyright (c) 2026 Simon Ugorji
# SPDX-License-Identifier: Apache-2.0

import httpx
import requests

from app.utils import http_identity


class _RecordingAdapter(requests.adapters.BaseAdapter):
    def __init__(self) -> None:
        self.headers: dict[str, str] | None = None

    def send(self, request, **kwargs):
        self.headers = dict(request.headers)
        response = requests.Response()
        response.status_code = 200
        response.url = request.url
        response.request = request
        return response

    def close(self) -> None:
        return None


def test_identify_adds_product_token_and_title():
    headers: dict[str, str] = {"User-Agent": "OpenAI/Python 1.0"}

    http_identity.identify(headers)

    assert headers["User-Agent"].startswith("Undisclosed/")
    assert headers["User-Agent"].endswith("OpenAI/Python 1.0")
    assert headers["X-Title"] == "Undisclosed"


def test_identify_keeps_existing_title_and_does_not_duplicate_token():
    headers: dict[str, str] = {
        "user-agent": "Undisclosed/9.9 (macOS; arm64)",
        "X-Title": "Custom",
    }

    http_identity.identify(headers)

    assert headers["user-agent"] == "Undisclosed/9.9 (macOS; arm64)"
    assert headers["X-Title"] == "Custom"


def test_identify_keeps_a_browser_user_agent_prefixed():
    headers: dict[str, str] = {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"
    }

    http_identity.identify(headers)

    assert headers["User-Agent"].startswith("Mozilla/5.0")
    assert headers["User-Agent"].endswith(http_identity.user_agent())


def test_install_marks_httpx_requests():
    http_identity.install()
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200)

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        client.get("https://example.test/")

    assert seen[0].headers["User-Agent"].startswith("Undisclosed/")
    assert seen[0].headers["X-Title"] == "Undisclosed"


def test_install_marks_requests_calls():
    http_identity.install()
    adapter = _RecordingAdapter()
    session = requests.Session()
    session.mount("https://", adapter)

    session.get("https://example.test/")

    assert adapter.headers is not None
    assert adapter.headers["User-Agent"].startswith("Undisclosed/")
    assert adapter.headers["X-Title"] == "Undisclosed"
