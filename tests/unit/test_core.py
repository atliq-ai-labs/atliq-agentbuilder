"""Identifiers, settings, encryption, pagination cursors, logging and errors."""

from __future__ import annotations

import base64
import io
import json
import logging

import pytest
from cryptography.fernet import Fernet

from atliq_agentbuilder.config import ConfigError, Settings, parse_api_keys
from atliq_agentbuilder.core.crypto import SecretBox, sign_session, verify_session
from atliq_agentbuilder.core.errors import llm_error_code
from atliq_agentbuilder.core.ids import new_id, ulid
from atliq_agentbuilder.core.pagination import decode_cursor, encode_cursor
from atliq_agentbuilder.telemetry.logging import JsonFormatter, configure_logging


def test_ids_are_prefixed_sortable_ulids() -> None:
    ids = [new_id("run") for _ in range(2000)]
    assert all(i.startswith("run_") and len(i) == 4 + 26 for i in ids)
    assert ids == sorted(ids) and len(set(ids)) == 2000
    assert len(ulid()) == 26 and set(ulid()) <= set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
    for prefix in ("stp", "apr", "tool", "cnv", "call", "prj", "req"):
        assert new_id(prefix).startswith(prefix + "_")
    with pytest.raises(ValueError):
        new_id("nope")


def test_api_keys_are_parsed_with_roles() -> None:
    keys = parse_api_keys("ops-bot:ab-key-1:finance_lead|ops,dev:ab-key-2")
    assert [(k.name, k.key, k.roles) for k in keys] == [("ops-bot", "ab-key-1", ("finance_lead", "ops")), ("dev", "ab-key-2", ())]
    assert "ab-key-1" not in repr(keys[0])
    assert parse_api_keys("") == ()
    for bad in ("justaname", "a:", ":b", "a:k,a:k2", "bad name:k"):
        with pytest.raises(ConfigError):
            parse_api_keys(bad)


def test_settings_from_the_environment() -> None:
    s = Settings.from_env({"WORKERS": "7", "API_KEYS": "k:v:r", "LLM_MODE": "LIVE", "STORE_CONTENT": "false", "UI_ROLES": "a|b", "DATABASE_URL": "postgresql+psycopg://u:p@h:1/d"})
    assert s.workers == 7 and s.llm_mode == "live" and s.store_content is False and s.ui_roles == ("a", "b")
    assert s.psycopg_dsn == "postgresql://u:p@h:1/d" and s.sync_database_url == "postgresql+psycopg://u:p@h:1/d"
    defaults = Settings.from_env({})
    assert (defaults.workers, defaults.project_workers, defaults.project_memory_mb, defaults.project_timeout_s, defaults.project_max_upload_mb) == (4, 2, 256, 600, 50)
    assert defaults.llm_mode == "mock" and defaults.ui_user == "admin" and defaults.store_content is True and defaults.otel_capture_content is False
    for bad in ({"WORKERS": "0"}, {"WORKERS": "many"}, {"LLM_MODE": "maybe"}, {"STORE_CONTENT": "perhaps"}, {"PRINCIPAL_SIGNING_KEY": "not base64!!"}, {"PRINCIPAL_SIGNING_KEY": base64.b64encode(b"short").decode()}):
        with pytest.raises(ConfigError):
            Settings.from_env(bad)
    key = base64.b64encode(b"x" * 32).decode()
    assert Settings.from_env({"PRINCIPAL_SIGNING_KEY": key}).principal_key_bytes == b"x" * 32


def test_the_secret_box_round_trips_and_generates_a_key_file(tmp_path: object) -> None:
    from pathlib import Path

    base = Path(str(tmp_path))
    settings = Settings(projects_dir=str(base / "data" / "projects"))
    box = SecretBox.from_settings(settings)
    token = box.encrypt("hunter2-value")
    assert b"hunter2" not in token and box.decrypt(token) == "hunter2-value"
    again = SecretBox.from_settings(settings)  # reads the key it wrote
    assert again.decrypt(token) == "hunter2-value" and (base / "data" / "secrets.key").exists()
    other = SecretBox(Fernet.generate_key())
    with pytest.raises(ValueError):
        other.decrypt(token)
    with pytest.raises(ConfigError):
        SecretBox(b"not a key")
    configured = SecretBox.from_settings(Settings(secrets_key=Fernet.generate_key().decode()))
    assert configured.signing_key("session") != configured.signing_key("other")


def test_session_tokens_expire_and_cannot_be_forged() -> None:
    key = b"k" * 32
    token = sign_session(key, {"user": "admin"}, 60, now=1000)
    assert verify_session(key, token, now=1030) == {"user": "admin", "exp": 1060}
    assert verify_session(key, token, now=1061) is None
    assert verify_session(b"other" * 8, token, now=1030) is None
    assert verify_session(key, token + "x", now=1030) is None and verify_session(key, "garbage", now=1030) is None


def test_cursors_round_trip() -> None:
    assert decode_cursor(encode_cursor({"t": "2026-01-01T00:00:00+00:00", "i": "run_1"})) == {"t": "2026-01-01T00:00:00+00:00", "i": "run_1"}
    assert decode_cursor(None) is None and decode_cursor("") is None
    from atliq_agentbuilder.core.errors import ApiError

    with pytest.raises(ApiError):
        decode_cursor("not-a-cursor!!")


def test_model_failures_map_to_the_documented_codes() -> None:
    assert llm_error_code(429) == "LLM_RATE_LIMITED"
    assert llm_error_code(None, "Timeout: model request timed out") == "LLM_TIMEOUT"
    assert llm_error_code(503) == "LLM_UNAVAILABLE" and llm_error_code(None, "connection refused") == "LLM_UNAVAILABLE"


def test_logs_are_json() -> None:
    stream = io.StringIO()
    configure_logging("info", stream)
    log = logging.getLogger("atliq.test")
    log.info("hello %s", "world", extra={"run": "r1"})
    log.warning("careful")
    try:
        raise RuntimeError("boom")
    except RuntimeError:
        log.exception("failed")
    lines = [json.loads(x) for x in stream.getvalue().splitlines()]
    assert lines[0]["message"] == "hello world" and lines[0]["level"] == "info" and lines[0]["run"] == "r1" and lines[0]["ts"].endswith("Z")
    assert lines[1]["level"] == "warning" and "boom" in lines[2]["exc"]
    assert isinstance(JsonFormatter(), logging.Formatter)
