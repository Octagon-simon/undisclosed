# Copyright (c) 2026 Simon Ugorji
# SPDX-License-Identifier: Apache-2.0

"""Juice design toolkit.

Turns a short brief into one self-contained HTML design via the Juice API, then
saves that HTML into the workspace. A page takes one to three minutes, so the
flow is three calls: create, wait, save.

Enabled only when a JUICE_API_KEY is set.
"""

from __future__ import annotations

import asyncio
import logging
import time
from pathlib import Path
from typing import Any

import httpx
from camel.toolkits import BaseToolkit, FunctionTool

from app.agent.toolkit.abstract_toolkit import AbstractToolkit
from app.component.environment import env
from app.service.task import Agents

logger = logging.getLogger("juice_toolkit")

DEFAULT_BASE_URL = "https://api.tryjuice.ai/v1"
DEFAULT_MODEL = "juice-1"
POLL_INTERVAL_SECONDS = 5.0
MAX_WAIT_SECONDS = 240
FINISHED_STATUSES = {"completed", "failed", "canceled"}


def _base_url() -> str:
    return env("JUICE_API_URL", DEFAULT_BASE_URL).rstrip("/")


def _error(resp: httpx.Response) -> dict[str, Any]:
    try:
        body = resp.json()
    except ValueError:
        body = {}
    error = body.get("error") or {}
    message = error.get("message") or resp.text[:200]
    code = error.get("code") or ""

    if resp.status_code == 401:
        return {"error": "Juice rejected the API key (401). Check JUICE_API_KEY."}
    if resp.status_code == 402:
        billing = (error.get("details") or {}).get("billing_url")
        return {
            "error": "Juice is out of credits (402). Nothing was created.",
            "billing_url": billing,
        }
    if resp.status_code == 403 and code == "REQUEST_NOT_ALLOWED":
        return {"error": f"Juice refused this brief (403): {message}"}
    if resp.status_code == 429:
        return {"error": "Juice already has 12 jobs running (429). Retry shortly."}
    return {"error": f"Juice request failed ({resp.status_code}): {message}"}


def _summary(data: dict[str, Any]) -> dict[str, Any]:
    stage = (data.get("stages") or {}).get("page") or {}
    summary: dict[str, Any] = {
        "id": data.get("id"),
        "status": data.get("status"),
        "title": data.get("title"),
        "page_status": stage.get("status"),
    }
    error = data.get("error") or {}
    if error.get("message"):
        summary["error"] = error["message"]
    return summary


class JuiceToolkit(BaseToolkit, AbstractToolkit):
    """Create, poll and save a Juice design."""

    agent_name: str = Agents.single_agent

    def __init__(
        self,
        api_task_id: str,
        working_directory: str = "",
        timeout: float | None = None,
    ):
        super().__init__(timeout)
        self.api_task_id = api_task_id
        self.working_directory = working_directory

    @classmethod
    def get_can_use_tools(
        cls, api_task_id: str, working_directory: str = ""
    ) -> list[FunctionTool]:
        if env("JUICE_API_KEY"):
            return cls(api_task_id, working_directory).get_tools()
        return []

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {env('JUICE_API_KEY', '')}",
            "Content-Type": "application/json",
        }

    async def create_design(self, prompt: str) -> dict[str, Any]:
        """Start a Juice design job from a plain-language brief.

        Args:
            prompt (str): What to design, in plain words. Say what it is,
                who it is for, and the facts to show (names, prices, dates).

        Returns:
            dict[str, Any]: generation id and status, or an error.
        """
        prompt = (prompt or "").strip()
        if not prompt:
            return {"error": "prompt is empty"}
        payload = {"prompt": prompt, "model": env("JUICE_MODEL", DEFAULT_MODEL)}
        try:
            async with httpx.AsyncClient(timeout=60.0) as client:
                resp = await client.post(
                    f"{_base_url()}/generations",
                    headers=self._headers(),
                    json=payload,
                )
        except Exception as exc:  # noqa: BLE001
            return {"error": f"Juice request failed: {exc}"}
        if resp.status_code >= 400:
            return _error(resp)
        return _summary(resp.json())

    async def wait_for_design(
        self, generation_id: str, timeout_seconds: int = 60
    ) -> dict[str, Any]:
        """Poll a Juice job until it finishes or the wait runs out.

        Args:
            generation_id (str): The id returned by create_design.
            timeout_seconds (int): How long to wait before returning, default
                60, capped at 240. Call again if the job is still running.

        Returns:
            dict[str, Any]: current status, or an error.
        """
        wait = max(0, min(int(timeout_seconds), MAX_WAIT_SECONDS))
        deadline = time.monotonic() + wait
        try:
            async with httpx.AsyncClient(timeout=30.0) as client:
                while True:
                    resp = await client.get(
                        f"{_base_url()}/generations/{generation_id}",
                        headers=self._headers(),
                    )
                    if resp.status_code >= 400:
                        return _error(resp)
                    summary = _summary(resp.json())
                    if (
                        summary["status"] in FINISHED_STATUSES
                        or time.monotonic() >= deadline
                    ):
                        return summary
                    await asyncio.sleep(POLL_INTERVAL_SECONDS)
        except Exception as exc:  # noqa: BLE001
            return {"error": f"Juice request failed: {exc}"}

    async def save_design_html(
        self, generation_id: str, output_path: str = ""
    ) -> dict[str, Any]:
        """Download a finished design and write its HTML to disk.

        Args:
            generation_id (str): The id returned by create_design.
            output_path (str): Where to write the file. Relative paths resolve
                against the workspace. Defaults to designs/juice-<id>.html.

        Returns:
            dict[str, Any]: the written path and size, or an error.
        """
        try:
            async with httpx.AsyncClient(
                timeout=60.0, follow_redirects=True
            ) as client:
                resp = await client.get(
                    f"{_base_url()}/generations/{generation_id}/html",
                    headers=self._headers(),
                )
        except Exception as exc:  # noqa: BLE001
            return {"error": f"Juice request failed: {exc}"}
        if resp.status_code >= 400:
            return _error(resp)

        base = self.working_directory or str(Path.cwd())
        path = (
            Path(output_path)
            if output_path
            else Path("designs") / f"juice-{generation_id}.html"
        )
        if not path.is_absolute():
            path = Path(base) / path
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(resp.text, encoding="utf-8")
        except OSError as exc:
            return {"error": f"Could not write {path}: {exc}"}
        return {"path": str(path), "bytes": len(resp.content)}

    def get_tools(self) -> list[FunctionTool]:
        return [
            FunctionTool(self.create_design),
            FunctionTool(self.wait_for_design),
            FunctionTool(self.save_design_html),
        ]
