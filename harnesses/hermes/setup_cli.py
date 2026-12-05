"""``hermes orrery setup``: safely wire ``mcp_servers.orrery`` in config.yaml.

Hermes native plugins cannot declare MCP servers from ``plugin.yaml``, so this
helper adds or updates exactly one ``mcp_servers.orrery`` block and leaves every
other line untouched. The block carries only ``${ORRERY_URL}`` and
``Bearer ${ORRERY_API_KEY}`` placeholders; no secret is ever written.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path
from typing import Optional, Sequence

from .version import __version__

__all__ = [
    "SETUP_BLOCK",
    "SetupError",
    "apply_setup",
    "build_parser",
    "default_config_path",
    "main",
    "register_cli",
    "render_setup_block",
    "setup_command",
    "update_config_text",
]

_TOP_LEVEL = re.compile(r"^(?P<key>[A-Za-z0-9_.-]+)\s*:(?P<value>.*)$")
_COMMENT = re.compile(r"^(\s*)#")
_ORRERY_KEY = re.compile(r"^(?P<indent>[ \t]+)orrery\s*:.*$")


class SetupError(RuntimeError):
    """A config.yaml shape this helper refuses to rewrite."""


def default_config_path() -> Path:
    """``$HERMES_HOME/config.yaml`` or ``~/.hermes/config.yaml``."""
    home = os.environ.get("HERMES_HOME")
    base = Path(home).expanduser() if home else Path.home() / ".hermes"
    return base / "config.yaml"


def _indent_of(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _is_ignorable(line: str) -> bool:
    return not line.strip() or _COMMENT.match(line) is not None


def _server_lines(indent: str) -> list[str]:
    return [
        f"{indent}orrery:",
        f'{indent}  url: "${{ORRERY_URL}}/mcp"',
        f"{indent}  headers:",
        f'{indent}    Authorization: "Bearer ${{ORRERY_API_KEY}}"',
        f"{indent}  timeout: 300",
    ]


SETUP_BLOCK = "mcp_servers:\n" + "\n".join(_server_lines("  ")) + "\n"


def render_setup_block() -> str:
    """The canonical, secret-free ``mcp_servers.orrery`` block."""
    return SETUP_BLOCK


def _find_top_level(lines: Sequence[str], key: str) -> Optional[int]:
    for index, line in enumerate(lines):
        if _COMMENT.match(line):
            continue
        match = _TOP_LEVEL.match(line)
        if match is not None and match.group("key") == key:
            return index
    return None


def _block_end(lines: Sequence[str], start: int) -> int:
    """The first line after ``start`` that belongs to another top-level key."""
    index = start + 1
    while index < len(lines):
        line = lines[index]
        if _is_ignorable(line):
            index += 1
            continue
        if _indent_of(line) == 0 and not line.lstrip().startswith("-"):
            break
        index += 1
    return index


def _child_indent(lines: Sequence[str], start: int, end: int) -> str:
    for line in lines[start + 1:end]:
        if _is_ignorable(line):
            continue
        indent = _indent_of(line)
        if indent > 0:
            return " " * indent
    return "  "


def update_config_text(text: str) -> str:
    """Return ``text`` with one canonical ``mcp_servers.orrery`` block.

    Only the ``mcp_servers`` block is inspected. Unrelated keys, comments,
    ordering, and server entries are preserved byte-for-byte otherwise.
    """
    lines = text.splitlines()
    index = _find_top_level(lines, "mcp_servers")

    if index is None:
        base = text.rstrip()
        prefix = f"{base}\n\n" if base else ""
        return f"{prefix}{SETUP_BLOCK}"

    line = lines[index]
    match = _TOP_LEVEL.match(line)
    value = (match.group("value") if match is not None else "").strip()
    comment = ""
    if value.startswith("#"):
        comment = f"  {value}"
        value = ""
    if value in ("{}", "{ }"):
        value = ""
    if value:
        raise SetupError(
            "mcp_servers must be a block mapping; refusing to rewrite an inline YAML value."
        )
    lines[index] = f"mcp_servers:{comment}"

    end = _block_end(lines, index)
    indent = _child_indent(lines, index, end)
    server = _server_lines(indent)

    orrery_index = None
    for position in range(index + 1, end):
        candidate = lines[position]
        if _is_ignorable(candidate):
            continue
        match = _ORRERY_KEY.match(candidate)
        if match is not None and len(match.group("indent")) == len(indent):
            orrery_index = position
            break

    if orrery_index is None:
        insert_at = index + 1
        for position in range(index + 1, end):
            # Stop before comments that describe the following top-level key.
            if lines[position].strip() and not _COMMENT.match(lines[position]):
                insert_at = position + 1
        lines[insert_at:insert_at] = server
    else:
        stop = orrery_index + 1
        while stop < end:
            candidate = lines[stop]
            if _is_ignorable(candidate):
                stop += 1
                continue
            if _indent_of(candidate) <= len(indent):
                break
            stop += 1
        # Keep comments and blank lines that immediately follow the block.
        while stop > orrery_index + 1 and (
            _COMMENT.match(lines[stop - 1]) or not lines[stop - 1].strip()
        ):
            stop -= 1
        lines[orrery_index:stop] = server

    return "\n".join(lines) + "\n"


def apply_setup(config_path: Path, *, dry_run: bool = False) -> str:
    """Read, update, and (unless ``dry_run``) write ``config_path``.

    Returns the updated text. A missing file is treated as empty and created
    with mode ``0600`` because it may reference credentials.
    """
    path = Path(config_path).expanduser()
    try:
        original = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        original = ""
    updated = update_config_text(original)
    if not dry_run:
        path.parent.mkdir(parents=True, exist_ok=True)
        if not path.exists():
            path.touch(mode=0o600)
        path.write_text(updated, encoding="utf-8")
    return updated


def setup_command(args: argparse.Namespace) -> int:
    """Argparse handler for ``hermes orrery setup``."""
    config_path = getattr(args, "config", None) or default_config_path()
    dry_run = bool(getattr(args, "dry_run", False))
    try:
        updated = apply_setup(Path(config_path), dry_run=dry_run)
    except SetupError as error:
        print(f"orrery setup: {error}", file=sys.stderr)
        return 1
    if dry_run:
        print(updated, end="")
    else:
        print(f"Wired mcp_servers.orrery in {Path(config_path).expanduser()}.")
    return 0


def _print_help(parser: argparse.ArgumentParser):
    def handler(_args: argparse.Namespace) -> int:
        parser.print_help()
        return 2

    return handler


def register_cli(subparser: argparse.ArgumentParser) -> None:
    """Build the ``setup`` subcommand under ``hermes orrery``."""
    commands = subparser.add_subparsers(dest="orrery_command")
    subparser.set_defaults(func=_print_help(subparser))
    setup = commands.add_parser("setup", help="Wire Orrery's MCP server into config.yaml")
    setup.add_argument(
        "--config",
        metavar="PATH",
        help="Hermes config.yaml path (default: $HERMES_HOME/config.yaml or ~/.hermes/config.yaml)",
    )
    setup.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the updated config.yaml without writing it",
    )
    setup.set_defaults(func=setup_command)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="hermes orrery")
    parser.add_argument("--version", action="version", version=f"orrery {__version__}")
    register_cli(parser)
    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    handler = getattr(args, "func", None)
    if handler is None:
        parser.print_help()
        return 2
    return int(handler(args) or 0)


if __name__ == "__main__":  # pragma: no cover - exercised through main()
    raise SystemExit(main())
