"""Secret encryption (Fernet) and the signing of console session cookies."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import time
from typing import Any

from cryptography.fernet import Fernet, InvalidToken

from atliq_agentbuilder.config import ConfigError, Settings

log = logging.getLogger("atliq.crypto")


class SecretBox:
    """Encrypts secret values at rest with one key from the environment (or a generated key file)."""

    def __init__(self, key: bytes) -> None:
        try:
            self._fernet = Fernet(key)
        except ValueError as exc:
            raise ConfigError("SECRETS_KEY must be a url-safe base64 Fernet key (32 bytes)") from exc
        self._key = key

    @classmethod
    def from_settings(cls, settings: Settings) -> SecretBox:
        if settings.secrets_key:
            return cls(settings.secrets_key.encode())
        path = settings.data_dir / "secrets.key"
        try:
            if path.is_file():
                return cls(path.read_bytes().strip())
            path.parent.mkdir(parents=True, exist_ok=True)
            key = Fernet.generate_key()
            path.write_bytes(key)
            try:
                path.chmod(0o600)
            except OSError:  # pragma: no cover - not supported on every platform
                pass
            log.warning("SECRETS_KEY is not set: generated a key and stored it in %s", path)
            return cls(key)
        except OSError:
            log.warning(
                "SECRETS_KEY is not set and %s is not writable: using a key that lives until restart", path
            )
            return cls(Fernet.generate_key())

    def encrypt(self, value: str) -> bytes:
        return self._fernet.encrypt(value.encode("utf-8"))

    def decrypt(self, token: bytes) -> str:
        try:
            return self._fernet.decrypt(bytes(token)).decode("utf-8")
        except InvalidToken as exc:
            raise ValueError("a stored secret cannot be decrypted with the current SECRETS_KEY") from exc

    def signing_key(self, purpose: str) -> bytes:
        """A key for signing values (derived from the secrets key; never the key itself)."""
        return hashlib.sha256(b"atliq-agentbuilder:" + purpose.encode() + b":" + self._key).digest()


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def sign_session(key: bytes, payload: dict[str, Any], ttl_s: int, now: float | None = None) -> str:
    body = dict(payload)
    body["exp"] = int((now if now is not None else time.time()) + ttl_s)
    raw = _b64(json.dumps(body, separators=(",", ":")).encode())
    return f"{raw}.{_b64(hmac.new(key, raw.encode(), hashlib.sha256).digest())}"


def verify_session(key: bytes, token: str, now: float | None = None) -> dict[str, Any] | None:
    try:
        raw, sig = token.split(".", 1)
        expected = _b64(hmac.new(key, raw.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(expected, sig):
            return None
        body = json.loads(_unb64(raw))
    except (ValueError, json.JSONDecodeError):
        return None
    if not isinstance(body, dict) or body.get("exp", 0) < (now if now is not None else time.time()):
        return None
    return body
