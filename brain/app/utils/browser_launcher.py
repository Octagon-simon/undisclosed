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
Browser launcher for Web mode: ensures a CDP-capable browser is running
when Electron is not available (e.g. web + brain mode).

Previously, Electron provided the CDP browser via remote-debugging-port.
In web mode, Brain launches Chrome/Chromium directly.
"""

import json
import logging
import os
import platform
import re
import shutil
import signal
import socket
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse

logger = logging.getLogger("browser_launcher")

# Default CDP port (must match browser_port in Chat model)
DEFAULT_CDP_PORT = 9222
FALLBACK_CDP_PORT_START = 9223
FALLBACK_CDP_PORT_END = 9299
LOCAL_CDP_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

PROFILE_ROOT = "~/.undisclosed/browser_profiles"
LAUNCH_RECORD = "launch.json"

# browsers this process started; they get their own session below, so nothing
# else will stop them when the brain exits
_launched_browsers: list[subprocess.Popen] = []


def is_local_cdp_host(host: str | None) -> bool:
    """Return whether the CDP endpoint host points at the local machine."""
    if not host:
        return True
    return host.lower() in LOCAL_CDP_HOSTS


def normalize_cdp_url(
    cdp_url: str,
    *,
    default_host: str = "127.0.0.1",
    default_port: int = DEFAULT_CDP_PORT,
) -> tuple[str, str, int]:
    """Normalize a CDP endpoint into ``scheme://host:port`` form."""
    raw_url = cdp_url.strip()
    if raw_url.isdigit():
        port = int(raw_url)
        return f"http://{default_host}:{port}", default_host, port

    parsed = urlparse(raw_url if "://" in raw_url else f"http://{raw_url}")
    scheme = parsed.scheme or "http"
    host = parsed.hostname or default_host
    port = parsed.port or default_port
    return f"{scheme}://{host}:{port}", host, port


def is_cdp_url_available(cdp_url: str) -> bool:
    """Check whether a CDP endpoint is reachable."""
    normalized, host, port = normalize_cdp_url(cdp_url)
    if is_local_cdp_host(host):
        return _is_cdp_available(port)

    try:
        import httpx

        r = httpx.get(f"{normalized}/json/version", timeout=2.0)
        if r.status_code != 200:
            return False
        return _is_supported_cdp_version(r.json(), normalized)
    except Exception:
        return False


def _is_port_in_use(port: int) -> bool:
    """Check if a port is in use."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def _is_cdp_available(port: int) -> bool:
    """Check if a Playwright-compatible CDP browser is listening."""
    try:
        import httpx

        r = httpx.get(f"http://127.0.0.1:{port}/json/version", timeout=2.0)
        if r.status_code != 200:
            return False
        return _is_supported_cdp_version(r.json(), f"http://127.0.0.1:{port}")
    except Exception:
        return False


def _is_supported_cdp_version(data: dict, endpoint: str) -> bool:
    """Reject CDP endpoints that Playwright cannot manage."""
    browser = str(data.get("Browser") or "")
    user_agent = str(data.get("User-Agent") or "")
    websocket_url = data.get("webSocketDebuggerUrl")
    combined = f"{browser} {user_agent}"

    if not websocket_url:
        logger.debug(
            "[BROWSER LAUNCHER] CDP endpoint has no browser websocket"
        )
        return False

    if "Electron" in combined:
        logger.warning(
            "[BROWSER LAUNCHER] Ignoring Electron DevTools endpoint at %s; "
            "Browser Agent requires a managed Chrome/Chromium CDP browser.",
            endpoint,
        )
        return False

    if not any(
        token in combined
        for token in ("Chrome/", "Chromium", "HeadlessChrome/")
    ):
        logger.warning(
            "[BROWSER LAUNCHER] Ignoring unsupported CDP endpoint at %s: %s",
            endpoint,
            browser or user_agent or "unknown browser",
        )
        return False

    if not _supports_browser_context_management(str(websocket_url), endpoint):
        return False

    return True


def _supports_browser_context_management(
    websocket_url: str,
    endpoint: str,
) -> bool:
    """Probe the browser-level CDP socket for Playwright compatibility."""
    try:
        from websockets.sync.client import connect

        command = {
            "id": 1,
            "method": "Browser.setDownloadBehavior",
            "params": {"behavior": "default"},
        }
        with connect(websocket_url, open_timeout=2, close_timeout=1) as ws:
            ws.send(json.dumps(command))
            response = json.loads(ws.recv(timeout=2))
    except Exception as exc:
        logger.warning(
            "[BROWSER LAUNCHER] Could not validate CDP capabilities at %s: %s",
            endpoint,
            exc,
        )
        return False

    error = response.get("error")
    if error:
        message = error.get("message") if isinstance(error, dict) else error
        logger.warning(
            "[BROWSER LAUNCHER] Ignoring CDP endpoint at %s; "
            "it does not support browser context management: %s",
            endpoint,
            message,
        )
        return False

    return True


def _candidate_ports(preferred_port: int):
    yield preferred_port
    for port in range(FALLBACK_CDP_PORT_START, FALLBACK_CDP_PORT_END + 1):
        if port != preferred_port:
            yield port


def _find_playwright_cache_chromium() -> str | None:
    """Find a Chromium installed in the Playwright browser CACHE.

    camel-ai's TS hybrid-browser toolkit installs Chromium here via the Node
    Playwright even when the Python `playwright` package is absent (the
    standalone brain's normal case), so `sync_playwright()` above can't see it.
    Prefer the highest chromium-<build>; skip the headless-shell builds.
    """
    import glob

    system = platform.system()
    if system == "Darwin":
        root = os.path.expanduser("~/Library/Caches/ms-playwright")
        app_glob = os.path.join(root, "chromium-*", "chrome-mac*", "*.app")
    elif system == "Linux":
        root = os.path.expanduser("~/.cache/ms-playwright")
        bin_glob = os.path.join(root, "chromium-*", "chrome-linux", "chrome")
    elif system == "Windows":
        root = os.path.expandvars(
            r"%USERPROFILE%\AppData\Local\ms-playwright"
        )
        bin_glob = os.path.join(root, "chromium-*", "chrome-win", "chrome.exe")
    else:
        return None

    def _build_num(p: str) -> int:
        m = re.search(r"chromium-(\d+)", p)
        return int(m.group(1)) if m else 0

    candidates: list[str] = []
    if system == "Darwin":
        for app in glob.glob(app_glob):
            if "headless_shell" in app:
                continue
            # <name>.app/Contents/MacOS/<name>
            name = os.path.basename(app)[: -len(".app")]
            exe = os.path.join(app, "Contents", "MacOS", name)
            if os.access(exe, os.X_OK):
                candidates.append(exe)
    else:
        for exe in glob.glob(bin_glob):  # noqa: F821 - set on Linux/Windows
            if "headless_shell" not in exe and os.access(exe, os.X_OK):
                candidates.append(exe)

    if not candidates:
        return None
    candidates.sort(key=_build_num, reverse=True)
    return candidates[0]


def _find_chrome_executable() -> str | None:
    """Find Chrome or Chromium executable for launching with CDP."""
    system = platform.system()

    # 0. Explicit override wins (e.g. a bundled Chromium in a packaged build).
    override = os.environ.get("UNDISCLOSED_CHROME_PATH")
    if override and Path(override).exists():
        logger.debug(f"Using UNDISCLOSED_CHROME_PATH Chromium: {override}")
        return override

    # 1. Try Playwright's Chromium (most reliable, cross-platform)
    try:
        from playwright.sync_api import sync_playwright

        with sync_playwright() as p:
            path = p.chromium.executable_path
            if path and Path(path).exists():
                logger.debug(f"Using Playwright Chromium: {path}")
                return path
    except Exception as e:
        logger.debug(f"Playwright Chromium not available: {e}")

    # 1b. The Playwright browser CACHE (Node/camel installed it there even
    #     without python-playwright — the standalone brain's normal case).
    cached = _find_playwright_cache_chromium()
    if cached:
        logger.debug(f"Using Playwright-cache Chromium: {cached}")
        return cached

    # 2. Platform-specific paths
    if system == "Darwin":
        candidates = [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        ]
    elif system == "Linux":
        candidates = [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ]
    elif system == "Windows":
        candidates = [
            os.path.expandvars(
                r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"
            ),
            os.path.expandvars(
                r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
            ),
        ]
    else:
        candidates = []

    for path in candidates:
        if path and Path(path).exists():
            logger.debug(f"Using system Chrome: {path}")
            return path

    # 3. Try executable from PATH
    for name in ("google-chrome", "chromium", "chromium-browser", "chrome"):
        exe = _which(name)
        if exe:
            return exe

    return None


def _which(name: str) -> str | None:
    """Find executable in PATH."""
    for path in os.environ.get("PATH", "").split(os.pathsep):
        exe = Path(path) / name
        if exe.exists():
            return str(exe)
    return None


def _profile_dir(port: int) -> Path:
    return Path(os.path.expanduser(f"{PROFILE_ROOT}/cdp_brain_{port}"))


def _write_launch_record(profile_dir: Path, browser_pid: int) -> None:
    record = {"brain_pid": os.getpid(), "browser_pid": browser_pid}
    try:
        (profile_dir / LAUNCH_RECORD).write_text(json.dumps(record))
    except OSError as e:
        logger.debug(f"[BROWSER LAUNCHER] Launch record not written: {e}")


def _read_launch_record(profile_dir: Path) -> dict:
    try:
        record = json.loads((profile_dir / LAUNCH_RECORD).read_text())
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def _command_line(pid: int) -> str | None:
    """Command line of a pid, or None when ps cannot answer for it."""
    try:
        out = subprocess.run(
            ["ps", "-p", str(pid), "-o", "command="],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout if out.returncode == 0 else None


def _port_busy(profile_dir: Path) -> bool:
    port = profile_dir.name.removeprefix("cdp_brain_")
    return port.isdigit() and _is_port_in_use(int(port))


def _is_pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _signal_browser(pid: int, sig: int) -> bool:
    # start_new_session makes the browser a group leader, so a group signal
    # also reaches its renderer/GPU children
    try:
        os.killpg(pid, sig)
        return True
    except OSError:
        pass
    # a browser we did not launch has no group of its own
    try:
        os.kill(pid, sig)
        return True
    except OSError:
        return False


def _stop_browser(pid: int, proc: subprocess.Popen | None = None) -> bool:
    """Stop a managed browser. True once it is gone."""

    def gone() -> bool:
        # poll() also reaps our own child; a reaped child is gone even though
        # its pid can linger as a zombie that still answers signal 0
        if proc is not None:
            return proc.poll() is not None
        return not _is_pid_alive(pid)

    for sig, timeout in ((signal.SIGTERM, 5), (signal.SIGKILL, 1)):
        if gone():
            return True
        if not _signal_browser(pid, sig):
            return gone()
        deadline = time.monotonic() + timeout
        while not gone() and time.monotonic() < deadline:
            time.sleep(0.1)
    return gone()


def terminate_launched_browsers() -> None:
    """Stop the browsers this brain launched so none outlive it."""
    for proc in _launched_browsers:
        _stop_browser(proc.pid, proc)
    _launched_browsers.clear()


def sweep_stale_browsers() -> None:
    """Reap browsers left behind by a brain that died, and drop their profiles.

    Runs at brain startup, before anything is launched: a profile whose owning
    brain is gone is either unused (delete it) or still held by an orphaned
    browser from an earlier hard kill (stop it, then delete it).
    """
    for profile_dir in Path(os.path.expanduser(PROFILE_ROOT)).glob(
        "cdp_brain_*"
    ):
        record = _read_launch_record(profile_dir)
        brain_pid = record.get("brain_pid")
        if isinstance(brain_pid, int) and _is_pid_alive(brain_pid):
            continue

        browser_pid = record.get("browser_pid")
        if isinstance(browser_pid, int) and _is_pid_alive(browser_pid):
            logger.info(
                "[BROWSER LAUNCHER] Stopping orphaned browser %s "
                "(brain %s is gone)",
                browser_pid,
                brain_pid,
            )
            if not _stop_browser(browser_pid):
                continue

        if not record:
            # legacy dir with no stamp: only drop it when its port is unused
            port = profile_dir.name.removeprefix("cdp_brain_")
            if port.isdigit() and _is_port_in_use(int(port)):
                continue

        shutil.rmtree(profile_dir, ignore_errors=True)


def _launch_browser(
    executable: str, port: int, user_data_dir: str
) -> subprocess.Popen | None:
    """Launch browser with CDP enabled. Returns process or None on failure."""
    profile_dir = Path(user_data_dir).expanduser()
    profile_dir.mkdir(parents=True, exist_ok=True)

    args = [
        executable,
        f"--remote-debugging-port={port}",
        f"--user-data-dir={profile_dir}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-blink-features=AutomationControlled",
        "about:blank",
    ]

    try:
        proc = subprocess.Popen(
            args,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        _launched_browsers.append(proc)
        _write_launch_record(profile_dir, proc.pid)
        logger.info(
            f"[BROWSER LAUNCHER] Launched browser on port {port} (PID={proc.pid})"
        )
        return proc
    except Exception as e:
        logger.error(
            f"[BROWSER LAUNCHER] Failed to launch: {e}", exc_info=True
        )
        return None


def browser_launch_disabled() -> bool:
    """Whether managed browser auto-launch is turned off."""
    raw = os.environ.get("UNDISCLOSED_BRAIN_LAUNCH_BROWSER", "true")
    return raw.strip().lower() in ("false", "0", "no")


def launch_local_cdp_browser(cdp_url: str) -> str | None:
    """Start a managed browser for a dead local CDP endpoint.

    Returns the endpoint to connect to, or None when the endpoint is remote,
    auto-launch is disabled, or no browser could be started.
    """
    _, host, port = normalize_cdp_url(cdp_url)
    if not is_local_cdp_host(host):
        return None
    if browser_launch_disabled():
        logger.debug(
            "[BROWSER LAUNCHER] On-demand launch skipped: auto-launch disabled"
        )
        return None
    return ensure_cdp_browser_endpoint(port)


def ensure_cdp_browser_available(port: int = DEFAULT_CDP_PORT) -> bool:
    """
    Ensure a CDP-capable browser is running on the given port.

    If no browser is listening, attempts to launch Chrome/Chromium.
    Used in web mode when Electron is not available to provide CDP.

    Returns:
        True if CDP is available (either already running or newly launched),
        False otherwise.
    """
    # Check if auto-launch is disabled
    if browser_launch_disabled():
        logger.debug("[BROWSER LAUNCHER] Auto-launch disabled by env")
        return _is_cdp_available(port)

    # Already available
    if _is_cdp_available(port):
        logger.debug(
            f"[BROWSER LAUNCHER] CDP already available on port {port}"
        )
        return True

    # Port in use but not CDP (e.g. another service)
    if _is_port_in_use(port):
        logger.warning(
            f"[BROWSER LAUNCHER] Port {port} in use but not CDP. "
            "Another service may be using it."
        )
        return False

    # Launch browser
    executable = _find_chrome_executable()
    if not executable:
        logger.error(
            "[BROWSER LAUNCHER] No Chrome/Chromium found. "
            "Run: playwright install chromium"
        )
        return False

    proc = _launch_browser(executable, port, str(_profile_dir(port)))
    if not proc:
        return False

    # Poll for readiness (max 10s)
    import time

    for _ in range(20):
        time.sleep(0.5)
        if _is_cdp_available(port):
            logger.info(f"[BROWSER LAUNCHER] CDP ready on port {port}")
            return True

    logger.warning(
        "[BROWSER LAUNCHER] Browser launched but CDP not ready after 10s"
    )
    return False


def ensure_cdp_browser_endpoint(
    preferred_port: int = DEFAULT_CDP_PORT,
) -> str | None:
    """
    Ensure a managed CDP browser exists and return its endpoint.

    If the preferred port is occupied by Electron's own DevTools endpoint, use
    the next available local port instead of handing that endpoint to
    Playwright.
    """
    for port in _candidate_ports(preferred_port):
        if _is_cdp_available(port):
            return f"http://127.0.0.1:{port}"

        if _is_port_in_use(port):
            logger.warning(
                "[BROWSER LAUNCHER] Port %s is occupied by a non-managed "
                "or unsupported CDP endpoint; trying another port.",
                port,
            )
            continue

        if ensure_cdp_browser_available(port):
            return f"http://127.0.0.1:{port}"

    logger.error(
        "[BROWSER LAUNCHER] No available CDP browser port in %s-%s",
        preferred_port,
        FALLBACK_CDP_PORT_END,
    )
    return None
