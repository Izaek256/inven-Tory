"""
Tests for the SSE live-events endpoint and the in-process event bus.

Covers:
  - /events/stream rejects unauthenticated requests.
  - The route returns an SSE response with the right headers.
  - Connection limit returns 503.
  - The generator opens with a `connected` event and then heartbeats.
  - publish_change fans out to every subscriber with an ISO timestamp.
  - Large product-id batches collapse to "all".
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import UTC, datetime

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.v1.events import _event_stream, events_stream
from app.core.config import settings
from app.core.security import create_access_token, hash_password
from app.models.user import User
from app.services.event_bus import (
    COALESCE_THRESHOLD_PRODUCT_IDS,
    _subscribers,
    publish_change,
    subscribe,
    unsubscribe,
)

URL = "/api/v1/events/stream"


class _ConnectedRequest:
    """Minimal Request stand-in that never reports a disconnect."""

    async def is_disconnected(self) -> bool:
        return False


async def _seed_user(db: AsyncSession) -> User:
    username = f"u_{uuid.uuid4().hex[:8]}"
    user = User(
        email=f"{username}@example.com",
        username=username,
        hashed_password=hash_password("pw"),
        role="STORE_MANAGER",
        is_active=True,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add(user)
    await db.flush()
    await db.commit()
    return user


def _headers(user: User) -> dict[str, str]:
    token = create_access_token(user_id=str(user.id), role=user.role, device_id="REFRESH_NO_DEVICE")
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture(autouse=True)
def _reset_subscribers() -> None:
    _subscribers.clear()
    yield
    _subscribers.clear()


def test_stream_requires_auth(client: TestClient) -> None:
    assert client.get(URL).status_code == 401


@pytest.mark.asyncio
async def test_route_returns_sse_response(db_session: AsyncSession) -> None:
    user = await _seed_user(db_session)

    response = await events_stream(_ConnectedRequest(), user)  # type: ignore[arg-type]

    assert response.status_code == 200
    assert response.media_type == "text/event-stream"
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"


@pytest.mark.asyncio
async def test_route_rejects_when_connection_limit_reached(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await _seed_user(db_session)
    monkeypatch.setattr(settings, "sse_max_connections", 0)

    with pytest.raises(HTTPException) as exc:
        await events_stream(_ConnectedRequest(), user)  # type: ignore[arg-type]

    assert exc.value.status_code == 503


@pytest.mark.asyncio
async def test_stream_emits_connected_then_heartbeat(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = await _seed_user(db_session)
    monkeypatch.setattr(settings, "sse_heartbeat_seconds", 0.01)

    stream = _event_stream(user, _ConnectedRequest())  # type: ignore[arg-type]
    try:
        connected = await asyncio.wait_for(anext(stream), timeout=1)
        lines = connected.splitlines()
        assert lines[0].startswith("id: ")
        assert lines[1] == "event: connected"
        data_line = lines[2]
        payload = json.loads(data_line.removeprefix("data: "))
        assert payload["user_id"] == str(user.id)

        heartbeat = await asyncio.wait_for(anext(stream), timeout=1)
        assert heartbeat == ": heartbeat\n\n"
    finally:
        await stream.aclose()
    assert _subscribers == {}


@pytest.mark.asyncio
async def test_publish_change_fans_out_to_all_subscribers() -> None:
    sid_a, queue_a = subscribe()
    sid_b, queue_b = subscribe()
    try:
        await publish_change("stock.changed", store_ids=["s1"], product_ids=["p1"])
        for q in (queue_a, queue_b):
            event = await asyncio.wait_for(q.get(), timeout=1)
            assert event["type"] == "stock.changed"
            assert event["store_ids"] == ["s1"]
            assert event["product_ids"] == ["p1"]
            assert event["id"]
            datetime.fromisoformat(event["ts"])
    finally:
        unsubscribe(sid_a)
        unsubscribe(sid_b)


@pytest.mark.asyncio
async def test_publish_change_collapses_large_product_batches() -> None:
    sid, queue = subscribe()
    try:
        ids = [f"p{i}" for i in range(COALESCE_THRESHOLD_PRODUCT_IDS + 1)]
        await publish_change("stock.changed", product_ids=ids)
        event = await asyncio.wait_for(queue.get(), timeout=1)
        assert event["product_ids"] == ["all"]
    finally:
        unsubscribe(sid)
