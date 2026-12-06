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

import json
import os
import signal
import subprocess

import pytest

from app.utils import browser_launcher
from app.utils.browser_launcher import (
    _is_supported_cdp_version,
    normalize_cdp_url,
    sweep_stale_browsers,
    terminate_launched_browsers,
)


class _FakeWebSocket:
    def __init__(self, response: dict):
        self.response = response
        self.sent: dict | None = None

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return None

    def send(self, message: str):
        self.sent = json.loads(message)

    def recv(self, timeout: int):
        assert timeout == 2
        return json.dumps(self.response)


@pytest.mark.unit
def test_normalize_cdp_url_accepts_host_port_without_scheme():
    assert normalize_cdp_url("worker-17:9333") == (
        "http://worker-17:9333",
        "worker-17",
        9333,
    )


@pytest.mark.unit
def test_normalize_cdp_url_accepts_bare_port():
    assert normalize_cdp_url("9333") == (
        "http://127.0.0.1:9333",
        "127.0.0.1",
        9333,
    )


@pytest.mark.unit
def test_supported_cdp_version_requires_context_management(monkeypatch):
    fake_ws = _FakeWebSocket({"id": 1, "result": {}})
    monkeypatch.setattr(
        "websockets.sync.client.connect",
        lambda *args, **kwargs: fake_ws,
    )

    assert _is_supported_cdp_version(
        {
            "Browser": "Chrome/147.0.7727.102",
            "User-Agent": "Chrome/147.0.7727.102",
            "webSocketDebuggerUrl": "ws://127.0.0.1:9223/devtools/browser/id",
        },
        "http://127.0.0.1:9223",
    )
    assert fake_ws.sent == {
        "id": 1,
        "method": "Browser.setDownloadBehavior",
        "params": {"behavior": "default"},
    }


@pytest.mark.unit
def test_supported_cdp_version_rejects_context_management_error(monkeypatch):
    fake_ws = _FakeWebSocket(
        {
            "id": 1,
            "error": {
                "code": -32000,
                "message": "Browser context management is not supported.",
            },
        }
    )
    monkeypatch.setattr(
        "websockets.sync.client.connect",
        lambda *args, **kwargs: fake_ws,
    )

    assert not _is_supported_cdp_version(
        {
            "Browser": "Chrome/147.0.7727.102",
            "User-Agent": "Chrome/147.0.7727.102",
            "webSocketDebuggerUrl": "ws://127.0.0.1:9222/devtools/browser/id",
        },
        "http://127.0.0.1:9222",
    )


def _dead_pid() -> int:
    proc = subprocess.Popen(["/bin/sh", "-c", "exit 0"])
    proc.wait()
    return proc.pid


def _spawn_orphan_browser() -> int:
    # reparented to launchd, like a browser a dead brain left behind
    result = subprocess.run(
        ["/bin/sh", "-c", "sleep 30 >/dev/null 2>&1 & echo $!"],
        capture_output=True,
        text=True,
        check=True,
    )
    return int(result.stdout.strip())


def _kill(pid: int) -> None:
    try:
        os.kill(pid, signal.SIGKILL)
    except OSError:
        pass


@pytest.mark.unit
def test_sweep_stops_browser_whose_brain_is_gone(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    profile = (
        tmp_path / ".undisclosed" / "browser_profiles" / "cdp_brain_9299"
    )
    profile.mkdir(parents=True)
    browser_pid = _spawn_orphan_browser()
    try:
        (profile / "launch.json").write_text(
            json.dumps(
                {"brain_pid": _dead_pid(), "browser_pid": browser_pid}
            )
        )

        sweep_stale_browsers()

        assert not browser_launcher._is_pid_alive(browser_pid)
        assert not profile.exists()
    finally:
        _kill(browser_pid)


@pytest.mark.unit
def test_sweep_keeps_profile_owned_by_live_brain(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    profile = (
        tmp_path / ".undisclosed" / "browser_profiles" / "cdp_brain_9298"
    )
    profile.mkdir(parents=True)
    browser_pid = _spawn_orphan_browser()
    try:
        (profile / "launch.json").write_text(
            json.dumps({"brain_pid": os.getpid(), "browser_pid": browser_pid})
        )

        sweep_stale_browsers()

        assert browser_launcher._is_pid_alive(browser_pid)
        assert profile.exists()
    finally:
        _kill(browser_pid)


@pytest.mark.unit
def test_terminate_launched_browsers_stops_tracked_processes(monkeypatch):
    browser = subprocess.Popen(["/bin/sleep", "30"], start_new_session=True)
    monkeypatch.setattr(browser_launcher, "_launched_browsers", [browser])

    terminate_launched_browsers()

    assert browser.wait(timeout=5) is not None
    assert browser_launcher._launched_browsers == []
