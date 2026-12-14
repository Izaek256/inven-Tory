"""Small in-process rate limiter and lockout tracker.

Good enough for a single VPS deployment.  With multiple Uvicorn workers each
worker keeps its own counters, so the effective limit is multiplied by the
worker count.  A Redis/DB-backed limiter is the upgrade path if this becomes a
problem.
"""

from __future__ import annotations

import math
import threading
import time
from collections import deque

from app.core.config import settings


class RateLimiter:
    """Sliding-window hit counter plus failure lockout, keyed by string."""

    def __init__(self) -> None:
        self._hits: dict[str, deque[float]] = {}
        self._failures: dict[str, deque[float]] = {}
        self._locked_until: dict[str, float] = {}
        self._lock = threading.Lock()

    def reset(self) -> None:
        with self._lock:
            self._hits.clear()
            self._failures.clear()
            self._locked_until.clear()

    def hit(self, key: str, limit: int, window_seconds: int) -> bool:
        """Record a request. Return False when the limit is exceeded."""
        if not settings.rate_limit_enabled:
            return True
        now = time.monotonic()
        with self._lock:
            bucket = self._hits.setdefault(key, deque())
            cutoff = now - window_seconds
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            if len(bucket) >= limit:
                return False
            bucket.append(now)
            return True

    def is_locked(self, key: str) -> int:
        """Return remaining lockout seconds (0 when not locked)."""
        if not settings.rate_limit_enabled:
            return 0
        now = time.monotonic()
        with self._lock:
            until = self._locked_until.get(key, 0)
            if until <= now:
                self._locked_until.pop(key, None)
                return 0
            return max(1, math.ceil(until - now))

    def record_failure(self, key: str) -> None:
        if not settings.rate_limit_enabled:
            return
        now = time.monotonic()
        window = settings.login_lockout_window_minutes * 60
        with self._lock:
            bucket = self._failures.setdefault(key, deque())
            cutoff = now - window
            while bucket and bucket[0] < cutoff:
                bucket.popleft()
            bucket.append(now)
            if len(bucket) >= settings.login_lockout_threshold:
                self._locked_until[key] = now + settings.login_lockout_minutes * 60
                bucket.clear()

    def clear(self, key: str) -> None:
        with self._lock:
            self._failures.pop(key, None)
            self._locked_until.pop(key, None)


rate_limiter = RateLimiter()


def client_ip(request) -> str:
    """Real client address (Uvicorn resolves X-Forwarded-For for trusted proxies)."""
    return request.client.host if request.client else "unknown"


__all__ = ["RateLimiter", "client_ip", "rate_limiter"]
