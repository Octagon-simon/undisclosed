# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

"""Tabs left behind by a finished session must stay visible and closeable."""

import time
from unittest.mock import AsyncMock, patch

import pytest
from camel.toolkits.hybrid_browser_toolkit.ws_wrapper import (
    WebSocketBrowserWrapper as BaseWebSocketBrowserWrapper,
)

from app.agent.toolkit.hybrid_browser_toolkit import (
    WebSocketBrowserWrapper,
    _global_tab_registry,
    _session_liveness,
)


@pytest.fixture(autouse=True)
def _clean_registries():
    _global_tab_registry.clear()
    _session_liveness.clear()
    yield
    _global_tab_registry.clear()
    _session_liveness.clear()


def _wrapper() -> WebSocketBrowserWrapper:
    return WebSocketBrowserWrapper({"browser_log_to_file": False})


async def _tab_info(wrapper, tabs):
    with patch.object(
        BaseWebSocketBrowserWrapper,
        "get_tab_info",
        new=AsyncMock(return_value=tabs),
    ):
        return await wrapper.get_tab_info()


@pytest.mark.unit
class TestOrphanedTabs:
    @pytest.mark.asyncio
    async def test_tab_of_dead_session_is_returned_as_orphan(self):
        wrapper = _wrapper()
        tabs = [
            {"index": 0, "tab_id": "t-blank", "url": "about:blank", "is_current": True},
            {
                "index": 1,
                "tab_id": "t-old",
                "url": "http://localhost:6007/iframe.html",
                "is_current": False,
            },
        ]
        _global_tab_registry["t-old"] = "session-that-died"

        result = await _tab_info(wrapper, tabs)

        assert [tab["tab_id"] for tab in result] == ["t-blank", "t-old"]
        assert "orphaned" not in result[0]
        assert result[1]["orphaned"] is True

    @pytest.mark.asyncio
    async def test_tab_of_live_session_stays_hidden(self):
        wrapper = _wrapper()
        live_owner = _wrapper()
        _global_tab_registry["t-other"] = live_owner._wrapper_session_id

        result = await _tab_info(
            wrapper,
            [
                {"tab_id": "t-mine", "url": "about:blank", "is_current": True},
                {"tab_id": "t-other", "url": "https://example.com"},
            ],
        )

        assert [tab["tab_id"] for tab in result] == ["t-mine"]

    @pytest.mark.asyncio
    async def test_idle_owner_turns_into_an_orphan(self):
        wrapper = _wrapper()
        idle_owner = _wrapper()
        session_id = idle_owner._wrapper_session_id
        _global_tab_registry["t-idle"] = session_id
        wrapper_ref, _ = _session_liveness[session_id]
        _session_liveness[session_id] = (wrapper_ref, time.monotonic() - 10_000)

        result = await _tab_info(wrapper, [{"tab_id": "t-idle", "url": "https://x"}])

        assert result[0]["orphaned"] is True


@pytest.mark.unit
class TestTabTracking:
    @pytest.mark.asyncio
    async def test_current_tab_is_adopted_without_the_orphan_flag(self):
        wrapper = _wrapper()

        result = await _tab_info(
            wrapper,
            [
                {
                    "tab_id": "t1",
                    "url": "https://example.com",
                    "is_current": True,
                }
            ],
        )

        assert result == [
            {"tab_id": "t1", "url": "https://example.com", "is_current": True}
        ]
        assert wrapper._session_tab_ids == {"t1"}
        assert _global_tab_registry["t1"] == wrapper._wrapper_session_id

    @pytest.mark.asyncio
    async def test_registry_drops_tabs_closed_outside_the_session(self):
        wrapper = _wrapper()
        _global_tab_registry["t-gone"] = "someone-else"

        await _tab_info(wrapper, [{"tab_id": "t1", "is_current": True}])

        assert "t-gone" not in _global_tab_registry

    @pytest.mark.asyncio
    async def test_close_tab_clears_another_sessions_registry_entry(self):
        wrapper = _wrapper()
        _global_tab_registry["t-old"] = "session-that-died"

        with patch.object(
            BaseWebSocketBrowserWrapper,
            "close_tab",
            new=AsyncMock(return_value={"result": "closed"}),
        ):
            await wrapper.close_tab("t-old")

        assert "t-old" not in _global_tab_registry

    @pytest.mark.asyncio
    async def test_cleanup_retires_liveness_so_leftovers_become_orphans(self):
        ended = _wrapper()
        session_id = ended._wrapper_session_id
        _global_tab_registry["t-left"] = session_id
        ended._session_tab_ids.add("t-left")

        await ended.cleanup_tab_tracking()

        assert session_id not in _session_liveness
        assert "t-left" not in _global_tab_registry

        fresh = _wrapper()
        _global_tab_registry["t-left"] = session_id
        result = await _tab_info(fresh, [{"tab_id": "t-left", "url": "https://x"}])
        assert result[0]["orphaned"] is True
