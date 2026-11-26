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

import pytest

from app.agent.tool_rag import (
    ToolRAGSelector,
    _core_toolkit_names,
    _router_task_message,
)

pytestmark = pytest.mark.unit

_COVERAGE_TOOLS = ("coverage_gap_plan", "run_tests", "read_test_skill")


class _FakeTool:
    def __init__(self, name: str, toolkit: str) -> None:
        self._toolkit_name = toolkit
        self._name = name

    def get_function_name(self) -> str:
        return self._name

    def get_function_schema(self, format_type=None):
        return {
            "name": self._name,
            "description": "fake",
            "parameters": {"type": "object", "properties": {}},
        }


def test_test_runner_is_an_always_on_core_toolkit():
    assert "Test Runner Toolkit" in _core_toolkit_names()

    tools = [_FakeTool(name, "Test Runner Toolkit") for name in _COVERAGE_TOOLS]
    selector = ToolRAGSelector(tools)

    # Core, not retrievable: a coverage check must never need load_capability
    # or a query that happens to embed close to "coverage".
    assert selector.core_names == set(_COVERAGE_TOOLS)
    assert selector.loadable_toolkits() == {}


def test_core_toolkit_names_reports_only_present_core_toolkits():
    tools = [
        _FakeTool("run_tests", "Test Runner Toolkit"),
        _FakeTool("read_file", "File Toolkit"),
        _FakeTool("browser_visit_page", "Browser Toolkit"),
        _FakeTool("orphan", ""),
    ]
    selector = ToolRAGSelector(tools)

    assert selector.core_toolkit_names() == ["File Toolkit", "Test Runner Toolkit"]


def test_router_prompt_names_the_always_available_toolkits():
    prompt = _router_task_message(
        "Add a test for the parser",
        "",
        "- MCP:filesystem: read_file, write_file",
        ["File Toolkit", "Test Runner Toolkit"],
    )

    # the fix for the router answering a listed connector for built-in work
    assert "never name these" in prompt
    assert "File Toolkit, Test Runner Toolkit" in prompt
    assert "reply 'none'" in prompt
    assert "MCP:filesystem" in prompt


def test_router_prompt_keeps_context_and_drops_an_empty_builtin_block():
    prompt = _router_task_message(
        "what about the second page?",
        "user: opened the invoice",
        "- Browser Toolkit: browser_visit_page",
        [],
    )

    assert "Recent context:\nuser: opened the invoice" in prompt
    assert "never name these" not in prompt
    assert prompt.index("Recent context:") < prompt.index("Available capabilities:")
