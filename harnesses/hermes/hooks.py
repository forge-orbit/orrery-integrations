"""Non-blocking ``orrery.run.hook.v1`` lifecycle reporting for Hermes.

Hermes invokes plugin hooks in-process and bounds hot-path callbacks with
``plugins.hook_callback_timeout``. Every callback here only enqueues an
allowlisted report onto a bounded queue; a daemon worker performs the HTTP
POST, so a stalled Orrery instance can never delay the agent loop. When the
queue is full new reports are dropped, never blocked on. ``flush`` gives
session teardown a short, bounded chance to deliver.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import json
import os
import queue
import threading
import time
from datetime import datetime, timezone
from typing import Callable, Mapping, Optional
from urllib.request import Request, build_opener

from .credentials import (
    CredentialError,
    NoRedirectHandler,
    resolve_credentials,
    trimmed,
    with_path,
)

__all__ = [
    "HARNESS",
    "HOOK_NAMES",
    "HOOK_PATH",
    "HOOK_SCHEMA",
    "HookReporter",
    "build_hook_callbacks",
    "build_report",
    "register_hooks",
]

HARNESS = "hermes"
HOOK_SCHEMA = "orrery.run.hook.v1"
HOOK_PATH = "/api/runs/hook"

#: Every Hermes hook this Integration registers. ``pre_tool_call`` is
#: deliberately absent: Hermes fails it closed on timeout or error.
HOOK_NAMES = (
    "on_session_open",
    "on_session_start",
    "pre_llm_call",
    "post_tool_call",
    "on_session_end",
    "on_session_finalize",
    "agent_loop_stopped",
    "subagent_start",
    "subagent_stop",
)

DEFAULT_QUEUE_SIZE = 256
DEFAULT_HTTP_TIMEOUT_S = 2.0
DEFAULT_FLUSH_TIMEOUT_S = 1.5


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def build_report(
    event: str,
    *,
    native_session_id: object,
    model: object = None,
    agent_id: object = None,
    agent_type: object = None,
    harness_version: object = None,
    at: object = None,
) -> Optional[dict]:
    """Build one report from allowlisted fields, or ``None`` without a run key."""
    session_id = trimmed(native_session_id)
    event_name = trimmed(event)
    if session_id is None or event_name is None:
        return None
    report = {
        "schema": HOOK_SCHEMA,
        "event": event_name,
        "runKey": {"harness": HARNESS, "nativeSessionId": session_id},
        "model": trimmed(model),
        "harnessVersion": trimmed(harness_version),
        "at": trimmed(at) or _utc_now(),
    }
    child_id = trimmed(agent_id)
    if child_id is not None:
        report["agentId"] = child_id
        child_type = trimmed(agent_type)
        if child_type is not None:
            report["agentType"] = child_type
    return report


def _post_report(
    report: dict,
    *,
    env: Mapping[str, str],
    platform: Optional[str],
    timeout_s: float,
) -> bool:
    """POST one report with a redirect-refusing, bounded HTTP request."""
    try:
        credentials = resolve_credentials(env=env, platform=platform)
    except CredentialError:
        return False
    request = Request(
        with_path(credentials.url, HOOK_PATH),
        data=json.dumps(report, separators=(",", ":")).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {credentials.key}",
        },
        method="POST",
    )
    try:
        with build_opener(NoRedirectHandler()).open(request, timeout=timeout_s) as response:
            response.read()
            return 200 <= response.status < 300
    except Exception:
        return False


class HookReporter:
    """A bounded background delivery queue for lifecycle reports."""

    def __init__(
        self,
        *,
        env: Optional[Mapping[str, str]] = None,
        platform: Optional[str] = None,
        deliver: Optional[Callable[[dict], object]] = None,
        queue_size: int = DEFAULT_QUEUE_SIZE,
        http_timeout_s: float = DEFAULT_HTTP_TIMEOUT_S,
        harness_version: object = None,
        now: Optional[Callable[[], object]] = None,
    ) -> None:
        self._env = env
        self.platform = platform
        self._deliver = deliver
        self._timeout_s = http_timeout_s
        self._harness_version = harness_version
        self._now = now
        self._queue: queue.Queue = queue.Queue(maxsize=max(1, int(queue_size)))
        self._idle = threading.Condition()
        self._closed = False
        self._dropped = 0
        self._delivered = 0
        self._failed = 0
        self._lock = threading.Lock()
        self._worker = threading.Thread(
            target=self._run,
            name="orrery-hook-reporter",
            daemon=True,
        )
        self._worker.start()

    @property
    def dropped(self) -> int:
        with self._lock:
            return self._dropped

    @property
    def delivered(self) -> int:
        with self._lock:
            return self._delivered

    @property
    def failed(self) -> int:
        with self._lock:
            return self._failed

    def event_report(self, event: str, **fields: object) -> Optional[dict]:
        """Build a report with this reporter's version and clock."""
        now = self._now() if self._now is not None else None
        at = now if isinstance(now, str) else None
        if now is not None and at is None:
            try:
                at = now.isoformat()  # type: ignore[union-attr]
            except (AttributeError, TypeError):
                at = None
        return build_report(
            event,
            harness_version=self._harness_version,
            at=at,
            **fields,
        )

    def emit(self, report: Optional[dict]) -> bool:
        """Enqueue one report without blocking; ``False`` means it was dropped."""
        if report is None:
            return False
        with self._idle:
            if self._closed:
                return False
            try:
                self._queue.put_nowait(report)
            except queue.Full:
                with self._lock:
                    self._dropped += 1
                return False
            self._idle.notify_all()
            return True

    def emit_event(self, event: str, **fields: object) -> bool:
        return self.emit(self.event_report(event, **fields))

    def _live_env(self) -> Mapping[str, str]:
        # Resolve at delivery time so `register(ctx)` never freezes the process
        # environment before a host loads `~/.hermes/.env`.
        return os.environ if self._env is None else self._env

    def flush(self, timeout: float = DEFAULT_FLUSH_TIMEOUT_S) -> bool:
        """Wait up to ``timeout`` seconds for the queue to drain."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self._idle:
            while not (self._queue.empty() and self._queue.unfinished_tasks == 0):
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._idle.wait(remaining)
            return True

    def close(self, timeout: float = 1.0) -> None:
        """Flush briefly, stop the worker, and join it with a bounded wait."""
        self.flush(timeout)
        with self._idle:
            if self._closed:
                return
            self._closed = True
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                self._idle.notify_all()
        self._worker.join(timeout=max(0.0, timeout))

    def _run(self) -> None:
        while True:
            try:
                item = self._queue.get(timeout=0.25)
            except queue.Empty:
                with self._idle:
                    if self._closed:
                        return
                continue
            try:
                if item is None:
                    return
                try:
                    accepted = (
                        self._deliver(item)
                        if self._deliver is not None
                        else _post_report(
                            item,
                            env=self._live_env(),
                            platform=self.platform,
                            timeout_s=self._timeout_s,
                        )
                    )
                except Exception:
                    accepted = False
                with self._lock:
                    if accepted is False:
                        self._failed += 1
                    else:
                        self._delivered += 1
            finally:
                self._queue.task_done()
                with self._idle:
                    self._idle.notify_all()

    def __enter__(self) -> "HookReporter":
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()


def _emit_event(reporter: HookReporter, event: str, **fields: object) -> None:
    """Build and enqueue one report without ever raising into Hermes."""
    try:
        reporter.emit_event(event, **fields)
    except Exception:
        pass


def build_hook_callbacks(reporter: HookReporter) -> dict[str, Callable[..., None]]:
    """Build the nine observer callbacks, reading allowlisted fields only.

    Every callback accepts ``**kwargs`` so Hermes can add payload fields, but
    only the documented IDs, role, and model are read. ``pre_llm_call`` always
    returns ``None``: Hermes treats any string/dict return as injected context.
    """

    # `post_tool_call` omits `parent_session_id`; remember the mapping from
    # `subagent_start` so a delegated child never looks like a root run.
    child_parents: dict[str, str] = {}

    def remember_child(kwargs: Mapping[str, object], parent_id: str) -> None:
        for name in ("child_session_id", "child_subagent_id"):
            child_id = trimmed(kwargs.get(name))
            if child_id is not None:
                child_parents[child_id] = parent_id

    def forget_child(kwargs: Mapping[str, object]) -> None:
        for name in ("child_session_id", "child_subagent_id"):
            child_id = trimmed(kwargs.get(name))
            if child_id is not None:
                child_parents.pop(child_id, None)

    def on_session_open(**kwargs: object) -> None:
        _emit_event(
            reporter,
            "run_started",
            native_session_id=kwargs.get("session_id"),
            model=kwargs.get("model"),
        )

    def on_session_start(**kwargs: object) -> None:
        _emit_event(
            reporter,
            "run_started",
            native_session_id=kwargs.get("session_id"),
            model=kwargs.get("model"),
        )

    def pre_llm_call(**kwargs: object) -> None:
        try:
            session_id = trimmed(kwargs.get("session_id"))
            parent_id = trimmed(kwargs.get("parent_session_id"))
            if session_id is not None:
                parent_id = parent_id or child_parents.get(session_id)
            if session_id is not None:
                if parent_id is None:
                    # A root turn after `on_session_end` revives the run cleanly.
                    _emit_event(
                        reporter,
                        "run_started",
                        native_session_id=session_id,
                        model=kwargs.get("model"),
                    )
                else:
                    # A delegated call belongs to its parent's run, never a new one.
                    _emit_event(
                        reporter,
                        "run_heartbeat",
                        native_session_id=parent_id,
                        model=kwargs.get("model"),
                    )
        except Exception:
            # A directive hook must always return None, even on an internal error.
            pass
        return None

    def post_tool_call(**kwargs: object) -> None:
        session_id = trimmed(kwargs.get("session_id"))
        parent_id = child_parents.get(session_id) if session_id is not None else None
        # `conversation_id` is the root run ID: it stays stable when rotating
        # compression replaces `session_id`, and delegated subagents share it.
        correlated_id = parent_id or trimmed(kwargs.get("conversation_id")) or session_id
        _emit_event(
            reporter,
            "run_heartbeat",
            native_session_id=correlated_id,
            model=kwargs.get("model"),
        )

    def on_session_end(**kwargs: object) -> None:
        _emit_event(
            reporter,
            "run_ended",
            native_session_id=kwargs.get("session_id"),
            model=kwargs.get("model"),
        )

    def on_session_finalize(**kwargs: object) -> None:
        session_id = trimmed(kwargs.get("session_id")) or trimmed(kwargs.get("old_session_id"))
        if session_id is not None:
            _emit_event(
                reporter,
                "run_ended",
                native_session_id=session_id,
                model=kwargs.get("model"),
            )
        try:
            reporter.flush()
        except Exception:
            pass

    def agent_loop_stopped(**kwargs: object) -> None:
        session_id = trimmed(kwargs.get("session_id")) or trimmed(kwargs.get("session_key"))
        if session_id is not None:
            _emit_event(reporter, "run_ended", native_session_id=session_id)

    def subagent_start(**kwargs: object) -> None:
        parent_id = trimmed(kwargs.get("parent_session_id"))
        child_id = trimmed(kwargs.get("child_session_id")) or trimmed(
            kwargs.get("child_subagent_id")
        )
        if parent_id is None or child_id is None:
            return
        remember_child(kwargs, parent_id)
        _emit_event(
            reporter,
            "child_started",
            native_session_id=parent_id,
            agent_id=child_id,
            agent_type=kwargs.get("child_role"),
        )

    def subagent_stop(**kwargs: object) -> None:
        parent_id = trimmed(kwargs.get("parent_session_id"))
        child_id = trimmed(kwargs.get("child_session_id")) or trimmed(
            kwargs.get("child_subagent_id")
        )
        if parent_id is None:
            return
        if child_id is None:
            # Never emit an anonymous `child_ended` (agentId: null) that would
            # orphan the live child row; a heartbeat keeps the parent alive.
            _emit_event(reporter, "run_heartbeat", native_session_id=parent_id)
            return
        _emit_event(
            reporter,
            "child_ended",
            native_session_id=parent_id,
            agent_id=child_id,
            agent_type=kwargs.get("child_role"),
        )
        forget_child(kwargs)

    return {
        "on_session_open": on_session_open,
        "on_session_start": on_session_start,
        "pre_llm_call": pre_llm_call,
        "post_tool_call": post_tool_call,
        "on_session_end": on_session_end,
        "on_session_finalize": on_session_finalize,
        "agent_loop_stopped": agent_loop_stopped,
        "subagent_start": subagent_start,
        "subagent_stop": subagent_stop,
    }


def register_hooks(ctx: object, reporter: HookReporter) -> None:
    """Register every observer hook on a Hermes ``PluginContext``."""
    for name, callback in build_hook_callbacks(reporter).items():
        ctx.register_hook(name, callback)
