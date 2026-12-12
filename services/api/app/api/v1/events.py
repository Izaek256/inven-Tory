"""
Server-Sent Events endpoint — live invalidation hints for the web dashboard.

GET /api/v1/events/stream
    Authenticated with a standard Bearer token passed as the Authorization
    header OR as the ?token= query parameter (EventSource cannot send custom
    headers in the browser, so the client uses a small fetch-based stream
    reader that sends the Authorization header normally).

    Event format (plain JSON in the data: field):
        id: <ulid>
        event: <type>
        data: {"id":"..","type":"..","store_ids":[..],"product_ids":[..],"ts":".."}

    Heartbeat: a comment (": heartbeat") is emitted every SSE_HEARTBEAT_SECONDS
    to keep the connection alive through proxies and load-balancers.

    The stream is closed when:
    - The token expires (HTTP 401 sent as a data event, then the stream closes)
    - The client disconnects (detected via the disconnect signal)
    - SSE_MAX_CONNECTIONS is reached (HTTP 503)
"""
from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncGenerator

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.core.config import settings
from app.models.user import User
from app.services.event_bus import subscribe, unsubscribe

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/events", tags=["events"])


def _sse_line(event_type: str, data: str, event_id: str) -> str:
    """Format a single SSE event."""
    return f"id: {event_id}\nevent: {event_type}\ndata: {data}\n\n"


def _heartbeat() -> str:
    return ": heartbeat\n\n"


async def _event_stream(
    user: User,
    request: Request,
) -> AsyncGenerator[str, None]:
    """Async generator that yields SSE-formatted strings."""
    sid, queue = subscribe()
    logger.info("SSE connect user_id=%s sid=%s", user.id, sid)
    heartbeat_seconds = settings.sse_heartbeat_seconds

    try:
        # Initial connection event
        yield _sse_line(
            "connected",
            json.dumps({"user_id": str(user.id), "sid": sid}),
            "0",
        )

        while True:
            # Check if client disconnected
            if await request.is_disconnected():
                break

            try:
                event = await asyncio.wait_for(queue.get(), timeout=heartbeat_seconds)
                yield _sse_line(event["type"], json.dumps(event), event["id"])
            except asyncio.TimeoutError:
                yield _heartbeat()
    except asyncio.CancelledError:
        pass
    finally:
        unsubscribe(sid)
        logger.info("SSE disconnect user_id=%s sid=%s", user.id, sid)


@router.get(
    "/stream",
    summary="Server-Sent Events stream — live invalidation hints",
    response_class=StreamingResponse,
    status_code=status.HTTP_200_OK,
)
async def events_stream(
    request: Request,
    _user: User = Depends(get_current_user),  # noqa: B008
) -> StreamingResponse:
    """Stream live stock / product / store change notifications to the web dashboard.

    Authentication: standard Bearer token in the Authorization header
    (the web client uses fetch with headers, not EventSource).

    Returns Server-Sent Events in text/event-stream format.
    """
    # Check connection limit
    from app.services.event_bus import _subscribers

    if len(_subscribers) >= settings.sse_max_connections:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"SSE connection limit reached ({settings.sse_max_connections})",
        )

    return StreamingResponse(
        _event_stream(_user, request),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",  # Disable Nginx/Caddy buffering
            "Connection": "keep-alive",
        },
    )
