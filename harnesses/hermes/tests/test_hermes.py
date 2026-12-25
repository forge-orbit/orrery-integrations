"""Zero-dependency Hermes In-Process Integration tests.

Run from the repository root:

    python3 -m unittest discover -s harnesses/hermes/tests -p 'test_*.py' -v
"""

from __future__ import annotations

import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener

HARNESS_DIR = Path(__file__).resolve().parents[1]
PACKAGE_NAME = "orrery_hermes_test"


def load_package():
    """Load the plugin directory exactly as Hermes does (a real package)."""
    init_file = HARNESS_DIR / "__init__.py"
    spec = importlib.util.spec_from_file_location(
        PACKAGE_NAME,
        init_file,
        submodule_search_locations=[str(HARNESS_DIR)],
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[PACKAGE_NAME] = module
    spec.loader.exec_module(module)
    return module


PACKAGE = load_package()
CREDENTIALS = sys.modules[f"{PACKAGE_NAME}.credentials"]
HOOKS = sys.modules[f"{PACKAGE_NAME}.hooks"]
WAIT_TOOL = sys.modules[f"{PACKAGE_NAME}.wait_tool"]
SETUP_CLI = sys.modules[f"{PACKAGE_NAME}.setup_cli"]

DISK_KEY = "test-disk-key"


class HermeticTestCase(unittest.TestCase):
    """Never inherit ambient Orrery or XDG variables from a developer shell."""

    def setUp(self) -> None:
        self._ambient = dict(os.environ)
        for name in list(os.environ):
            if name.startswith("ORRERY_") or name in {
                "XDG_CONFIG_HOME",
                "APPDATA",
                "HERMES_HOME",
            }:
                os.environ.pop(name, None)
        self._home = tempfile.TemporaryDirectory()
        os.environ["HOME"] = self._home.name
        os.environ["USERPROFILE"] = self._home.name

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._ambient)
        self._home.cleanup()


class MockOrrery:
    """A real loopback HTTP server that records requests and answers from a callable."""

    def __init__(self, responder) -> None:
        self.requests: list[dict] = []
        self._responder = responder
        outer = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):  # noqa: N802 - BaseHTTPRequestHandler API
                outer._handle(self)

            def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
                outer._handle(self)

            def log_message(self, *args):  # noqa: D401 - silence test output
                return

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.httpd.daemon_threads = True
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self) -> str:
        host, port = self.httpd.server_address[:2]
        return f"http://{host}:{port}"

    def _handle(self, handler: BaseHTTPRequestHandler) -> None:
        length = int(handler.headers.get("Content-Length") or 0)
        raw = handler.rfile.read(length) if length else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else None
        except ValueError:
            body = None
        record = {
            "method": handler.command,
            "path": handler.path,
            "headers": dict(handler.headers.items()),
            "body": body,
        }
        self.requests.append(record)
        response = self._responder(record)
        if response is None:
            handler.send_response(204)
            handler.send_header("Content-Length", "0")
            handler.end_headers()
            return
        status, headers, payload = response
        data = payload.encode("utf-8") if isinstance(payload, str) else payload
        handler.send_response(status)
        for name, value in headers.items():
            handler.send_header(name, value)
        handler.send_header("Content-Length", str(len(data)))
        handler.end_headers()
        handler.wfile.write(data)

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()

    def __enter__(self) -> "MockOrrery":
        return self

    def __exit__(self, *exc_info) -> None:
        self.close()


def _mcp_result(result: object) -> object:
    if isinstance(result, dict) and (
        "structuredContent" in result or "content" in result or result.get("isError")
    ):
        return result
    return {"structuredContent": result}


def rpc_json(record: dict, result: object, status: int = 200):
    body = record["body"] or {}
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": body.get("id"), "result": _mcp_result(result)}
    )
    return status, {"Content-Type": "application/json"}, payload


def rpc_sse(record: dict, result: object):
    body = record["body"] or {}
    payload = json.dumps(
        {"jsonrpc": "2.0", "id": body.get("id"), "result": _mcp_result(result)}
    )
    return 200, {"Content-Type": "text/event-stream"}, f"event: message\r\ndata: {payload}\r\n\r\n"


def mcp_args(record: dict) -> dict:
    return (record["body"] or {}).get("params", {}).get("arguments", {})


def mcp_name(record: dict) -> str:
    return (record["body"] or {}).get("params", {}).get("name", "")


def question(status: str = "open", run_id: str = "run-1", qid: str = "q-1") -> dict:
    return {"id": qid, "runId": run_id, "status": status}


def resume_payload(
    *,
    session_id: str = "session-1",
    lease: object = "2030-01-01T00:00:00Z",
    stop: bool = False,
    disposition: str = "active",
) -> dict:
    return {
        "resume": {
            "disposition": disposition,
            "session": {
                "id": session_id,
                "stopRequested": stop,
                "leaseExpiresAt": lease,
            },
        }
    }


class CredentialTests(HermeticTestCase):
    def test_environment_source_never_reads_config_json(self) -> None:
        def forbidden(_path: str) -> str:
            raise AssertionError("config.json must not be read for an env Credential Source")

        result = CREDENTIALS.resolve_credentials(
            env={
                "HOME": "/home/test",
                "ORRERY_URL": "https://orrery.example.com",
                "ORRERY_API_KEY": "env-key",
            },
            platform="posix",
            read_file=forbidden,
        )
        self.assertEqual(result.source, "env")
        self.assertEqual(result.url, "https://orrery.example.com")
        self.assertEqual(result.key, "env-key")

    def test_env_key_file_variant_and_agent_key_alias(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            key_file = Path(directory) / "agent.key"
            key_file.write_text("file-key\n", encoding="utf-8")
            result = CREDENTIALS.resolve_credentials(
                env={
                    "HOME": directory,
                    "ORRERY_URL": "https://orrery.example.com/base",
                    "ORRERY_AGENT_KEY_FILE": "~/agent.key",
                },
                platform="posix",
            )
        self.assertEqual(result.key, "file-key")
        self.assertEqual(result.url, "https://orrery.example.com/base")

    def test_config_source_default_path_and_relative_key_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config_dir = Path(directory) / ".config" / "orrery"
            config_dir.mkdir(parents=True)
            (config_dir / "keys").mkdir()
            (config_dir / "keys" / "agent.key").write_text("disk-key\n", encoding="utf-8")
            (config_dir / "config.json").write_text(
                json.dumps(
                    {"version": 1, "url": "https://ordinary.example", "apiKeyFile": "keys/agent.key"}
                ),
                encoding="utf-8",
            )
            result = CREDENTIALS.resolve_credentials(env={"HOME": directory}, platform="posix")
        self.assertEqual(result.source, "config")
        self.assertEqual(result.key, "disk-key")
        self.assertEqual(result.url, "https://ordinary.example")
        self.assertTrue(result.key_file.endswith("keys/agent.key"))

    def test_relative_api_key_file_resolves_from_config_directory_not_cwd(self) -> None:
        with tempfile.TemporaryDirectory() as directory, tempfile.TemporaryDirectory() as other:
            config_dir = Path(directory) / "cfg"
            config_dir.mkdir()
            (config_dir / "agent.key").write_text("relative-key\n", encoding="utf-8")
            config_file = config_dir / "config.json"
            config_file.write_text(
                json.dumps({"version": 1, "url": "https://x.example", "apiKeyFile": "agent.key"}),
                encoding="utf-8",
            )
            previous = os.getcwd()
            os.chdir(other)
            try:
                result = CREDENTIALS.resolve_credentials(
                    env={"ORRERY_CONFIG_FILE": str(config_file)}, platform="posix"
                )
            finally:
                os.chdir(previous)
        self.assertEqual(result.key, "relative-key")

    def test_tilde_expansion_for_config_and_key_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config_dir = Path(directory) / "cfg"
            key_dir = Path(directory) / "secrets"
            config_dir.mkdir()
            key_dir.mkdir()
            (key_dir / "agent.key").write_text("tilde-key\n", encoding="utf-8")
            (config_dir / "config.json").write_text(
                json.dumps(
                    {"version": 1, "url": "https://x.example", "apiKeyFile": "~/secrets/agent.key"}
                ),
                encoding="utf-8",
            )
            result = CREDENTIALS.resolve_credentials(
                env={"HOME": directory, "ORRERY_CONFIG_FILE": "~/cfg/config.json"},
                platform="posix",
            )
        self.assertEqual(result.key, "tilde-key")

    def test_partial_environment_fails_without_reading_config(self) -> None:
        def forbidden(_path: str) -> str:
            raise AssertionError("config.json must not be read when any credential env var is set")

        with self.assertRaises(CREDENTIALS.CredentialError) as caught:
            CREDENTIALS.resolve_credentials(
                env={"HOME": "/home/test", "ORRERY_URL": "https://orrery.example.com"},
                platform="posix",
                read_file=forbidden,
            )
        self.assertEqual(caught.exception.code, "env-incomplete")
        self.assertIn("never combined", str(caught.exception))

    def test_empty_variable_does_not_select_the_environment_source(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config_dir = Path(directory) / ".config" / "orrery"
            config_dir.mkdir(parents=True)
            (config_dir / "agent.key").write_text("disk-key\n", encoding="utf-8")
            (config_dir / "config.json").write_text(
                json.dumps(
                    {"version": 1, "url": "https://disk.example", "apiKeyFile": "agent.key"}
                ),
                encoding="utf-8",
            )
            result = CREDENTIALS.resolve_credentials(
                env={"HOME": directory, "ORRERY_URL": "   "}, platform="posix"
            )
        self.assertEqual(result.source, "config")

    def test_configured_xdg_path_never_falls_through(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            home_config = Path(directory) / ".config" / "orrery"
            home_config.mkdir(parents=True)
            (home_config / "agent.key").write_text("home-key\n", encoding="utf-8")
            (home_config / "config.json").write_text(
                json.dumps({"version": 1, "url": "https://home.example", "apiKeyFile": "agent.key"}),
                encoding="utf-8",
            )
            xdg = Path(directory) / "xdg"
            with self.assertRaises(CREDENTIALS.CredentialError) as caught:
                CREDENTIALS.resolve_credentials(
                    env={"HOME": directory, "XDG_CONFIG_HOME": str(xdg)}, platform="posix"
                )
        self.assertEqual(caught.exception.code, "unconfigured")

    def test_windows_appdata_path(self) -> None:
        config_path = "C:\\Users\\dev\\AppData\\Roaming\\orrery\\config.json"
        files = {
            config_path: json.dumps(
                {"version": 1, "url": "https://win.example", "apiKeyFile": "agent.key"}
            ),
            "C:\\Users\\dev\\AppData\\Roaming\\orrery\\agent.key": "win-key\n",
        }
        result = CREDENTIALS.resolve_credentials(
            env={"USERPROFILE": "C:\\Users\\dev", "APPDATA": "C:\\Users\\dev\\AppData\\Roaming"},
            platform="win32",
            read_file=files.__getitem__,
        )
        self.assertEqual(result.url, "https://win.example")
        self.assertEqual(result.key, "win-key")
        self.assertEqual(result.config_path, config_path)

    def test_inline_raw_keys_are_rejected(self) -> None:
        for field in ("apiKey", "agentKey", "key", "token", "secret", "password"):
            with tempfile.TemporaryDirectory() as directory:
                config_file = Path(directory) / "config.json"
                config_file.write_text(
                    json.dumps(
                        {
                            "version": 1,
                            "url": "https://x.example",
                            "apiKeyFile": "agent.key",
                            field: "inline-secret",
                        }
                    ),
                    encoding="utf-8",
                )
                with self.assertRaises(CREDENTIALS.CredentialError) as caught:
                    CREDENTIALS.resolve_credentials(
                        env={"ORRERY_CONFIG_FILE": str(config_file)}, platform="posix"
                    )
                self.assertEqual(caught.exception.code, "config-inline-key")

    def test_config_version_must_be_the_number_one(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config_file = Path(directory) / "config.json"
            config_file.write_text(
                json.dumps({"version": True, "url": "https://x.example", "apiKeyFile": "agent.key"}),
                encoding="utf-8",
            )
            with self.assertRaises(CREDENTIALS.CredentialError) as caught:
                CREDENTIALS.resolve_credentials(
                    env={"ORRERY_CONFIG_FILE": str(config_file)}, platform="posix"
                )
        self.assertEqual(caught.exception.code, "config-invalid")

    def test_invalid_urls_are_rejected(self) -> None:
        for value in (
            "not a url",
            "ftp://example.com",
            "https://user:pass@example.com",
            "https://example.com?query=1",
            "https://example.com#fragment",
            "https://example.com:bad",
            "https://",
        ):
            self.assertIsNone(CREDENTIALS.parse_base_url(value), value)

    def test_with_path_preserves_reverse_proxy_subpath(self) -> None:
        self.assertEqual(
            CREDENTIALS.with_path("https://example.com/prefix/", "/mcp"),
            "https://example.com/prefix/mcp",
        )
        self.assertEqual(
            CREDENTIALS.with_path("https://example.com/prefix", "/api/runs/hook"),
            "https://example.com/prefix/api/runs/hook",
        )
        # SplitResult exposes geturl(), not href.
        self.assertEqual(
            CREDENTIALS.with_path(urlsplit("https://example.com/prefix/"), "/mcp"),
            "https://example.com/prefix/mcp",
        )

    def test_tilde_never_escapes_the_home_directory(self) -> None:
        env = {"HOME": "/home/test", "USERPROFILE": "C:\\Users\\test"}
        self.assertEqual(
            CREDENTIALS.expand_tilde("~//etc/passwd", env, "posix"),
            "/home/test/etc/passwd",
        )
        self.assertEqual(
            CREDENTIALS.expand_tilde("~\\\\Windows\\\\System32", env, "win32"),
            "C:\\Users\\test\\Windows\\System32",
        )

    def test_unconfigured_error_has_no_implicit_localhost(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaises(CREDENTIALS.CredentialError) as caught:
                CREDENTIALS.resolve_credentials(env={"HOME": directory}, platform="posix")
        self.assertEqual(caught.exception.code, "unconfigured")
        self.assertNotIn("localhost", str(caught.exception).lower())

    def test_no_redirect_handler_refuses_302(self) -> None:
        with MockOrrery(
            lambda _record: (302, {"Location": "/target"}, "redirect")
        ) as server:
            request = Request(f"{server.base_url}/start")
            with self.assertRaises(HTTPError) as caught:
                build_opener(CREDENTIALS.NoRedirectHandler()).open(request, timeout=2)
        self.assertEqual(caught.exception.code, 302)
        caught.exception.close()
        self.assertEqual([r["path"] for r in server.requests], ["/start"])

    def test_redact_removes_credential_shapes(self) -> None:
        text = (
            "Authorization: Bearer supersecret orr_ak_abcdef ghp_1234567890 "
            'Authorization: "Bearer another"'
        )
        cleaned = CREDENTIALS.redact(text)
        for secret in ("supersecret", "orr_ak_abcdef", "ghp_1234567890", "another"):
            self.assertNotIn(secret, cleaned)
        self.assertIn("Bearer <redacted>", cleaned)
        self.assertNotIn("bare-secret", CREDENTIALS.redact("Authorization: bare-secret"))


class HookTests(HermeticTestCase):
    def _callbacks(self, reporter, package=HOOKS):
        return package.build_hook_callbacks(reporter)

    def _reporter(self, **kwargs):
        delivered: list[dict] = []
        reporter = HOOKS.HookReporter(deliver=delivered.append, **kwargs)
        self.addCleanup(reporter.close)
        return reporter, delivered

    def test_callbacks_never_block_on_a_stalled_server(self) -> None:
        gate = threading.Event()
        received: list[dict] = []

        def responder(record):
            gate.wait(5)
            received.append(record)
            return 200, {"Content-Type": "application/json"}, "{}"

        with MockOrrery(responder) as server:
            reporter = HOOKS.HookReporter(
                env={"ORRERY_URL": server.base_url, "ORRERY_API_KEY": DISK_KEY},
                platform="posix",
            )
            self.addCleanup(reporter.close)
            callbacks = self._callbacks(reporter)
            started = time.perf_counter()
            callbacks["on_session_start"](session_id="session-1", model="model-1")
            callbacks["post_tool_call"](
                session_id="session-1", conversation_id="conversation-1", model="model-1"
            )
            elapsed = time.perf_counter() - started
            self.assertLess(elapsed, 0.05, "hook callbacks must stay off the agent loop")
            gate.set()
            self.assertTrue(reporter.flush(2.0))
        self.assertEqual(len(received), 2)

    def test_full_queue_drops_without_blocking(self) -> None:
        gate = threading.Event()
        delivered: list[dict] = []

        def deliver(report):
            gate.wait(5)
            delivered.append(report)

        reporter = HOOKS.HookReporter(deliver=deliver, queue_size=1)
        self.addCleanup(reporter.close)
        started = time.perf_counter()
        results = [
            reporter.emit_event("run_heartbeat", native_session_id=f"session-{index}")
            for index in range(20)
        ]
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 0.05)
        self.assertIn(False, results)
        self.assertGreaterEqual(reporter.dropped, 1)
        gate.set()
        self.assertTrue(reporter.flush(2.0))
        self.assertGreaterEqual(len(delivered), 1)
        self.assertLessEqual(len(delivered), 2)

    def test_turn_lifecycle_revives_after_turn_end(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)

        callbacks["on_session_open"](session_id="session-1", reason="create")
        callbacks["on_session_start"](session_id="session-1", model="openai/gpt")
        self.assertIsNone(
            callbacks["pre_llm_call"](
                session_id="session-1",
                model="openai/gpt",
                parent_session_id=None,
                user_message="secret prompt",
                conversation_history=[{"content": "secret history"}],
            )
        )
        callbacks["post_tool_call"](
            session_id="session-1",
            conversation_id="conversation-1",
            model="openai/gpt",
            tool_name="terminal",
            args={"command": "secret"},
            result="secret output",
        )
        callbacks["on_session_end"](session_id="session-1", model="openai/gpt")
        self.assertIsNone(
            callbacks["pre_llm_call"](
                session_id="session-1",
                model="openai/gpt",
                parent_session_id=None,
            )
        )
        self.assertTrue(reporter.flush(2.0))

        self.assertEqual(
            [report["event"] for report in delivered],
            [
                "run_started",
                "run_started",
                "run_started",
                "run_heartbeat",
                "run_ended",
                "run_started",
            ],
        )
        self.assertEqual(delivered[-1]["runKey"]["nativeSessionId"], "session-1")
        self.assertNotIn("secret", json.dumps(delivered))

    def test_pre_llm_call_returns_none_even_when_reporting_fails(self) -> None:
        class BrokenReporter:
            def event_report(self, *_args, **_kwargs):
                raise RuntimeError("reporter failed")

            def emit(self, _report):
                raise RuntimeError("queue failed")

            def flush(self):
                raise RuntimeError("flush failed")

        callbacks = self._callbacks(BrokenReporter())
        self.assertIsNone(
            callbacks["pre_llm_call"](
                session_id="session-1",
                parent_session_id=None,
                model="model-1",
            )
        )

    def test_delegated_post_tool_call_uses_the_parent_run(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_start"](
            parent_session_id="root-run",
            child_session_id="child-session",
            child_subagent_id="subagent-1",
            child_role="worker",
        )
        callbacks["post_tool_call"](
            session_id="child-session",
            conversation_id="root-run",
            model="model-1",
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual([report["event"] for report in delivered], ["child_started", "run_heartbeat"])
        heartbeat = delivered[-1]
        self.assertEqual(heartbeat["runKey"]["nativeSessionId"], "root-run")
        self.assertNotIn("agentId", heartbeat)

    def test_post_tool_call_correlates_on_conversation_id_across_compression(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["post_tool_call"](
            session_id="compressed-session",
            conversation_id="conversation-root",
            model="model-1",
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[0]["event"], "run_heartbeat")
        self.assertEqual(
            delivered[0]["runKey"]["nativeSessionId"],
            "conversation-root",
        )
        self.assertNotIn("run_started", [report["event"] for report in delivered])

    def test_child_post_tool_call_uses_the_remembered_parent_without_conversation_id(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_start"](
            parent_session_id="root-run",
            child_session_id="child-session",
            child_role="worker",
        )
        callbacks["post_tool_call"](session_id="child-session", conversation_id="", model="m")
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[-1]["runKey"]["nativeSessionId"], "root-run")

    def test_subagent_stop_accepts_child_subagent_id(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_stop"](
            parent_session_id="parent-session",
            child_subagent_id="subagent-1",
            child_role="explorer",
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[0]["event"], "child_ended")
        self.assertEqual(delivered[0]["runKey"]["nativeSessionId"], "parent-session")
        self.assertEqual(delivered[0]["agentId"], "subagent-1")

    def test_reporter_reads_os_environ_at_delivery_time(self) -> None:
        def responder(record):
            return 200, {"Content-Type": "application/json"}, "{}"

        with MockOrrery(responder) as server:
            reporter = HOOKS.HookReporter()
            self.addCleanup(reporter.close)
            callbacks = self._callbacks(reporter)
            # Simulates a host loading ~/.hermes/.env after register(ctx).
            os.environ["ORRERY_URL"] = server.base_url
            os.environ["ORRERY_API_KEY"] = DISK_KEY
            callbacks["on_session_start"](session_id="session-1")
            self.assertTrue(reporter.flush(2.0))
        self.assertEqual(len(server.requests), 1)
        self.assertEqual(server.requests[0]["headers"]["Authorization"], f"Bearer {DISK_KEY}")

    def test_child_pre_llm_call_heartbeats_the_parent_run(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        self.assertIsNone(
            callbacks["pre_llm_call"](
                session_id="child-session",
                parent_session_id="parent-session",
                model="model-1",
            )
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[0]["event"], "run_heartbeat")
        self.assertEqual(delivered[0]["runKey"]["nativeSessionId"], "parent-session")
        self.assertNotIn("agentId", delivered[0])

    def test_session_finalize_uses_old_session_id_and_flushes(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["on_session_finalize"](
            session_id="",
            old_session_id="rotated-session",
            reason="compression",
        )
        # No explicit flush: finalize must have flushed before returning.
        self.assertEqual([report["event"] for report in delivered], ["run_ended"])
        self.assertEqual(delivered[0]["runKey"]["nativeSessionId"], "rotated-session")

    def test_session_finalize_flush_is_bounded_by_a_stalled_sender(self) -> None:
        gate = threading.Event()
        reporter = HOOKS.HookReporter(deliver=lambda _report: gate.wait(5))
        self.addCleanup(reporter.close)
        callbacks = self._callbacks(reporter)
        started = time.perf_counter()
        callbacks["on_session_finalize"](session_id="session-1")
        elapsed = time.perf_counter() - started
        gate.set()
        self.assertGreaterEqual(elapsed, 1.4)
        self.assertLess(elapsed, 2.5, "session teardown must never wait for a stalled server")

    def test_agent_loop_stopped_falls_back_to_session_key(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["agent_loop_stopped"](session_id="", session_key="gateway-key", reason="stop")
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[0]["event"], "run_ended")
        self.assertEqual(delivered[0]["runKey"]["nativeSessionId"], "gateway-key")

    def test_subagent_start_and_stop_correlate_to_the_parent_run(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_start"](
            parent_session_id="parent-session",
            child_session_id="child-session",
            child_subagent_id="subagent-1",
            child_role="explorer",
            child_goal="secret goal",
        )
        callbacks["subagent_stop"](
            parent_session_id="parent-session",
            child_session_id="child-session",
            child_role="explorer",
            child_summary="secret summary",
            tool_call_history=[{"tool": "secret"}],
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual([report["event"] for report in delivered], ["child_started", "child_ended"])
        for report in delivered:
            self.assertEqual(report["runKey"]["nativeSessionId"], "parent-session")
            self.assertEqual(report["agentId"], "child-session")
            self.assertEqual(report["agentType"], "explorer")
        self.assertNotIn("secret", json.dumps(delivered))

    def test_subagent_start_prefers_child_subagent_id_without_a_session_id(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_start"](
            parent_session_id="parent-session",
            child_subagent_id="subagent-1",
            child_role="worker",
        )
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered[0]["agentId"], "subagent-1")

    def test_anonymous_child_ended_is_never_emitted(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_stop"](parent_session_id="parent-session", child_session_id="")
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual([report["event"] for report in delivered], ["run_heartbeat"])
        self.assertEqual(delivered[0]["runKey"]["nativeSessionId"], "parent-session")
        self.assertNotIn("agentId", delivered[0])

    def test_subagent_events_without_a_run_key_are_dropped(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        callbacks["subagent_start"](parent_session_id="", child_session_id="child-session")
        callbacks["subagent_start"](parent_session_id="parent-session", child_session_id="")
        callbacks["subagent_stop"](parent_session_id="", child_session_id="child-session")
        self.assertTrue(reporter.flush(2.0))
        self.assertEqual(delivered, [])

    def test_every_hook_reads_allowlisted_metadata_only(self) -> None:
        reporter, delivered = self._reporter()
        callbacks = self._callbacks(reporter)
        sensitive = {
            "args": {"command": "secret"},
            "result": "secret output",
            "user_message": "secret prompt",
            "conversation_history": [{"content": "secret history"}],
            "child_goal": "secret goal",
            "child_summary": "secret summary",
            "tool_call_history": [{"tool": "secret"}],
            "error_message": "secret error",
        }
        callbacks["on_session_open"](session_id="session-1", reason="create", **sensitive)
        callbacks["on_session_start"](session_id="session-1", model="model-1", **sensitive)
        callbacks["pre_llm_call"](
            session_id="session-1", parent_session_id=None, model="model-1", **sensitive
        )
        callbacks["post_tool_call"](
            session_id="session-1", conversation_id="conversation-1", model="model-1", **sensitive
        )
        callbacks["on_session_end"](session_id="session-1", model="model-1", **sensitive)
        callbacks["on_session_finalize"](session_id="session-1", **sensitive)
        callbacks["agent_loop_stopped"](session_id="session-1", **sensitive)
        callbacks["subagent_start"](
            parent_session_id="session-1", child_session_id="child-1", child_role="worker", **sensitive
        )
        callbacks["subagent_stop"](
            parent_session_id="session-1", child_session_id="child-1", child_role="worker", **sensitive
        )
        self.assertTrue(reporter.flush(2.0))
        serialized = json.dumps(delivered)
        self.assertNotIn("secret", serialized)
        allowed = {"schema", "event", "runKey", "model", "harnessVersion", "at", "agentId", "agentType"}
        for report in delivered:
            self.assertLessEqual(set(report), allowed)

    def test_register_wires_every_observer_hook_and_never_pre_tool_call(self) -> None:
        reporter, _delivered = self._reporter()
        registered: dict[str, list] = {}
        tools: list[dict] = []
        commands: list[dict] = []
        skills: list[dict] = []

        class FakeContext:
            def register_tool(self, **kwargs):
                tools.append(kwargs)

            def register_hook(self, name, callback):
                registered.setdefault(name, []).append(callback)

            def register_cli_command(self, **kwargs):
                commands.append(kwargs)

            def register_skill(self, **kwargs):
                skills.append(kwargs)

        PACKAGE.register(FakeContext(), reporter=reporter)
        self.assertEqual(set(registered), set(HOOKS.HOOK_NAMES))
        self.assertNotIn("pre_tool_call", registered)
        self.assertEqual(tools[0]["name"], "orrery_wait_for_input")
        self.assertEqual(tools[0]["toolset"], "orrery")
        self.assertEqual(tools[0]["schema"], WAIT_TOOL.WAIT_TOOL_SCHEMA)
        self.assertEqual(commands[0]["name"], "orrery")
        self.assertEqual(commands[0]["setup_fn"], SETUP_CLI.register_cli)
        self.assertEqual(len(skills), 1)
        self.assertEqual(skills[0]["name"], "orrery-workflow")
        self.assertEqual(skills[0]["path"], HARNESS_DIR / "skills" / "orrery-workflow" / "SKILL.md")
        self.assertTrue(skills[0]["path"].is_file())
        self.assertTrue(skills[0]["description"])
        self.assertEqual(skills[0]["frontmatter"]["name"], "orrery-workflow")


class WaitToolTests(HermeticTestCase):
    def _env(self, base_url: str) -> dict:
        return {"ORRERY_URL": base_url, "ORRERY_API_KEY": DISK_KEY}

    def _wait(self, responder, *, args=None, base_suffix="", **options):
        with MockOrrery(responder) as server:
            env = self._env(f"{server.base_url}{base_suffix}")
            call_options = {"max_wait_s": 0.5, "poll_interval_s": 0.001}
            call_options.update(options)
            raw = WAIT_TOOL.handle_wait_tool(
                args
                or {
                    "issueId": "issue-1",
                    "questionId": "q-1",
                    "runId": "run-1",
                    "sessionId": "session-1",
                },
                env=env,
                **call_options,
            )
        return json.loads(raw), server.requests

    @staticmethod
    def _sequence(requests) -> list[str]:
        return [mcp_name(record) for record in requests]

    def test_json_response_returns_an_answered_question(self) -> None:
        def responder(record):
            self.assertEqual(mcp_name(record), "list_issue_questions")
            return rpc_json(record, {"questions": [question("answered")]})

        result, requests = self._wait(responder, base_suffix="/prefix")
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0]["path"], "/prefix/mcp")
        self.assertEqual(requests[0]["headers"]["Authorization"], f"Bearer {DISK_KEY}")

    def test_sse_response_is_parsed(self) -> None:
        def responder(record):
            return rpc_sse(record, {"questions": [question("answered")]})

        result, _requests = self._wait(responder)
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")

    def _renewal_sequence(self, lease):
        calls: dict[str, int] = {}

        def responder(record):
            name = mcp_name(record)
            index = calls.get(name, 0)
            calls[name] = index + 1
            if name == "list_issue_questions":
                status = "open" if index == 0 else "answered"
                return rpc_json(record, {"questions": [question(status)]})
            if name == "resume_work_session":
                return rpc_json(record, resume_payload(lease=lease))
            if name == "renew_claim":
                return rpc_json(record, {"session": {"stopRequested": False}})
            raise AssertionError(f"Unexpected MCP call {name}")

        return responder, calls

    def test_due_lease_renews_with_the_original_session_id(self) -> None:
        responder, calls = self._renewal_sequence("2030-01-01T00:00:00Z")
        # Make the fixed lease clearly due relative to a patched clock.
        result, requests = self._wait(
            responder,
            now=lambda: 1_900_000_000.0,  # 2030-01-01 is ~1.893e9
        )
        renewals = [record for record in requests if mcp_name(record) == "renew_claim"]
        self.assertEqual(len(renewals), 1)
        self.assertEqual(
            mcp_args(renewals[0]),
            {"issueId": "issue-1", "sessionId": "session-1"},
        )
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")
        self.assertEqual(calls["renew_claim"], 1)

    def test_missing_lease_renews_with_the_original_session_id(self) -> None:
        responder, _calls = self._renewal_sequence(None)
        result, requests = self._wait(responder)
        renewals = [record for record in requests if mcp_name(record) == "renew_claim"]
        self.assertEqual(len(renewals), 1)
        self.assertEqual(mcp_args(renewals[0])["sessionId"], "session-1")
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")

    def test_unparseable_lease_renews(self) -> None:
        responder, _calls = self._renewal_sequence("not-a-date")
        result, requests = self._wait(responder)
        self.assertEqual(
            self._sequence(requests),
            [
                "list_issue_questions",
                "resume_work_session",
                "renew_claim",
                "list_issue_questions",
            ],
        )
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")

    def test_fresh_lease_does_not_renew(self) -> None:
        responder, _calls = self._renewal_sequence("2099-01-01T00:00:00Z")
        result, requests = self._wait(responder)
        self.assertEqual(
            self._sequence(requests),
            ["list_issue_questions", "resume_work_session", "list_issue_questions"],
        )
        self.assertEqual(result["structuredContent"]["question"]["status"], "answered")

    def test_stop_requested_skips_renewal(self) -> None:
        calls = {"list": 0}

        def responder(record):
            if mcp_name(record) == "list_issue_questions":
                calls["list"] += 1
                return rpc_json(record, {"questions": [question("open")]})
            if mcp_name(record) == "resume_work_session":
                return rpc_json(record, resume_payload(lease=None, stop=True))
            raise AssertionError(f"Unexpected MCP call {mcp_name(record)}")

        result, requests = self._wait(responder)
        self.assertTrue(result["structuredContent"]["stopRequested"])
        self.assertNotIn("stopRequestedAt", result["structuredContent"])
        self.assertNotIn("stopReason", result["structuredContent"])
        self.assertEqual(
            self._sequence(requests),
            ["list_issue_questions", "resume_work_session"],
        )

    def test_stop_requested_forwards_timestamp_and_reason_from_resume_and_renewal(self) -> None:
        def resume_responder(record):
            if mcp_name(record) == "list_issue_questions":
                return rpc_json(record, {"questions": [question("open")]})
            payload = resume_payload(lease=None, stop=True)
            payload["resume"]["session"]["stopRequestedAt"] = "2026-12-25T10:00:00Z"
            payload["resume"]["session"]["stopReason"] = "Switching priorities"
            return rpc_json(record, payload)

        result, _requests = self._wait(resume_responder)
        self.assertEqual(result["structuredContent"]["stopRequested"], True)
        self.assertEqual(result["structuredContent"]["stopRequestedAt"], "2026-12-25T10:00:00Z")
        self.assertEqual(result["structuredContent"]["stopReason"], "Switching priorities")

        def renewal_responder(record):
            if mcp_name(record) == "list_issue_questions":
                return rpc_json(record, {"questions": [question("open")]})
            if mcp_name(record) == "resume_work_session":
                return rpc_json(record, resume_payload(lease=None, stop=False))
            return rpc_json(
                record,
                {
                    "session": {
                        "id": "session-1",
                        "stopRequested": True,
                        "stopRequestedAt": "2026-12-25T10:05:00Z",
                        "stopReason": "Human took over",
                    }
                },
            )

        renewed, _requests = self._wait(renewal_responder)
        self.assertEqual(renewed["structuredContent"]["stopRequested"], True)
        self.assertEqual(renewed["structuredContent"]["stopRequestedAt"], "2026-12-25T10:05:00Z")
        self.assertEqual(renewed["structuredContent"]["stopReason"], "Human took over")

    def test_replacement_session_is_rejected_before_renewal(self) -> None:
        def responder(record):
            if mcp_name(record) == "list_issue_questions":
                return rpc_json(record, {"questions": [question("open")]})
            return rpc_json(record, resume_payload(session_id="replacement-session", lease=None))

        result, requests = self._wait(responder)
        self.assertIn("no longer holds", result["error"])
        self.assertNotIn("renew_claim", [mcp_name(record) for record in requests])

    def test_302_redirect_is_refused_and_never_followed(self) -> None:
        def responder(record):
            if record["path"].endswith("/mcp"):
                return 302, {"Location": "/elsewhere"}, "redirect"
            return 200, {"Content-Type": "application/json"}, "{}"

        result, requests = self._wait(responder, base_suffix="/prefix")
        self.assertIn("302", result["error"])
        self.assertEqual([record["path"] for record in requests], ["/prefix/mcp"])

    def test_http_error_is_actionable(self) -> None:
        result, _requests = self._wait(
            lambda _record: (500, {"Content-Type": "text/plain"}, "nope")
        )
        self.assertEqual(result["error"], "Orrery MCP returned HTTP 500.")

    def test_error_codes_are_redacted(self) -> None:
        def responder(record):
            return rpc_json(
                record,
                {
                    "isError": True,
                    "structuredContent": {"code": "orr_ak_supersecret"},
                },
            )

        result, _requests = self._wait(responder)
        self.assertIn("orr_ak_<redacted>", result["error"])
        self.assertNotIn("supersecret", result["error"])

    def test_invalid_arguments_return_error_json_without_network(self) -> None:
        raw = WAIT_TOOL.handle_wait_tool({"issueId": "", "questionId": "q"})
        result = json.loads(raw)
        self.assertIn("issueId", result["error"])

    def test_unknown_or_other_run_question_is_an_error(self) -> None:
        for row in (
            {"id": "other", "runId": "run-1", "status": "open"},
            {"id": "q-1", "runId": "other-run", "status": "open"},
        ):
            result, _requests = self._wait(
                lambda record, row=row: rpc_json(record, {"questions": [row]})
            )
            self.assertIn("no such question", result["error"])

    def test_unconfigured_wait_returns_the_credential_error(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            raw = WAIT_TOOL.handle_wait_tool(
                {
                    "issueId": "issue-1",
                    "questionId": "q-1",
                    "runId": "run-1",
                    "sessionId": "session-1",
                },
                env={"HOME": directory},
                platform="posix",
            )
        result = json.loads(raw)
        self.assertIn("Orrery is not configured", result["error"])

    def test_wait_for_input_returns_when_the_question_closes(self) -> None:
        reads = {"count": 0}

        def call_tool(name, arguments):
            if name == "list_issue_questions":
                reads["count"] += 1
                status = "open" if reads["count"] < 3 else "paused"
                return {"questions": [question(status)]}
            if name == "resume_work_session":
                return resume_payload(lease="2099-01-01T00:00:00Z")
            raise AssertionError(name)

        result = WAIT_TOOL.wait_for_input(
            {
                "issueId": "issue-1",
                "questionId": "q-1",
                "runId": "run-1",
                "sessionId": "session-1",
            },
            call_tool=call_tool,
            max_wait_s=0.5,
            poll_interval_s=0.001,
        )
        self.assertEqual(result["structuredContent"]["question"]["status"], "paused")
        self.assertEqual(reads["count"], 3)


class SetupCliTests(HermeticTestCase):
    def test_renders_a_secret_free_mcp_block(self) -> None:
        block = SETUP_CLI.render_setup_block()
        self.assertIn('url: "${ORRERY_URL}/mcp"', block)
        self.assertIn('Authorization: "Bearer ${ORRERY_API_KEY}"', block)
        self.assertNotRegex(block, r"orr_ak_[A-Za-z0-9]")
        self.assertNotIn("sk-", block)

    def test_creates_a_missing_config_file(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "nested" / "config.yaml"
            updated = SETUP_CLI.apply_setup(config)
            self.assertEqual(config.read_text(encoding="utf-8"), updated)
        self.assertTrue(updated.startswith("mcp_servers:\n  orrery:\n"))

    def test_dry_run_does_not_write(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.yaml"
            config.write_text("model: test\n", encoding="utf-8")
            updated = SETUP_CLI.apply_setup(config, dry_run=True)
            self.assertEqual(config.read_text(encoding="utf-8"), "model: test\n")
        self.assertIn("${ORRERY_URL}", updated)

    def test_updates_orrery_and_preserves_unrelated_yaml(self) -> None:
        original = (
            "# top comment\n"
            "model: openai/gpt\n"
            "mcp_servers:\n"
            "  other:\n"
            "    url: https://other.example/mcp\n"
            "  orrery:\n"
            "    url: https://old.example/mcp\n"
            "    headers:\n"
            '      Authorization: "Bearer old-secret"\n'
            "plugins:\n"
            "  enabled:\n"
            "    - orrery\n"
        )
        updated = SETUP_CLI.update_config_text(original)
        self.assertIn("# top comment", updated)
        self.assertIn("model: openai/gpt", updated)
        self.assertIn("other:\n    url: https://other.example/mcp", updated)
        self.assertIn('url: "${ORRERY_URL}/mcp"', updated)
        self.assertNotIn("old-secret", updated)
        self.assertIn("plugins:\n  enabled:\n    - orrery", updated)
        self.assertEqual(updated.count("\n  orrery:"), 1)

    def test_second_update_is_idempotent(self) -> None:
        original = "model: test\nmcp_servers:\n  other:\n    url: x\n"
        once = SETUP_CLI.update_config_text(original)
        twice = SETUP_CLI.update_config_text(once)
        self.assertEqual(once, twice)

    def test_empty_flow_mapping_is_expanded(self) -> None:
        updated = SETUP_CLI.update_config_text("mcp_servers: {}\n")
        self.assertIn("mcp_servers:\n  orrery:", updated)

    def test_inline_orrery_entry_is_replaced_without_a_duplicate(self) -> None:
        for inline in ("orrery: {}", "orrery: {url: https://old.example/mcp}"):
            original = (
                "mcp_servers:\n"
                f"  {inline}\n"
                "  other:\n"
                "    url: https://other.example/mcp\n"
            )
            updated = SETUP_CLI.update_config_text(original)
            self.assertEqual(updated.count("  orrery:"), 1, inline)
            self.assertNotIn(inline, updated)
            self.assertIn('url: "${ORRERY_URL}/mcp"', updated)
            self.assertIn("other:\n    url: https://other.example/mcp", updated)

    def test_insertion_stays_before_comments_for_the_next_top_level_key(self) -> None:
        original = (
            "mcp_servers:\n"
            "  other:\n"
            "    url: https://other.example/mcp\n"
            "# This comment documents plugins, not mcp_servers.\n"
            "plugins:\n"
            "  enabled:\n"
            "    - orrery\n"
        )
        updated = SETUP_CLI.update_config_text(original)
        lines = updated.splitlines()
        self.assertLess(lines.index("  orrery:"), lines.index("# This comment documents plugins, not mcp_servers."))
        comment_index = lines.index("# This comment documents plugins, not mcp_servers.")
        self.assertEqual(lines[comment_index + 1], "plugins:")

    def test_bare_hermes_orrery_prints_help(self) -> None:
        output = io.StringIO()
        with redirect_stdout(output):
            exit_code = SETUP_CLI.main([])
        self.assertEqual(exit_code, 2)
        self.assertIn("usage: hermes orrery", output.getvalue())
        self.assertIn("setup", output.getvalue())

    def test_inline_non_empty_mapping_is_refused(self) -> None:
        with self.assertRaises(SETUP_CLI.SetupError):
            SETUP_CLI.update_config_text("mcp_servers: {orrery: {url: x}}\n")

    def test_cli_dry_run_prints_without_writing(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.yaml"
            output = io.StringIO()
            with redirect_stdout(output):
                exit_code = SETUP_CLI.main(["setup", "--config", str(config), "--dry-run"])
            self.assertEqual(exit_code, 0)
            self.assertIn("${ORRERY_URL}/mcp", output.getvalue())
            self.assertFalse(config.exists())

    def test_cli_writes_and_is_idempotent(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "config.yaml"
            with redirect_stdout(io.StringIO()):
                self.assertEqual(SETUP_CLI.main(["setup", "--config", str(config)]), 0)
            first = config.read_text(encoding="utf-8")
            with redirect_stdout(io.StringIO()):
                self.assertEqual(SETUP_CLI.main(["setup", "--config", str(config)]), 0)
            self.assertEqual(config.read_text(encoding="utf-8"), first)


class PackagingTests(HermeticTestCase):
    def test_manifest_declares_the_tool_and_every_hook_without_requires_env(self) -> None:
        text = (HARNESS_DIR / "plugin.yaml").read_text(encoding="utf-8")
        self.assertIn("name: orrery\n", text)
        self.assertIn("version: 0.1.6\n", text)
        self.assertIn("provides_tools:\n  - orrery_wait_for_input\n", text)
        self.assertIn("provides_hooks:\n", text)
        for name in HOOKS.HOOK_NAMES:
            self.assertIn(f"  - {name}\n", text)
        self.assertNotIn("pre_tool_call", text)
        self.assertNotIn("requires_env", text)

    def test_pyproject_is_zero_dependency_and_uses_the_host_entry_point(self) -> None:
        try:
            import tomllib
        except ImportError:  # Python 3.10 has no tomllib
            self.skipTest("tomllib requires Python 3.11+")
        with (HARNESS_DIR / "pyproject.toml").open("rb") as handle:
            manifest = tomllib.load(handle)
        self.assertEqual(manifest["project"]["name"], "orrery-hermes")
        self.assertEqual(manifest["project"]["version"], "0.1.6")
        self.assertEqual(manifest["project"]["requires-python"], ">=3.10")
        self.assertEqual(manifest["project"]["dependencies"], [])
        self.assertEqual(
            manifest["project"]["entry-points"]["hermes_agent.plugins"],
            {"orrery": "orrery_hermes:register"},
        )
        self.assertEqual(
            manifest["tool"]["setuptools"]["package-data"],
            {"orrery_hermes": ["skills/*/SKILL.md"]},
        )

    def test_version_lives_in_one_python_module(self) -> None:
        self.assertIn('__version__ = "0.1.6"', (HARNESS_DIR / "version.py").read_text(encoding="utf-8"))
        for name in ("__init__.py", "setup_cli.py"):
            self.assertNotIn(
                "0.1.6",
                (HARNESS_DIR / name).read_text(encoding="utf-8"),
                f"{name} must import version.py instead of duplicating the version",
            )

    def test_runtime_source_imports_only_the_standard_library_and_itself(self) -> None:
        standard = set(sys.stdlib_module_names)
        for path in HARNESS_DIR.glob("*.py"):
            text = path.read_text(encoding="utf-8")
            for module in re.findall(r"^(?:from|import)\s+([A-Za-z_][\w.]*)", text, re.MULTILINE):
                root = module.split(".", 1)[0]
                self.assertIn(
                    root,
                    standard,
                    f"{path.name} imports third-party module {module}",
                )


if __name__ == "__main__":
    unittest.main()
