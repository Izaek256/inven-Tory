"""Tenant claim endpoint — the single gate for creating the first server account."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db
from app.core.config import settings
from app.core.rate_limit import client_ip, rate_limiter
from app.services.tenant_claim import claim_tenant

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/tenants", tags=["tenants"])


class ClaimRequest(BaseModel):
    setup_code: str = Field(..., min_length=1, max_length=64)
    username: str = Field(..., min_length=1, max_length=100)
    email: str = Field(..., min_length=1, max_length=255)
    full_name: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=8)
    store_code: str = Field(..., min_length=1, max_length=50)
    store_name: str = Field(..., min_length=1, max_length=255)
    store_address: str | None = Field(default=None, max_length=500)
    store_id: str | None = Field(default=None, min_length=1, max_length=36)


class ClaimResponse(BaseModel):
    success: bool
    tenant_id: str
    server_id: str
    user_id: int
    username: str
    store_id: str
    store_code: str


@router.post("/claim", response_model=ClaimResponse, status_code=status.HTTP_201_CREATED)
async def claim(
    body: ClaimRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
) -> ClaimResponse:
    """Create a tenant's first account from a single-use setup code.

    Rate limited per client IP and locked out after repeated invalid codes.
    """
    ip = client_ip(request)
    limit_key = f"claim:ip:{ip}"
    lock_key = f"claim:fail:{ip}"

    locked = rate_limiter.is_locked(lock_key)
    if locked:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many attempts. Try again in {locked} seconds.",
            headers={"Retry-After": str(locked)},
        )
    if not rate_limiter.hit(limit_key, settings.claim_rate_limit_per_hour, 3600):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many setup attempts. Try again later.",
            headers={"Retry-After": "3600"},
        )

    try:
        result = await claim_tenant(
            db,
            setup_code=body.setup_code,
            username=body.username,
            email=body.email,
            full_name=body.full_name,
            password=body.password,
            store_code=body.store_code,
            store_name=body.store_name,
            store_address=body.store_address,
            store_id=body.store_id,
        )
        await db.commit()
    except HTTPException as exc:
        await db.rollback()
        if exc.status_code in (400, 409):
            rate_limiter.record_failure(lock_key)
        logger.warning("TENANT_CLAIM_FAILED ip=%s status=%s", ip, exc.status_code)
        raise
    except Exception:
        # A DB or unexpected failure must not burn the code or leave rows behind.
        await db.rollback()
        logger.exception("TENANT_CLAIM_ERROR ip=%s", ip)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                "The account could not be created. The setup code is still unused; "
                "please try again."
            ),
        )

    rate_limiter.clear(lock_key)
    logger.info(
        "TENANT_CLAIMED tenant_id=%s user_id=%s store_code=%s",
        result.tenant_id,
        result.user_id,
        result.store_code,
    )
    return ClaimResponse(
        success=True,
        tenant_id=result.tenant_id,
        server_id=result.tenant_id,
        user_id=result.user_id,
        username=result.username,
        store_id=result.store_id,
        store_code=result.store_code,
    )
