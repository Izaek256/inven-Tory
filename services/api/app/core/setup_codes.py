"""Setup-code generation and hashing.

Codes are random, single-use, expire after ``setup_code_ttl_days`` and are
stored only as an HMAC-SHA256 digest keyed by ``SECRET_KEY`` plus an optional
``SETUP_CODE_PEPPER``.  Rotating either key invalidates unused codes.
"""

from __future__ import annotations

import hashlib
import hmac
import secrets

from app.core.config import settings

_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # no I/O/0/1
_GROUP = 4
_GROUPS = 3


def generate_setup_code() -> str:
    """Return a human-transcribable code such as ``INV-7Q2M-9XKA-P4ZT``."""
    groups = ["".join(secrets.choice(_ALPHABET) for _ in range(_GROUP)) for _ in range(_GROUPS)]
    return "INV-" + "-".join(groups)


def hash_setup_code(code: str) -> str:
    """Return the stable hex digest stored in ``setup_codes.code_hash``."""
    normalised = code.strip().upper().encode("utf-8")
    key = f"{settings.secret_key}:{settings.setup_code_pepper}".encode()
    return hmac.new(key, normalised, hashlib.sha256).hexdigest()


__all__ = ["generate_setup_code", "hash_setup_code"]
