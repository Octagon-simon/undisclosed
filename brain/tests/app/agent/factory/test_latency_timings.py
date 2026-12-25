# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

import asyncio
import logging
from unittest.mock import MagicMock

import pytest

from app.agent.factory import single_agent as sa_mod
from app.agent.factory import toolkit_assembler as ta_mod
from app.model.chat import Chat
from app.service import mcp_config as mcp_config_mod
from app.service.task import TaskLock, task_locks

pytestmark = pytest.mark.unit


def _chat(sample_chat_data):
    return Chat(
        **{
            **sample_chat_data,
            "model_platform": "aws-bedrock-converse",
            "model_type": "claude-opus-4-7",
            "api_key": "test_key",
            "api_url": "https://bedrock.local/v1",
            "installed_mcp": {
                "mcpServers": {"fake": {"command": "node", "args": ["f.js"]}}
            },
            "toolkit_config": None,
        }
    )


def _latency_lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if "[latency]" in r.getMessage()]


@pytest.mark.asyncio
async def test_mcp_connect_latency_line(
    sample_chat_data, monkeypatch, tmp_path, caplog
):
    options = _chat(sample_chat_data)
    monkeypatch.setitem(
        task_locks,
        options.project_id,
        TaskLock(options.project_id, asyncio.Queue(), {}),
    )
    monkeypatch.setenv("file_save_path", str(tmp_path))
    monkeypatch.setenv("browser_port", "9222")
    #the local ~/.undisclosed/mcp.json also merges in; pin it so the count is fixed
    monkeypatch.setattr(mcp_config_mod, "read_mcp_config", lambda: {"mcpServers": {}})

    class FakeToolkit:
        def __init__(self, **kwargs):
            pass

        is_connected = True

        async def connect(self):
            await asyncio.sleep(0.05)

        async def disconnect(self):
            pass

    monkeypatch.setattr("app.agent.tools.MCPToolkit", FakeToolkit)
    monkeypatch.setattr(
        ta_mod, "_mcp_tools_by_server", lambda toolkit, cfg: {"Fake": [1, 2, 3]}
    )

    with caplog.at_level(logging.INFO):
        await ta_mod.assemble_single_agent_toolkits(
            options,
            task_id=options.task_id,
            working_directory=str(tmp_path),
            hands=None,
            can_delegate=True,
        )

    lines = _latency_lines(caplog)
    assert lines, "no [latency] line emitted"
    assert "mcp connect" in lines[0]
    assert "1/1 servers, 3 tools" in lines[0]

    from app.agent.tools import reset_mcp_toolkits

    reset_mcp_toolkits()


@pytest.mark.asyncio
async def test_agent_build_latency_line(
    sample_chat_data, monkeypatch, tmp_path, caplog
):
    options = _chat(sample_chat_data)
    assembly = MagicMock()
    assembly.tools = []
    assembly.tool_names = set()
    assembly.toolkits_to_register_agent = []
    assembly.deferred_capabilities = {}

    async def fake_assemble(*args, **kwargs):
        return assembly

    monkeypatch.setattr(sa_mod, "assemble_single_agent_toolkits", fake_assemble)
    monkeypatch.setattr(sa_mod, "tool_rag_enabled", lambda: False)
    monkeypatch.setattr(sa_mod, "agent_model", lambda *a, **k: MagicMock())
    monkeypatch.setattr(sa_mod, "get_working_directory", lambda o: str(tmp_path))

    with caplog.at_level(logging.INFO):
        await sa_mod.single_agent(options, task_id=options.task_id)

    lines = _latency_lines(caplog)
    assert lines, "no [latency] line emitted"
    assert "agent build" in lines[0]
