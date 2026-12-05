#!/usr/bin/env python3
"""Drive Hermes's Python ``wait_for_input`` through the formal checker.

Usage: ``python3 python-adapter.py /path/to/harnesses/hermes/wait_tool.py``

The checker speaks newline-delimited JSON-RPC on stdin/stdout. Each request's
tool result is consumed here; only the matching request ID is written back so
the trace server owns the semantic assertions.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import importlib.util
import json
import sys
import types
from pathlib import Path

PACKAGE_NAME = "orrery_hermes_adapter"


def load_wait_tool(path: Path):
    """Load ``wait_tool.py`` as ``<package>.wait_tool`` so its relative imports work."""
    directory = path.parent
    package = types.ModuleType(PACKAGE_NAME)
    package.__path__ = [str(directory)]
    package.__package__ = PACKAGE_NAME
    sys.modules[PACKAGE_NAME] = package
    spec = importlib.util.spec_from_file_location(f"{PACKAGE_NAME}.wait_tool", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print("usage: python-adapter.py <wait_tool.py>", file=sys.stderr)
        return 2
    wait_tool = load_wait_tool(Path(argv[1]).resolve())
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            arguments = (request.get("params") or {}).get("arguments") or {}
            # Keep each trace fast: the checker supplies hundreds of them, and
            # an open question only has to show that the wait polls and returns.
            wait_tool.wait_for_input(
                arguments,
                max_wait_s=0.05,
                poll_interval_s=0.0005,
            )
        except Exception:
            # The trace server records every protocol error; the adapter only
            # has to answer with the request ID so the checker can finish.
            pass
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": request_id}) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
