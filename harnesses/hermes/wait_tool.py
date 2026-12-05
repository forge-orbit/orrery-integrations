"""Native ``orrery_wait_for_input`` tool and Streamable HTTP MCP caller.

The lease fence is identical to ``shared/inbox-wait.mjs``: a wait may renew a
claim only with the work-session ID supplied in the original request, so a
delayed wait can never keep a replacement claim alive. Responses may be plain
JSON or a stateless SSE stream, and every request refuses HTTP redirects so a
bearer token is never replayed to another origin.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Callable, Optional
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener

from .credentials import (
    CredentialError,
    NoRedirectHandler,
    redact,
    resolve_credentials,
    trimmed,
    with_path,
)

__all__ = [
    "DEFAULT_HTTP_TIMEOUT_S",
    "DEFAULT_MAX_WAIT_S",
    "DEFAULT_POLL_INTERVAL_S",
    "DEFAULT_RENEW_THRESHOLD_S",
    "McpClient",
    "OrreryMcpError",
    "WAIT_TOOL_SCHEMA",
    "create_mcp_client",
    "handle_wait_tool",
    "parse_mcp_response",
    "tool_result",
    "wait_for_input",
]

WAIT_TOOL_SCHEMA = {
    "name": "orrery_wait_for_input",
    "description": (
        "Wait up to 20 seconds for an Orrery inbox answer, renewing this run's "
        "active claim when needed. Call again while status is open. An answered "
        "question contains the human's reply. A paused question requires a human "
        "answer; fallback_used carries the authorized fallback."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "issueId": {"type": "string", "minLength": 1},
            "questionId": {"type": "string", "minLength": 1},
            "runId": {"type": "string", "minLength": 1},
            "sessionId": {"type": "string", "minLength": 1},
        },
        "required": ["issueId", "questionId", "runId", "sessionId"],
    },
}

DEFAULT_HTTP_TIMEOUT_S = 8.0
DEFAULT_MAX_WAIT_S = 20.0
DEFAULT_POLL_INTERVAL_S = 3.0
DEFAULT_RENEW_THRESHOLD_S = 120.0


class OrreryMcpError(Exception):
    """An actionable Orrery MCP failure that the tool surfaces as error JSON."""


def parse_mcp_response(body: str, content_type: Optional[str], request_id: object) -> dict:
    """Parse one Streamable HTTP response carrying a matching JSON-RPC message."""
    if content_type and content_type.split(";", 1)[0].strip().lower() == "application/json":
        try:
            message = json.loads(body)
        except ValueError:
            message = None
        if isinstance(message, dict) and message.get("id") == request_id:
            return message

    if content_type and content_type.split(";", 1)[0].strip().lower() == "text/event-stream":
        for event in body.replace("\r\n", "\n").split("\n\n"):
            data = "\n".join(
                line[5:].lstrip(" ") if line.startswith("data:") else ""
                for line in event.split("\n")
                if line.startswith("data:")
            )
            if not data:
                continue
            try:
                message = json.loads(data)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get("id") == request_id:
                return message
    raise OrreryMcpError("Orrery returned no matching MCP response.")


def tool_result(value: dict, is_error: bool = False) -> dict:
    """A JSON-RPC tool result carrying the same value in text and structured form."""
    result = {
        "content": [{"type": "text", "text": json.dumps(value, separators=(",", ":"))}],
        "structuredContent": value,
    }
    if is_error:
        result["isError"] = True
    return result


class McpClient:
    """A bounded Streamable HTTP ``/mcp`` JSON-RPC client."""

    def __init__(
        self,
        *,
        env: Optional[Mapping[str, str]] = None,
        platform: Optional[str] = None,
        timeout_s: float = DEFAULT_HTTP_TIMEOUT_S,
        resolve_credentials_impl: Optional[Callable[..., object]] = None,
        opener_factory: Optional[Callable[[], object]] = None,
    ) -> None:
        self.env = os.environ if env is None else env
        self.platform = platform
        self.timeout_s = timeout_s
        self._resolve = resolve_credentials_impl or resolve_credentials
        self._opener_factory = opener_factory or (lambda: build_opener(NoRedirectHandler()))
        self._protocol_version: Optional[str] = None
        self._sequence = 0

    def _credentials(self):
        try:
            return self._resolve(env=self.env, platform=self.platform)
        except TypeError:
            # A simple injected resolver may accept no keyword arguments.
            return self._resolve()

    def _forward(self, request: dict) -> Optional[dict]:
        credentials = self._credentials()
        headers = {
            "Authorization": f"Bearer {credentials.key}",
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self._protocol_version is not None:
            headers["MCP-Protocol-Version"] = self._protocol_version
        body = json.dumps(request, separators=(",", ":")).encode("utf-8")
        http_request = Request(
            with_path(credentials.url, "/mcp"),
            data=body,
            headers=headers,
            method="POST",
        )
        try:
            with self._opener_factory().open(http_request, timeout=self.timeout_s) as response:
                status = getattr(response, "status", 200)
                content_type = response.headers.get("Content-Type") if response.headers else None
                text = response.read().decode("utf-8", "replace")
                if not 200 <= status < 300:
                    raise OrreryMcpError(f"Orrery MCP returned HTTP {status}.")
        except HTTPError as error:
            try:
                error.close()
            except Exception:
                pass
            raise OrreryMcpError(f"Orrery MCP returned HTTP {error.code}.") from None
        except (URLError, TimeoutError, OSError):
            raise OrreryMcpError("Orrery MCP request failed.") from None

        if "id" not in request:
            return None
        message = parse_mcp_response(text, content_type, request["id"])
        if request.get("method") == "initialize":
            result = message.get("result")
            if isinstance(result, dict):
                version = trimmed(result.get("protocolVersion"))
                if version is not None:
                    self._protocol_version = version
        return message

    def call_tool(self, name: str, arguments: dict) -> dict:
        """Call one Orrery MCP tool and return its structured content."""
        self._sequence += 1
        request_id = f"orrery-local-{self._sequence}"
        response = self._forward(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "method": "tools/call",
                "params": {"name": name, "arguments": arguments},
            }
        )
        if response is None:
            raise OrreryMcpError("Orrery returned no MCP response.")
        result = response.get("result")
        if response.get("error") or (isinstance(result, dict) and result.get("isError")):
            code = None
            if isinstance(result, dict):
                structured = result.get("structuredContent")
                if isinstance(structured, dict):
                    code = trimmed(structured.get("code"))
            raise OrreryMcpError(f"Orrery could not {name}{f' ({code})' if code else ''}.")
        if not isinstance(result, dict):
            raise OrreryMcpError("Orrery returned no MCP tool result.")
        structured = result.get("structuredContent")
        if structured is None:
            raise OrreryMcpError("Orrery returned no MCP tool content.")
        return structured


def create_mcp_client(
    *,
    env: Optional[Mapping[str, str]] = None,
    platform: Optional[str] = None,
    timeout_s: float = DEFAULT_HTTP_TIMEOUT_S,
    resolve_credentials_impl: Optional[Callable[..., object]] = None,
    opener_factory: Optional[Callable[[], object]] = None,
) -> McpClient:
    """Create a client with the shared redirect-refusing transport."""
    return McpClient(
        env=env,
        platform=platform,
        timeout_s=timeout_s,
        resolve_credentials_impl=resolve_credentials_impl,
        opener_factory=opener_factory,
    )


def _lease_epoch(value: object) -> Optional[float]:
    text = trimmed(value)
    if text is None:
        return None
    try:
        parsed = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    try:
        return parsed.timestamp()
    except (OverflowError, OSError, ValueError):
        return None


def wait_for_input(
    args: Optional[Mapping[str, object]],
    *,
    call_tool: Optional[Callable[[str, dict], dict]] = None,
    client: Optional[McpClient] = None,
    max_wait_s: float = DEFAULT_MAX_WAIT_S,
    poll_interval_s: float = DEFAULT_POLL_INTERVAL_S,
    renew_threshold_s: float = DEFAULT_RENEW_THRESHOLD_S,
    now: Optional[Callable[[], float]] = None,
    sleep: Optional[Callable[[float], None]] = None,
    on_progress: Optional[Callable[[dict], None]] = None,
) -> dict:
    """Wait for an inbox answer while renewing the run's active claim when needed."""
    values = args or {}
    ids: dict[str, str] = {}
    for name in ("issueId", "questionId", "runId", "sessionId"):
        value = values.get(name)
        if not isinstance(value, str) or not value.strip():
            raise OrreryMcpError("Provide issueId, questionId, runId and sessionId.")
        ids[name] = value

    if call_tool is None:
        if client is None:
            client = create_mcp_client()
        call_tool = client.call_tool
    if not callable(call_tool):
        raise OrreryMcpError("Provide a callTool function to wait for Orrery input.")

    clock = now or time.time
    sleeper = sleep or time.sleep
    started = time.monotonic()

    def progress(question: dict) -> None:
        if on_progress is None:
            return
        try:
            elapsed = max(0.0, time.monotonic() - started)
            on_progress(
                {
                    "status": question.get("status"),
                    "elapsedMs": int(elapsed * 1000),
                    "remainingMs": int(max(0.0, max_wait_s - elapsed) * 1000),
                }
            )
        except Exception:
            pass

    def read_question() -> dict:
        response = call_tool("list_issue_questions", {"issueId": ids["issueId"]})
        questions = response.get("questions") if isinstance(response, dict) else None
        if not isinstance(questions, list):
            raise OrreryMcpError("Orrery returned no question list.")
        for row in questions:
            if isinstance(row, dict) and row.get("id") == ids["questionId"] and row.get("runId") == ids["runId"]:
                progress(row)
                return row
        raise OrreryMcpError("This run has no such question on the issue.")

    question = read_question()
    if question.get("status") != "open":
        return tool_result({"question": question})

    resume_response = call_tool(
        "resume_work_session",
        {"issueId": ids["issueId"], "runId": ids["runId"]},
    )
    resume = resume_response.get("resume") if isinstance(resume_response, dict) else None
    session = resume.get("session") if isinstance(resume, dict) else None
    if (
        not isinstance(resume, dict)
        or resume.get("disposition") != "active"
        or not isinstance(session, dict)
        or session.get("id") != ids["sessionId"]
    ):
        raise OrreryMcpError("This run no longer holds the specified active claim.")
    if session.get("stopRequested"):
        return tool_result({"question": question, "stopRequested": True})

    lease_expires_at = _lease_epoch(session.get("leaseExpiresAt"))
    if lease_expires_at is None or lease_expires_at - clock() < renew_threshold_s:
        # The original work-session ID fences a delayed renewal against a
        # replacement claim. Never send the replacement session's ID here.
        renewal = call_tool(
            "renew_claim",
            {"issueId": ids["issueId"], "sessionId": ids["sessionId"]},
        )
        renewed_session = renewal.get("session") if isinstance(renewal, dict) else None
        if isinstance(renewed_session, dict) and renewed_session.get("stopRequested"):
            return tool_result({"question": question, "stopRequested": True})

    while question.get("status") == "open":
        remaining = max_wait_s - (time.monotonic() - started)
        if remaining <= 0:
            break
        sleeper(max(0.0, min(remaining, poll_interval_s)))
        question = read_question()
    return tool_result({"question": question})


def handle_wait_tool(args: object, **kwargs: object) -> str:
    """Hermes tool handler: always return a JSON string, never raise.

    Hermes passes tool context as keyword arguments. This handler reads no
    prompt, transcript, tool input, or tool output; ``env``, ``client``, and
    wait-timing keywords exist for tests and the formal adapter only.
    """
    try:
        if not isinstance(args, dict):
            raise OrreryMcpError("Provide issueId, questionId, runId and sessionId.")
        client = kwargs.get("client")
        if client is None:
            client = create_mcp_client(
                env=kwargs.get("env") if isinstance(kwargs.get("env"), Mapping) else None,
                platform=kwargs.get("platform") if isinstance(kwargs.get("platform"), str) else None,
            )
        wait_options = {}
        for name in (
            "max_wait_s",
            "poll_interval_s",
            "renew_threshold_s",
            "now",
            "sleep",
            "on_progress",
        ):
            if name in kwargs:
                wait_options[name] = kwargs[name]
        result = wait_for_input(args, client=client, **wait_options)
        return json.dumps(result, separators=(",", ":"))
    except Exception as error:
        if isinstance(error, CredentialError):
            message = redact(error.message)
        elif isinstance(error, OrreryMcpError):
            message = redact(str(error))
        else:
            message = "Orrery wait failed."
        return json.dumps({"error": message}, separators=(",", ":"))
