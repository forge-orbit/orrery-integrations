"""Orrery In-Process Integration for Hermes Agent.

Hermes loads this directory as a native Python plugin (``plugin.yaml`` plus
``register(ctx)``). The Integration reports lifecycle transitions on a bounded
background queue, exposes the native ``orrery_wait_for_input`` tool, and offers
``hermes orrery setup`` to wire ``mcp_servers.orrery`` in ``config.yaml``.

Privacy: lifecycle reports read an allowlist only (``session_id``,
``old_session_id``, ``session_key``, ``parent_session_id``,
``child_session_id``, ``child_subagent_id``, ``child_role``, and ``model``).
Prompts, transcripts, tool arguments, tool results, subagent goals/summaries,
and error text are never read, logged, or transmitted.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import importlib.metadata
from pathlib import Path
from typing import Dict, Optional, Tuple

from .credentials import CredentialError, redact, resolve_credentials
from .hooks import (
    HARNESS,
    HOOK_NAMES,
    HOOK_PATH,
    HOOK_SCHEMA,
    HookReporter,
    register_hooks,
)
from .setup_cli import SetupError, apply_setup, register_cli, setup_command, update_config_text
from .version import __version__
from .wait_tool import (
    WAIT_TOOL_SCHEMA,
    McpClient,
    OrreryMcpError,
    handle_wait_tool,
    wait_for_input,
)

SETUP_COMMAND = "orrery"
SKILL_NAME = "orrery-workflow"
SKILL_PATH = Path(__file__).resolve().parent / "skills" / SKILL_NAME / "SKILL.md"

__all__ = [
    "HARNESS",
    "HOOK_NAMES",
    "HOOK_PATH",
    "HOOK_SCHEMA",
    "SETUP_COMMAND",
    "SKILL_NAME",
    "SKILL_PATH",
    "WAIT_TOOL_SCHEMA",
    "__version__",
    "register",
]


def _parse_skill_frontmatter(path: Path) -> Tuple[str, Dict[str, str]]:
    """Parse minimal flat YAML frontmatter from a bundled SKILL.md."""
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    frontmatter: Dict[str, str] = {}
    if lines and lines[0].strip() == "---":
        for line in lines[1:]:
            if line.strip() == "---":
                break
            if ":" not in line:
                continue
            key, value = line.split(":", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key:
                frontmatter[key] = value
    return frontmatter.get("description", ""), frontmatter


def _harness_version() -> Optional[str]:
    """The installed Hermes distribution version, when it is discoverable."""
    try:
        return importlib.metadata.version("hermes-agent")
    except importlib.metadata.PackageNotFoundError:
        return None
    except Exception:
        return None


def register(ctx: object, reporter: Optional[HookReporter] = None) -> None:
    """Wire the Orrery tool, observer hooks, and setup command into Hermes.

    ``reporter`` is an optional injection point for tests and embedders; Hermes
    always calls ``register(ctx)`` and gets a fresh background reporter.
    """
    active_reporter = reporter or HookReporter(harness_version=_harness_version())

    if hasattr(ctx, "register_tool"):
        ctx.register_tool(
            name=WAIT_TOOL_SCHEMA["name"],
            toolset="orrery",
            schema=WAIT_TOOL_SCHEMA,
            handler=handle_wait_tool,
            description=WAIT_TOOL_SCHEMA["description"],
        )

    if hasattr(ctx, "register_hook"):
        register_hooks(ctx, active_reporter)

    if hasattr(ctx, "register_cli_command"):
        ctx.register_cli_command(
            name=SETUP_COMMAND,
            help="Configure Orrery for Hermes",
            setup_fn=register_cli,
        )

    if hasattr(ctx, "register_skill") and SKILL_PATH.is_file():
        description, frontmatter = _parse_skill_frontmatter(SKILL_PATH)
        ctx.register_skill(
            name=SKILL_NAME,
            path=SKILL_PATH,
            description=description,
            frontmatter=frontmatter,
        )


__all__ += [
    "CredentialError",
    "McpClient",
    "OrreryMcpError",
    "SetupError",
    "apply_setup",
    "handle_wait_tool",
    "redact",
    "resolve_credentials",
    "setup_command",
    "update_config_text",
    "wait_for_input",
]
