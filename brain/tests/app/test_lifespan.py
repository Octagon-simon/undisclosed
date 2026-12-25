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

import pytest

import app as app_mod

pytestmark = pytest.mark.unit


@pytest.mark.asyncio
async def test_lifespan_sweeps_browsers_and_cleans_up(monkeypatch):
    calls: list[str] = []

    monkeypatch.setattr(app_mod, "_register_main_event_loop", lambda: None)
    monkeypatch.setattr(
        app_mod, "_start_loop_watchdog", lambda: calls.append("watchdog")
    )
    monkeypatch.setattr(app_mod, "_stop_loop_watchdog", lambda: None)
    monkeypatch.setattr(app_mod, "_start_hybrid_job_recovery", lambda: None)
    monkeypatch.setattr(app_mod, "_start_slack_socket_mode", lambda: None)
    monkeypatch.setattr(app_mod, "_stop_slack_socket_mode", lambda: None)

    async def sweep() -> None:
        calls.append("sweep")

    async def terminate() -> None:
        calls.append("terminate")

    async def disconnect() -> None:
        calls.append("disconnect")

    monkeypatch.setattr(app_mod, "_sweep_stale_browsers", sweep)
    monkeypatch.setattr(app_mod, "_terminate_managed_browsers", terminate)
    monkeypatch.setattr(app_mod, "_disconnect_mcp_toolkits", disconnect)

    async with app_mod._lifespan(app_mod.api):
        assert calls == ["watchdog", "sweep"]

    assert "terminate" in calls
    assert "disconnect" in calls
    assert calls.index("sweep") < calls.index("terminate")
