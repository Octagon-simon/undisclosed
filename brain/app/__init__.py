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

import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware

# Anthropic rejects a final assistant message ending with trailing whitespace;
# patch CAMEL's converter to rstrip assistant content. Applied at import so it
# is in place before any model request. Best-effort (never raises).
try:
    from app.utils.anthropic_whitespace_patch import apply as _apply_ws_patch

    _apply_ws_patch()
except Exception:  # pragma: no cover - defensive
    pass

# tiktoken can't discover its encoding plugins in the frozen PyInstaller brain
# ("Unknown encoding o200k_base. Plugins found: []"), breaking token counting +
# commit-message generation. Force-register the encodings at startup.
try:
    from app.utils.tiktoken_encoding_patch import apply as _apply_tiktoken_patch

    _apply_tiktoken_patch()
except Exception:  # pragma: no cover - defensive
    pass

# chutes and vLLM gateways stream thinking in `delta.reasoning`, which CAMEL
# ignores (it reads `reasoning_content`). Bridge the field on the OpenAI SDK
# types at import so the reasoning reaches the UI. Best-effort (never raises).
try:
    from app.utils.reasoning_field_patch import (
        apply as _apply_reasoning_patch,
    )

    _apply_reasoning_patch()
except Exception:  # pragma: no cover - defensive
    pass

def _start_hybrid_job_recovery() -> None:
    """Re-run durable memory jobs stranded by a restart (memory spec §20).

    Best-effort and off the main thread: extraction may call a model, so it must
    never delay the app becoming ready. Gated by
    ``UNDISCLOSED_HYBRID_JOB_RECOVERY`` (defaults to the master hybrid switch).
    """

    try:
        from app.memory.hybrid import config as hybrid_config

        if not hybrid_config.recover_jobs_on_startup():
            return

        import threading

        from app.memory.hybrid import engine as hybrid_engine

        threading.Thread(
            target=hybrid_engine.recover_memory_jobs,
            name="hybrid-job-recovery",
            daemon=True,
        ).start()
    except Exception:  # noqa: BLE001 - recovery must never block boot
        pass


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    _register_main_event_loop()
    _start_loop_watchdog()
    _start_hybrid_job_recovery()
    _start_slack_socket_mode()
    await _sweep_stale_browsers()
    try:
        yield
    finally:
        _stop_slack_socket_mode()
        await _terminate_managed_browsers()
        await _disconnect_mcp_toolkits()
        _stop_loop_watchdog()


async def _sweep_stale_browsers() -> None:
    try:
        import asyncio

        from app.utils.browser_launcher import sweep_stale_browsers

        await asyncio.to_thread(sweep_stale_browsers)
    except Exception:  # noqa: BLE001 - never block boot
        logging.getLogger("main").warning(
            "Stale browser sweep failed", exc_info=True
        )


async def _terminate_managed_browsers() -> None:
    try:
        import asyncio

        from app.utils.browser_launcher import terminate_launched_browsers

        await asyncio.to_thread(terminate_launched_browsers)
    except Exception:  # noqa: BLE001 - shutdown must never raise
        pass


async def _disconnect_mcp_toolkits() -> None:
    try:
        import asyncio

        from app.agent.tools import disconnect_mcp_toolkits

        await asyncio.wait_for(disconnect_mcp_toolkits(), timeout=10)
    except Exception:  # noqa: BLE001 - shutdown must never raise
        pass


def _start_loop_watchdog() -> None:
    """Report event-loop stalls from a daemon thread.

    A sync call on the loop thread freezes ``/health``, so the desktop app
    shows "brain offline" while the process is fine. The watchdog logs the
    blocking stack so the stall is diagnosable instead of invisible.
    """
    try:
        import asyncio

        from app.utils.loop_watchdog import start_loop_watchdog

        start_loop_watchdog(asyncio.get_running_loop())
    except Exception:  # noqa: BLE001 - never block boot
        pass


def _stop_loop_watchdog() -> None:
    try:
        from app.utils.loop_watchdog import stop_loop_watchdog

        stop_loop_watchdog()
    except Exception:  # noqa: BLE001 - shutdown must never raise
        pass


def _start_slack_socket_mode() -> None:
    """Start the Slack Socket Mode listener (inbound Slack events, no public URL).

    Lives here, in the FastAPI lifespan, and NOT in a ``@api.on_event("startup")``
    handler: this app passes ``lifespan=_lifespan`` to ``FastAPI(...)``, and
    Starlette ignores every ``on_event`` startup/shutdown handler once a custom
    lifespan is set. The listener previously lived in a startup handler in
    ``main.py`` and therefore never ran, so Slack events went nowhere.

    The listener runs on its own supervisor thread and is a no-op until
    ``SLACK_APP_TOKEN`` + ``SLACK_BOT_TOKEN`` are present in the live env.
    """
    try:
        from app.service.slack_socket_listener import start_slack_socket_listener

        start_slack_socket_listener()
    except Exception:  # noqa: BLE001 - listener must never block boot
        logging.getLogger("main").warning(
            "Slack Socket Mode listener failed to start", exc_info=True
        )


def _stop_slack_socket_mode() -> None:
    try:
        from app.service.slack_socket_listener import stop_slack_socket_listener

        stop_slack_socket_listener()
    except Exception:  # noqa: BLE001 - shutdown must never raise
        pass


def _register_main_event_loop() -> None:
    """Register the uvicorn event loop so worker threads can schedule onto it.

    Sync tools run off the loop (``asyncio.to_thread`` in ListenChatAgent), but
    their ``@listen_toolkit`` wrappers emit the toolkit activate/deactivate
    events that draw the tool cards in the UI. Those wrappers can only reach the
    loop through ``event_loop_utils``, which needs a registered reference and
    otherwise drops the event ("No event loop available for async task
    scheduling"). Nothing used to call ``set_main_event_loop``, so every event
    from a worker thread was silently discarded.

    Best-effort: never block boot on it.
    """
    try:
        import asyncio

        from app.utils.event_loop_utils import set_main_event_loop

        set_main_event_loop(asyncio.get_running_loop())
    except Exception:  # noqa: BLE001 - registration must never block boot
        pass


# Initialize FastAPI with title
api = FastAPI(title="Undisclosed Multi-Agent System API", lifespan=_lifespan)


@api.get("/")
def root():
    """Root endpoint - confirms this is the Brain backend."""
    return {"service": "eigent-brain", "docs": "/docs", "health": "/health"}


_cors_raw = os.environ.get("UNDISCLOSED_CORS_ORIGINS", "")
_allowed_origins = [o.strip() for o in _cors_raw.split(",") if o.strip()]
_default_frame_ancestors = [
    "'self'",
    "http://localhost:*",
    "http://127.0.0.1:*",
    "https://localhost:*",
    "https://127.0.0.1:*",
]
_frame_ancestors = " ".join(
    dict.fromkeys(
        [
            *_default_frame_ancestors,
            *[origin for origin in _allowed_origins if origin != "*"],
        ]
    )
)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        path = request.url.path
        is_file_preview = path.startswith(
            "/files/preview/"
        ) or path.startswith("/api/v1/files/preview/")
        if is_file_preview:
            if "X-Frame-Options" in response.headers:
                del response.headers["X-Frame-Options"]
            response.headers["Content-Security-Policy"] = (
                f"frame-ancestors {_frame_ancestors};"
            )
        else:
            response.headers["X-Frame-Options"] = "DENY"
        return response


api.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins or ["*"],
    allow_credentials=bool(_allowed_origins),
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Session-ID"],
)
api.add_middleware(SecurityHeadersMiddleware)

# Phase 2: Channel/Session header parsing (X-Channel, X-Session-ID, X-User-ID)
from app.router_layer import ChannelSessionMiddleware

api.add_middleware(ChannelSessionMiddleware)

# Exception handlers are part of the application boundary and must be
# registered whenever the shared FastAPI instance is imported by Uvicorn.
from app.exception.handler import register_exception_handlers  # noqa: E402

register_exception_handlers(api)
