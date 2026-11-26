# Copyright (c) 2026 Simon Ugorji
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0

import pytest

from app.agent.factory.toolkit_assembler import (
    ToolkitAssembly,
    _mcp_tools_by_server,
)
from app.agent.tool_rag import _is_core

pytestmark = pytest.mark.unit


class _Tool:
    def __init__(self, name: str) -> None:
        self._name = name

    def get_function_name(self) -> str:
        return self._name

    def get_function_schema(self, format_type=None):
        return {"name": self._name}


class _Client:
    def __init__(self, tools: list[_Tool]) -> None:
        self._tools = tools

    def get_tools(self) -> list[_Tool]:
        return self._tools


class _Toolkit:
    """Mimics MCPToolkit: clients in config order, tools deduped on the way out."""

    def __init__(self, clients: list[_Client]) -> None:
        self.clients = clients

    def get_tools(self) -> list[_Tool]:
        seen: set[str] = set()
        out: list[_Tool] = []
        for client in self.clients:
            for tool in client.get_tools():
                name = tool.get_function_name()
                if name in seen:
                    continue
                seen.add(name)
                out.append(tool)
        return out


def _toolkit() -> _Toolkit:
    return _Toolkit(
        [
            _Client([_Tool("create_task"), _Tool("list_tasks")]),
            _Client([_Tool("send_email"), _Tool("create_task")]),
        ]
    )


CONFIG = {"mcpServers": {"Asana": {}, "Gmail": {}}}


def test_tools_are_grouped_by_the_server_that_serves_them():
    grouped = _mcp_tools_by_server(_toolkit(), CONFIG)

    assert set(grouped) == {"MCP:Asana", "MCP:Gmail"}
    assert [t.get_function_name() for t in grouped["MCP:Asana"]] == [
        "create_task",
        "list_tasks",
    ]
    assert [t.get_function_name() for t in grouped["MCP:Gmail"]] == [
        "send_email"
    ]


def test_a_duplicate_tool_name_belongs_to_the_first_server():
    grouped = _mcp_tools_by_server(_toolkit(), CONFIG)
    gmail = [t.get_function_name() for t in grouped["MCP:Gmail"]]
    assert "create_task" not in gmail


def test_assembly_tags_per_server_and_keeps_mcp_out_of_core():
    assembly = ToolkitAssembly()
    for capability, tools in _mcp_tools_by_server(_toolkit(), CONFIG).items():
        assembly.add_tools(tools, capability)

    assert {tool._toolkit_name for tool in assembly.tools} == {
        "MCP:Asana",
        "MCP:Gmail",
    }
    assert set(assembly.tool_names) == {"MCP:Asana", "MCP:Gmail"}
    # User-supplied server names must never be pinned as core.
    assert not any(_is_core(tool) for tool in assembly.tools)
