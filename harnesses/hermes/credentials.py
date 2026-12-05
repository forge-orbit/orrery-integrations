"""Strict, non-mixing Orrery Credential Source resolution for Hermes.

Exactly one origin supplies connection details (ADR 0001): the process
environment, or a local Orrery config file that references a separate secret
key file. Values from the two origins are never combined, and there is no
implicit ``http://localhost:8080`` default, so an API key is never transmitted
to an unintended target.

Python 3.10+ standard library only.
"""

from __future__ import annotations

import json
import os
import platform as platform_module
import re
from dataclasses import dataclass
from pathlib import PurePosixPath, PureWindowsPath
from typing import Callable, Mapping, Optional
from urllib.error import HTTPError
from urllib.parse import SplitResult, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler

__all__ = [
    "CREDENTIAL_ENV_VARS",
    "CredentialError",
    "Credentials",
    "NoRedirectHandler",
    "config_file_path",
    "expand_tilde",
    "flag_enabled",
    "parse_base_url",
    "parse_config",
    "redact",
    "resolve_credentials",
    "resolve_key_file",
    "trimmed",
    "uses_env_credential_source",
    "with_path",
]

#: Environment variables whose presence selects the env Credential Source.
CREDENTIAL_ENV_VARS = (
    "ORRERY_URL",
    "ORRERY_API_KEY",
    "ORRERY_AGENT_KEY",
    "ORRERY_API_KEY_FILE",
    "ORRERY_AGENT_KEY_FILE",
)

#: Config-file fields that would place a raw secret inside ``config.json``.
_INLINE_KEY_FIELDS = ("apiKey", "agentKey", "key", "token", "secret", "password")

_TRUTHY_OFF = frozenset(("0", "false", "off", "no"))
_CONTROL_CHARACTERS = re.compile(r"[\x00-\x20\x7f]")


class CredentialError(Exception):
    """An actionable Credential Source failure with a stable ``code``."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class Credentials:
    """Resolved Orrery connection details from exactly one Credential Source."""

    source: str
    url: str
    key: str
    config_path: Optional[str] = None
    key_file: Optional[str] = None


def trimmed(value: object) -> Optional[str]:
    """A non-blank trimmed string, or ``None``."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text or None


def flag_enabled(value: object) -> bool:
    """True when an opt-in diagnostic switch such as ``ORRERY_HOOK_DEBUG`` is on."""
    raw = trimmed(value)
    return raw is not None and raw.lower() not in _TRUTHY_OFF


def default_platform() -> str:
    """Return ``"win32"`` or ``"posix"`` for the running interpreter."""
    return "win32" if os.name == "nt" or platform_module.system() == "Windows" else "posix"


def _path_api(platform: str):
    return PureWindowsPath if platform == "win32" else PurePosixPath


def home_directory(env: Mapping[str, str], platform: str) -> Optional[str]:
    """The platform home directory named by the environment, or ``None``."""
    if platform == "win32":
        return trimmed(env.get("USERPROFILE")) or trimmed(env.get("HOME"))
    return trimmed(env.get("HOME"))


def expand_tilde(value: object, env: Mapping[str, str], platform: str) -> Optional[str]:
    """Expand a leading ``~/`` (or ``~\\`` on Windows) to the home directory."""
    raw = trimmed(value)
    if raw is None:
        return None
    home = home_directory(env, platform)
    if home is None:
        return raw
    if raw == "~":
        return home
    prefix = re.compile(r"^~[\\/]" if platform == "win32" else r"^~/")
    if not prefix.match(raw):
        return raw
    return str(_path_api(platform)(home) / raw[2:])


def config_file_path(env: Mapping[str, str], platform: Optional[str] = None) -> Optional[str]:
    """Resolve exactly one Orrery config file path by strict precedence.

    ``ORRERY_CONFIG_FILE`` then ``$XDG_CONFIG_HOME/orrery/config.json`` then
    ``%APPDATA%\\orrery\\config.json`` on Windows or
    ``~/.config/orrery/config.json`` on POSIX. There is no fallthrough from a
    configured higher-precedence path to a lower one.
    """
    platform = platform or default_platform()
    explicit = expand_tilde(env.get("ORRERY_CONFIG_FILE"), env, platform)
    if explicit is not None:
        return explicit
    path_api = _path_api(platform)
    xdg = expand_tilde(env.get("XDG_CONFIG_HOME"), env, platform)
    if xdg is not None:
        return str(path_api(xdg) / "orrery" / "config.json")
    if platform == "win32":
        app_data = trimmed(env.get("APPDATA"))
        return None if app_data is None else str(path_api(app_data) / "orrery" / "config.json")
    home = home_directory(env, platform)
    return None if home is None else str(path_api(home) / ".config" / "orrery" / "config.json")


def parse_base_url(value: object) -> Optional[str]:
    """A strict http(s) base URL with no userinfo, query, or fragment; else ``None``."""
    raw = trimmed(value)
    if raw is None or _CONTROL_CHARACTERS.search(raw) is not None:
        return None
    try:
        url = urlsplit(raw)
    except ValueError:
        return None
    if url.scheme.lower() not in ("http", "https"):
        return None
    if not url.netloc:
        return None
    try:
        hostname = url.hostname
        # Accessing ``port`` validates it; an invalid port raises ValueError.
        url.port
    except ValueError:
        return None
    if not hostname:
        return None
    if url.username is not None or url.password is not None:
        return None
    if url.query or url.fragment:
        return None
    return raw


def with_path(base: object, suffix: str) -> str:
    """Append ``suffix`` to a base URL while preserving a reverse-proxy subpath."""
    raw = base.href if isinstance(base, SplitResult) else str(base)
    url = urlsplit(raw)
    pathname = url.path.rstrip("/") + suffix
    return urlunsplit((url.scheme, url.netloc, pathname, url.query, url.fragment))


def resolve_key_file(
    value: object,
    config_path: str,
    env: Mapping[str, str],
    platform: str,
) -> Optional[str]:
    """Resolve ``apiKeyFile`` against the config file's directory, never the cwd."""
    expanded = expand_tilde(value, env, platform)
    if expanded is None:
        return None
    path_api = _path_api(platform)
    if path_api(expanded).is_absolute():
        return expanded
    return str(path_api(config_path).parent / expanded)


def parse_config(
    text: str,
    config_path: str,
    env: Mapping[str, str],
    platform: str,
) -> tuple[str, str]:
    """Parse a ``config.json`` and return ``(url, key_file)``."""
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        raise CredentialError("config-invalid", f"{config_path} is not valid JSON.") from None
    if not isinstance(parsed, dict):
        raise CredentialError("config-invalid", f"{config_path} must contain a JSON object.")

    inline = next(
        (
            field
            for field in _INLINE_KEY_FIELDS
            if field in parsed and parsed[field] is not None
        ),
        None,
    )
    if inline is not None:
        raise CredentialError(
            "config-inline-key",
            f'{config_path} must not carry an inline "{inline}". Store the key in a '
            'restricted file and reference it with "apiKeyFile".',
        )
    if parsed.get("version") != 1 or isinstance(parsed.get("version"), bool):
        raise CredentialError("config-invalid", f'{config_path} must declare "version": 1.')
    url = parse_base_url(parsed.get("url"))
    if url is None:
        raise CredentialError(
            "config-invalid",
            f'{config_path} must declare an http(s) "url" with no userinfo, query, or fragment.',
        )
    key_file = resolve_key_file(parsed.get("apiKeyFile"), config_path, env, platform)
    if key_file is None:
        raise CredentialError("config-invalid", f'{config_path} must declare "apiKeyFile".')
    return url, key_file


def uses_env_credential_source(env: Mapping[str, str]) -> bool:
    """True when any supported credential variable is non-empty after trimming."""
    return any(trimmed(env.get(name)) is not None for name in CREDENTIAL_ENV_VARS)


def _read_text_file(path: str) -> str:
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def _env_key_file_path(env: Mapping[str, str], platform: str) -> Optional[str]:
    return expand_tilde(
        trimmed(env.get("ORRERY_API_KEY_FILE")) or trimmed(env.get("ORRERY_AGENT_KEY_FILE")),
        env,
        platform,
    )


def _load_env_key(
    env: Mapping[str, str],
    platform: str,
    read_file: Callable[[str], str],
    *,
    strict: bool,
) -> Optional[str]:
    inline = trimmed(env.get("ORRERY_API_KEY")) or trimmed(env.get("ORRERY_AGENT_KEY"))
    if inline is not None:
        return inline
    path = _env_key_file_path(env, platform)
    if path is None:
        return None
    try:
        text = read_file(path)
    except OSError:
        if strict:
            raise CredentialError("key-unreadable", f"Could not read the Orrery key file {path}.") from None
        return None
    key = trimmed(text)
    if key is None and strict:
        raise CredentialError("key-unreadable", f"The Orrery key file {path} is empty.")
    return key


def _unconfigured_message(config_path: Optional[str]) -> str:
    where = (
        "the local Orrery config file"
        if config_path is None
        else f"the local Orrery config file {config_path}"
    )
    return (
        "Orrery is not configured. Set ORRERY_URL and ORRERY_API_KEY (or "
        f'ORRERY_API_KEY_FILE) in the environment, or create {where} with '
        '{ "version": 1, "url", "apiKeyFile" }.'
    )


def resolve_credentials(
    *,
    env: Optional[Mapping[str, str]] = None,
    platform: Optional[str] = None,
    read_file: Optional[Callable[[str], str]] = None,
) -> Credentials:
    """Resolve connection details from exactly one Credential Source.

    Raises :class:`CredentialError` for every unconfigured, incomplete, or
    invalid case. A partial environment never borrows a missing value from
    ``config.json``.
    """
    env = os.environ if env is None else env
    platform = platform or default_platform()
    read_file = read_file or _read_text_file
    config_path = config_file_path(env, platform)

    if uses_env_credential_source(env):
        raw_url = trimmed(env.get("ORRERY_URL"))
        url = parse_base_url(raw_url)
        if raw_url is not None and url is None:
            raise CredentialError("env-invalid-url", "ORRERY_URL must be an HTTP or HTTPS base URL.")
        key = _load_env_key(env, platform, read_file, strict=True)
        if url is None or key is None:
            if url is None and key is None:
                missing = "Set ORRERY_URL and ORRERY_API_KEY (or ORRERY_API_KEY_FILE) for Orrery."
            elif url is None:
                missing = "Set ORRERY_URL for Orrery."
            else:
                missing = "Set ORRERY_API_KEY or ORRERY_API_KEY_FILE for Orrery."
            raise CredentialError(
                "env-incomplete",
                f"{missing} The environment Credential Source is never combined with "
                f"{config_path or 'the local Orrery config file'}; unset every ORRERY_* "
                "credential variable to load credentials from disk instead.",
            )
        return Credentials(source="env", url=url, key=key)

    if config_path is None:
        raise CredentialError("unconfigured", _unconfigured_message(config_path))
    try:
        text = read_file(config_path)
    except OSError:
        raise CredentialError("unconfigured", _unconfigured_message(config_path)) from None

    url, key_file = parse_config(text, config_path, env, platform)
    try:
        key = trimmed(read_file(key_file))
    except OSError:
        raise CredentialError(
            "key-unreadable",
            f"Could not read the Orrery key file {key_file} referenced by {config_path}.",
        ) from None
    if key is None:
        raise CredentialError(
            "key-unreadable",
            f"The Orrery key file {key_file} referenced by {config_path} is empty.",
        )
    return Credentials(
        source="config",
        url=url,
        key=key,
        config_path=config_path,
        key_file=key_file,
    )


class NoRedirectHandler(HTTPRedirectHandler):
    """Refuse every HTTP 3xx so a bearer token is never replayed elsewhere.

    ``urllib`` follows 301/302/303/307/308 by default. Returning ``None`` from
    ``redirect_request`` makes the standard handler raise ``HTTPError``; the
    explicit ``http_error_*`` methods also cover 300/305/306 and any future
    redirect handler that bypasses ``redirect_request``.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: D401 - urllib API
        return None

    def _refuse(self, req, fp, code, msg, headers):
        raise HTTPError(req.full_url, code, msg, headers, fp)

    http_error_300 = _refuse
    http_error_301 = _refuse
    http_error_302 = _refuse
    http_error_303 = _refuse
    http_error_304 = _refuse
    http_error_305 = _refuse
    http_error_306 = _refuse
    http_error_307 = _refuse
    http_error_308 = _refuse


_REDACTIONS = (
    (re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]+", re.IGNORECASE), "Bearer <redacted>"),
    (re.compile(r"orr_ak_[A-Za-z0-9_-]+"), "orr_ak_<redacted>"),
    (re.compile(r"\b(?:sk|ghp|github_pat|xoxb)[-_][A-Za-z0-9_-]{8,}"), "<redacted>"),
    (re.compile(r'(Authorization\s*[:=]\s*)"[^"]*"', re.IGNORECASE), r'\1"<redacted>"'),
    (
        re.compile(r"(Authorization\s*[:=]\s*)(?!Bearer\b|<redacted>)[^\s,;]+", re.IGNORECASE),
        r"\1<redacted>",
    ),
)


def redact(text: object) -> str:
    """Remove credential-shaped substrings from diagnostics."""
    value = str(text)
    for pattern, replacement in _REDACTIONS:
        value = pattern.sub(replacement, value)
    return value
