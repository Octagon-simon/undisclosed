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

import asyncio
import json
import logging
import os
import sys

from camel.toolkits import MCPToolkit

from app.agent.toolkit.abstract_toolkit import AbstractToolkit
from app.agent.toolkit.audio_analysis_toolkit import AudioAnalysisToolkit
from app.agent.toolkit.excel_toolkit import ExcelToolkit
from app.agent.toolkit.figma_toolkit import FigmaToolkit
from app.agent.toolkit.file_write_toolkit import FileToolkit
from app.agent.toolkit.github_toolkit import GithubToolkit
from app.agent.toolkit.google_calendar_toolkit import GoogleCalendarToolkit
from app.agent.toolkit.google_drive_mcp_toolkit import GoogleDriveMCPToolkit
from app.agent.toolkit.google_gmail_mcp_toolkit import GoogleGmailMCPToolkit
from app.agent.toolkit.juice_toolkit import JuiceToolkit
from app.agent.toolkit.lark_toolkit import LarkToolkit
from app.agent.toolkit.linkedin_toolkit import LinkedInToolkit
from app.agent.toolkit.mcp_search_toolkit import McpSearchToolkit
from app.agent.toolkit.mongodb_toolkit import MongoDBToolkit
from app.agent.toolkit.notion_mcp_toolkit import NotionMCPToolkit
from app.agent.toolkit.openai_image_toolkit import OpenAIImageToolkit
from app.agent.toolkit.pptx_toolkit import PPTXToolkit
from app.agent.toolkit.rag_toolkit import RAGToolkit
from app.agent.toolkit.reddit_toolkit import RedditToolkit
from app.agent.toolkit.remote_sub_agent_toolkit import RemoteSubAgentToolkit
from app.agent.toolkit.search_toolkit import SearchToolkit
from app.agent.toolkit.slack_toolkit import SlackToolkit
from app.agent.toolkit.terminal_toolkit import TerminalToolkit
from app.agent.toolkit.twitter_toolkit import TwitterToolkit
from app.agent.toolkit.video_analysis_toolkit import VideoAnalysisToolkit
from app.agent.toolkit.video_download_toolkit import VideoDownloaderToolkit
from app.agent.toolkit.whatsapp_toolkit import WhatsAppToolkit
from app.component.environment import env
from app.hands.interface import IHands
from app.model.chat import McpServers

logger = logging.getLogger(__name__)

# Toolkits depending on terminal hand
TERMINAL_DEPENDENT_TOOLKITS = frozenset({"terminal_toolkit"})

# Toolkits depending on browser hand
BROWSER_DEPENDENT_TOOLKITS = (
    frozenset()
)  # hybrid_browser not in get_toolkits dict


async def get_toolkits(
    tools: list[str],
    agent_name: str,
    api_task_id: str,
    hands: IHands | None = None,
):
    logger.info(
        f"Getting toolkits for agent: {agent_name}, "
        f"task: {api_task_id}, tools: {tools}"
    )
    toolkits = {
        "audio_analysis_toolkit": AudioAnalysisToolkit,
        "openai_image_toolkit": OpenAIImageToolkit,
        "excel_toolkit": ExcelToolkit,
        "figma_toolkit": FigmaToolkit,
        "file_write_toolkit": FileToolkit,
        "github_toolkit": GithubToolkit,
        "google_calendar_toolkit": GoogleCalendarToolkit,
        "google_drive_mcp_toolkit": GoogleDriveMCPToolkit,
        "google_gmail_mcp_toolkit": GoogleGmailMCPToolkit,
        "juice_toolkit": JuiceToolkit,
        "linkedin_toolkit": LinkedInToolkit,
        "lark_toolkit": LarkToolkit,
        "mcp_search_toolkit": McpSearchToolkit,
        "mongodb_toolkit": MongoDBToolkit,
        "notion_mcp_toolkit": NotionMCPToolkit,
        "pptx_toolkit": PPTXToolkit,
        "rag_toolkit": RAGToolkit,
        "reddit_toolkit": RedditToolkit,
        "remote_sub_agent_toolkit": RemoteSubAgentToolkit,
        "search_toolkit": SearchToolkit,
        "slack_toolkit": SlackToolkit,
        "terminal_toolkit": TerminalToolkit,
        "twitter_toolkit": TwitterToolkit,
        "video_analysis_toolkit": VideoAnalysisToolkit,
        "video_download_toolkit": VideoDownloaderToolkit,
        "whatsapp_toolkit": WhatsAppToolkit,
    }
    res = []
    for item in tools:
        if item in toolkits:
            # Filter by Brain capabilities
            if hands is not None:
                if (
                    item in TERMINAL_DEPENDENT_TOOLKITS
                    and not hands.can_execute_terminal()
                ):
                    logger.info(
                        f"Skipping {item} for {agent_name}: no terminal hand"
                    )
                    continue
                if (
                    item in BROWSER_DEPENDENT_TOOLKITS
                    and not hands.can_use_browser()
                ):
                    logger.info(
                        f"Skipping {item} for {agent_name}: no browser hand"
                    )
                    continue
            toolkit: AbstractToolkit = toolkits[item]
            toolkit.agent_name = agent_name
            toolkit_tools = toolkit.get_can_use_tools(api_task_id)
            toolkit_tools = (
                await toolkit_tools
                if asyncio.iscoroutine(toolkit_tools)
                else toolkit_tools
            )
            res.extend(toolkit_tools)
        else:
            logger.warning(f"Toolkit {item} not found for agent {agent_name}")
    return res


_mcp_toolkits: dict[str, tuple[asyncio.AbstractEventLoop, MCPToolkit]] = {}
_mcp_connect_locks: dict[str, asyncio.Lock] = {}


def _mcp_config_key(config_dict: dict) -> str:
    return json.dumps(config_dict, sort_keys=True, default=str)


async def connect_mcp_toolkit(
    config_dict: dict,
    *,
    connect_timeout: float | None = None,
    **toolkit_options,
) -> MCPToolkit:
    """Connect one MCPToolkit per server config and reuse the live connection."""
    key = _mcp_config_key(config_dict)
    lock = _mcp_connect_locks.setdefault(key, asyncio.Lock())
    async with lock:
        loop = asyncio.get_running_loop()
        cached = _mcp_toolkits.get(key)
        if cached is not None:
            cached_loop, toolkit = cached
            if cached_loop is loop and toolkit.is_connected:
                return toolkit
            _mcp_toolkits.pop(key, None)

        options = {
            "config_dict": config_dict,
            "timeout": 180,
            **toolkit_options,
        }
        toolkit = MCPToolkit(**options)
        try:
            if connect_timeout is not None:
                await asyncio.wait_for(
                    toolkit.connect(), timeout=connect_timeout
                )
            else:
                await toolkit.connect()
        except BaseException:
            try:
                await asyncio.wait_for(toolkit.disconnect(), timeout=5)
            except Exception:
                pass
            raise
        _mcp_toolkits[key] = (loop, toolkit)
        return toolkit


async def disconnect_mcp_toolkits() -> None:
    """Close cached MCP connections so their stdio servers exit with the brain."""
    entries = list(_mcp_toolkits.values())
    _mcp_toolkits.clear()
    for _loop, toolkit in entries:
        try:
            await asyncio.wait_for(toolkit.disconnect(), timeout=5)
        except Exception:
            logger.warning("MCP toolkit disconnect failed", exc_info=True)


def reset_mcp_toolkits() -> None:
    """Drop cached MCP toolkits without closing them (tests only)."""
    _mcp_toolkits.clear()
    _mcp_connect_locks.clear()


async def get_mcp_tools(
    mcp_server: McpServers,
    hands: IHands | None = None,
):
    logger.info(
        f"Getting MCP tools for {len(mcp_server['mcpServers'])} servers"
    )
    if len(mcp_server["mcpServers"]) == 0:
        return []

    # Filter by mcp hand capability
    mcp_servers = mcp_server["mcpServers"]
    if hands is not None:
        filtered = {
            name: cfg
            for name, cfg in mcp_servers.items()
            if hands.can_use_mcp(name)
        }
        if len(filtered) == 0:
            logger.info(
                "No MCP servers allowed by mcp hand, skipping MCP tools"
            )
            return []
        mcp_server = {**mcp_server, "mcpServers": filtered}

    # Ensure unified auth directory for all mcp-remote servers to avoid
    # re-authentication on each task
    config_dict = {**mcp_server}
    for server_config in config_dict["mcpServers"].values():
        if "env" not in server_config:
            server_config["env"] = {}
        # Set global auth directory to persist authentication across tasks
        if "MCP_REMOTE_CONFIG_DIR" not in server_config["env"]:
            server_config["env"]["MCP_REMOTE_CONFIG_DIR"] = env(
                "MCP_REMOTE_CONFIG_DIR", os.path.expanduser("~/.mcp-auth")
            )

    # Bound the connect so a single misbehaving server can't wedge the whole
    # chat. The failure mode: a server needing interactive OAuth (e.g. Asana)
    # prints an authorize URL and its mcp-remote subprocess sits at "Waiting for
    # authorization…"; `connect()` then never returns. In a HEADLESS env (Docker,
    # or Linux with no DISPLAY) nobody can complete that OAuth, so we fail fast
    # and skip MCP for this turn rather than hang forever. On a desktop host a
    # browser can pop for auth, so we allow longer. Tunable via env.
    def _headless() -> bool:
        try:
            from app.hands.capabilities import _is_running_in_docker

            if _is_running_in_docker():
                return True
        except Exception:
            pass
        return sys.platform.startswith("linux") and not os.environ.get("DISPLAY")

    connect_timeout = float(
        env("MCP_CONNECT_TIMEOUT_HEADLESS", "20")
        if _headless()
        else env("MCP_CONNECT_TIMEOUT", "90")
    )

    try:
        try:
            mcp_toolkit = await connect_mcp_toolkit(
                config_dict, connect_timeout=connect_timeout
            )
        except TimeoutError:
            logger.warning(
                "MCP connect exceeded %.0fs — a server is likely awaiting "
                "interactive OAuth we can't complete here (headless=%s). "
                "Skipping MCP tools for this turn so the chat isn't wedged; "
                "authorize or disable that server to enable its tools.",
                connect_timeout,
                _headless(),
            )
            return []

        logger.info(
            f"Successfully connected to MCP toolkit with "
            f"{len(mcp_server['mcpServers'])} servers"
        )
        # A remote MCP server (e.g. Asana via mcp-remote's streamable-http) can
        # finish `connect()` before its tool list is FULLY populated — the
        # session is still handshaking / reconnecting ("GET stream disconnected,
        # reconnecting"), so it enumerates tools INCREMENTALLY. Reading once (or
        # returning on the first non-empty read) yields a PARTIAL toolset: the
        # agent then sees some Asana tools but not the one it needs (e.g. the
        # task-LISTING read tool), and falls back to opening a browser. So poll
        # until the tool count STABILIZES (unchanged across consecutive reads),
        # not merely non-empty, up to MCP_TOOL_ENUM_WAIT.
        enum_deadline = asyncio.get_event_loop().time() + float(
            env("MCP_TOOL_ENUM_WAIT", "10")
        )
        tools = mcp_toolkit.get_tools()
        stable_reads = 0
        prev_count = len(tools)
        while (
            mcp_toolkit.is_connected
            and asyncio.get_event_loop().time() < enum_deadline
            # Keep waiting until we have SOME tools and the count has held
            # steady for two consecutive polls (enumeration settled).
            and (not tools or stable_reads < 2)
        ):
            await asyncio.sleep(0.5)
            tools = mcp_toolkit.get_tools()
            count = len(tools)
            stable_reads = stable_reads + 1 if count == prev_count else 0
            prev_count = count
        if tools:
            tool_names = [
                (
                    tool.get_function_name()
                    if hasattr(tool, "get_function_name")
                    else str(tool)
                )
                for tool in tools
            ]
            logging.debug(f"MCP tool names: {tool_names}")
        else:
            logger.warning(
                "MCP server(s) connected but exposed NO tools after waiting "
                "(unstable session / still enumerating). The agent will see no "
                "MCP tools this turn; retry the request, or re-check the "
                "connector's auth."
            )
        return tools
    except asyncio.CancelledError:
        logger.info("MCP connection cancelled during get_mcp_tools")
        return []
    except Exception as e:
        logger.error(f"Failed to connect MCP toolkit: {e}", exc_info=True)
        return []
