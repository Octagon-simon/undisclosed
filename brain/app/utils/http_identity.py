# Copyright (c) 2026 Simon Ugorji
# SPDX-License-Identifier: Apache-2.0

"""Identifies outbound HTTP requests as coming from the Undisclosed app.

Installed once at brain startup. Every provider and tool call then carries a
stable product token, the way Codex and Claude Desktop identify themselves, so
upstream services can see the caller is Undisclosed rather than a generic SDK.
"""

from __future__ import annotations

import logging
import os
import platform
from collections.abc import MutableMapping

logger = logging.getLogger("http_identity")

PRODUCT = "Undisclosed"
TITLE_HEADER = "X-Title"
FALLBACK_VERSION = "dev"


def app_version() -> str:
    raw = (os.environ.get("UNDISCLOSED_APP_VERSION") or "").strip()
    return raw or FALLBACK_VERSION


def _platform_label() -> str:
    system = platform.system()
    label = {"Darwin": "macOS", "Windows": "Windows"}.get(
        system, system or "unknown"
    )
    return f"{label}; {platform.machine() or 'unknown'}"


def user_agent() -> str:
    return f"{PRODUCT}/{app_version()} ({_platform_label()})"


def _find(headers: MutableMapping[str, str], name: str) -> str | None:
    lowered = name.lower()
    for key in headers:
        if key.lower() == lowered:
            return key
    return None


def _tagged(current: str) -> str:
    # browser UAs are sniffed by prefix, so keep the product token at the end
    if current.lower().startswith("mozilla/"):
        return f"{current} {user_agent()}"
    return f"{user_agent()} {current}".strip()


def identify(headers: MutableMapping[str, str]) -> None:
    """Add the Undisclosed product token to a header mapping in place."""
    ua_key = _find(headers, "User-Agent")
    current = headers.get(ua_key) if ua_key else None
    if not current or PRODUCT.lower() not in str(current).lower():
        headers[ua_key or "User-Agent"] = _tagged(str(current or ""))
    if _find(headers, TITLE_HEADER) is None:
        headers[TITLE_HEADER] = PRODUCT


def _install_httpx() -> None:
    try:
        import httpx
    except ImportError:
        return

    original_send = httpx.Client.send
    if not getattr(original_send, "_undisclosed_identity", False):

        def send(self, request, **kwargs):
            identify(request.headers)
            return original_send(self, request, **kwargs)

        send._undisclosed_identity = True
        httpx.Client.send = send

    original_async_send = httpx.AsyncClient.send
    if not getattr(original_async_send, "_undisclosed_identity", False):

        async def async_send(self, request, **kwargs):
            identify(request.headers)
            return await original_async_send(self, request, **kwargs)

        async_send._undisclosed_identity = True
        httpx.AsyncClient.send = async_send


def _install_requests() -> None:
    try:
        import requests
    except ImportError:
        return

    original_request = requests.sessions.Session.request
    if getattr(original_request, "_undisclosed_identity", False):
        return

    def request(self, method, url, **kwargs):
        headers = dict(kwargs.get("headers") or {})
        identify(headers)
        kwargs["headers"] = headers
        return original_request(self, method, url, **kwargs)

    request._undisclosed_identity = True
    requests.sessions.Session.request = request


def _install_aiohttp() -> None:
    try:
        from aiohttp import ClientSession
    except ImportError:
        return

    original_request = ClientSession._request
    if getattr(original_request, "_undisclosed_identity", False):
        return

    async def request(self, method, url, **kwargs):
        headers = dict(kwargs.get("headers") or {})
        identify(headers)
        kwargs["headers"] = headers
        return await original_request(self, method, url, **kwargs)

    request._undisclosed_identity = True
    ClientSession._request = request


_INSTALLED = False


def install() -> None:
    """Patch the HTTP clients used by the brain. Safe to call more than once."""
    global _INSTALLED
    if _INSTALLED:
        return
    _INSTALLED = True
    _install_httpx()
    _install_requests()
    _install_aiohttp()
    logger.info("Outbound HTTP identity set to %s", user_agent())
