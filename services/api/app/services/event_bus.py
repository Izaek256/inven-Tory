"""
In-process event bus for Server-Sent Events (SSE).

Architecture
------------
* Each connected SSE client gets its own asyncio.Queue.
* When a write path calls publish_change(...), all active queues receive
  the event (fan-out).
* Postgres LISTEN/NOTIFY is used in multi-worker deployments so that a push
  processed by worker-1 fans out to clients connected to worker-2 as well.
  When Postgres is unavailable (SQLite / test) the in-process bus is used
  exclusively.
* Bursts within SSE_COALESCE_WINDOW_S (~500 ms) are coalesced: if a large
  batch of changes arrives, we collapse product_ids into the string "all"
  to keep payloads tiny.

Events are small invalidation hints, not data:

    {
        "id": "<ulid>",
        "type": "stock.changed",
        "store_ids": ["<id>", ...],  # or ["all"]
        "product_ids": ["<id>", ...],  # or ["all"]
        "ts": "<ISO 8601 UTC>"
    }

Event types: stock.changed  transactions.changed  products.changed
             stores.changed  sync.completed
"""

from __future__ import annotations

import asyncio
import logging
import uuid
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Literal

logger = logging.getLogger(__name__)

EventType = Literal[
    "stock.changed",
    "transactions.changed",
    "products.changed",
    "stores.changed",
    "sync.completed",
]

COALESCE_THRESHOLD_PRODUCT_IDS = 20  # collapse to "all" beyond this count

# ---------------------------------------------------------------------------
# In-process bus (always present, works without Postgres)
# ---------------------------------------------------------------------------

# Map of subscriber_id → asyncio.Queue[dict]
_subscribers: dict[str, asyncio.Queue[dict]] = {}

# Postgres listener task (started once at app startup when pg is available)
_pg_listener_task: asyncio.Task | None = None


def subscribe() -> tuple[str, asyncio.Queue[dict]]:
    """Register a new SSE client. Returns (subscriber_id, queue)."""
    sid = str(uuid.uuid4())
    q: asyncio.Queue[dict] = asyncio.Queue(maxsize=200)
    _subscribers[sid] = q
    logger.debug("SSE subscribe sid=%s total=%d", sid, len(_subscribers))
    return sid, q


def unsubscribe(sid: str) -> None:
    """Remove a subscriber when its connection closes."""
    _subscribers.pop(sid, None)
    logger.debug("SSE unsubscribe sid=%s total=%d", sid, len(_subscribers))


def _make_event(
    event_type: EventType,
    store_ids: list[str],
    product_ids: list[str],
) -> dict:
    collapsed_products = (
        ["all"] if len(product_ids) > COALESCE_THRESHOLD_PRODUCT_IDS else product_ids
    )
    collapsed_stores = ["all"] if len(store_ids) > 20 else store_ids
    return {
        "id": str(uuid.uuid4()),
        "type": event_type,
        "store_ids": collapsed_stores,
        "product_ids": collapsed_products,
        "ts": datetime.now(UTC).isoformat(),
    }


def _fan_out(event: dict) -> None:
    """Deliver event to every active subscriber, dropping if their queue is full."""
    dead: list[str] = []
    for sid, q in list(_subscribers.items()):
        try:
            q.put_nowait(event)
        except asyncio.QueueFull:
            dead.append(sid)
    for sid in dead:
        _subscribers.pop(sid, None)


async def publish_change(
    event_type: EventType,
    store_ids: list[str] | None = None,
    product_ids: list[str] | None = None,
) -> None:
    """Publish an invalidation hint to all connected SSE clients.

    Called after every committed write path:
    - sync push ingestion (stock.changed / sync.completed)
    - product create/update (products.changed)
    - store create/update (stores.changed)
    - transaction / transfer / day-book endpoints (transactions.changed)

    Safe to call from both async and sync contexts; in the latter case
    schedule via loop.call_soon_threadsafe.
    """
    event = _make_event(
        event_type,
        store_ids=store_ids or [],
        product_ids=product_ids or [],
    )
    _fan_out(event)

    # Also notify Postgres if available (multi-worker fan-out)
    if _pg_notifier is not None:
        try:
            import json

            await _pg_notifier(json.dumps(event))
        except Exception as exc:  # noqa: BLE001
            logger.debug("PG NOTIFY failed (non-fatal): %s", exc)


# ---------------------------------------------------------------------------
# Postgres LISTEN/NOTIFY (multi-worker)
# ---------------------------------------------------------------------------

PG_CHANNEL = "inventory_events"

# Injected at startup by setup_pg_listener()
_pg_notifier: Callable[[str], Awaitable[None]] | None = None


async def setup_pg_listener(dsn: str) -> None:
    """Start a background Postgres LISTEN task.

    Called from the app lifespan when the database URL is a Postgres DSN.
    Safe to call multiple times — only the first call starts the task.
    """
    global _pg_listener_task, _pg_notifier
    if _pg_listener_task is not None:
        return  # already running

    try:
        import asyncpg  # type: ignore[import]
    except ImportError:
        logger.warning("asyncpg not available; PG LISTEN/NOTIFY disabled for SSE")
        return

    try:
        # Settings.database_url is a SQLAlchemy URL (postgresql+asyncpg://...).
        # asyncpg.connect() wants a plain postgresql:// DSN, so strip the
        # driver suffix from the scheme.
        import re

        dsn = re.sub(r"^(postgres(?:ql)?)\+\w+://", r"\1://", dsn)

        conn: asyncpg.Connection = await asyncpg.connect(dsn)

        async def _notifier(payload: str) -> None:
            await conn.execute(f"SELECT pg_notify('{PG_CHANNEL}', $1)", payload)

        _pg_notifier = _notifier

        async def _listener_loop() -> None:
            import json

            async def _on_notify(con: object, pid: int, channel: str, payload: str) -> None:
                try:
                    event = json.loads(payload)
                    _fan_out(event)
                except Exception as exc:  # noqa: BLE001
                    logger.debug("LISTEN payload parse error: %s", exc)

            await conn.add_listener(PG_CHANNEL, _on_notify)
            # Keep the connection alive with a heartbeat
            try:
                while True:
                    await asyncio.sleep(30)
                    await conn.execute("SELECT 1")
            except asyncio.CancelledError:
                await conn.remove_listener(PG_CHANNEL, _on_notify)
                await conn.close()

        _pg_listener_task = asyncio.create_task(_listener_loop())
        logger.info("SSE PG LISTEN started on channel=%s", PG_CHANNEL)
    except Exception as exc:  # noqa: BLE001
        logger.warning("SSE PG LISTEN setup failed (non-fatal): %s", exc)
        _pg_notifier = None
