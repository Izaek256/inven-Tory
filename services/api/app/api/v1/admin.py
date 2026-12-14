"""
Admin endpoints — genesis and restore bootstrap.

Security model (1.5.0):
- ``/genesis`` is create-only and requires a single-use setup code. It can no
  longer overwrite an existing user, role, password or store.
- ``/restore/*`` requires a Bearer token. Credentials in the request body are
  gone; the token is the only proof of identity.
"""

from __future__ import annotations

import logging
import uuid
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.core.config import settings
from app.core.rate_limit import client_ip, rate_limiter
from app.core.security import create_access_token
from app.models.device import Device
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.store import Store
from app.models.user import User
from app.services.tenant_claim import claim_tenant

logger = logging.getLogger(__name__)

router = APIRouter(tags=["admin"])


class GenesisRequest(BaseModel):
    setup_code: str = Field(..., min_length=1, max_length=64)
    username: str = Field(..., min_length=1, max_length=100)
    email: str = Field(..., min_length=1, max_length=255)
    full_name: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=8)
    store_id: str = Field(..., min_length=1, max_length=36)
    store_code: str = Field(..., min_length=1, max_length=50)
    store_name: str = Field(..., min_length=1, max_length=255)
    store_address: str | None = Field(default=None, max_length=500)


class GenesisResponse(BaseModel):
    success: bool
    message: str
    username: str
    store_code: str
    tenant_id: str


class RestorePreview(BaseModel):
    stores_count: int
    products_count: int
    transactions_count: int
    last_sync_timestamp: str
    estimated_critical_time_seconds: int
    estimated_total_time_minutes: int


class RestoreStartResponse(BaseModel):
    restore_id: str
    access_token: str


def _restore_rate_limit(request: Request, current_user: User) -> None:
    key = f"restore:{current_user.id}:{client_ip(request)}"
    if not rate_limiter.hit(key, settings.restore_rate_limit_per_minute, 60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many restore requests. Try again in a minute.",
            headers={"Retry-After": "60"},
        )


@router.post("/genesis", response_model=GenesisResponse)
async def run_genesis(
    body: GenesisRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
) -> GenesisResponse:
    """Create the first account of a tenant. Never updates existing rows."""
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
    except HTTPException:
        await db.rollback()
        raise
    except Exception:
        await db.rollback()
        logger.exception("Genesis failed")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=(
                "The account could not be created. The setup code is still unused; "
                "please try again."
            ),
        )
    logger.info(
        "Genesis completed: tenant=%s user=%s store_code=%s",
        result.tenant_id,
        result.username,
        result.store_code,
    )
    return GenesisResponse(
        success=True,
        message="Tenant and first server account created.",
        username=result.username,
        store_code=result.store_code,
        tenant_id=result.tenant_id,
    )


@router.post("/restore/preview", response_model=RestorePreview)
async def validate_restore_credentials(
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    current_user: User = Depends(get_current_user),  # noqa: B008
) -> RestorePreview:
    """Return a preview of the authenticated tenant's restore data."""
    _restore_rate_limit(request, current_user)

    stores_count = (
        await db.execute(select(func.count()).select_from(Store).where(Store.is_active.is_(True)))
    ).scalar_one() or 0
    products_count = (await db.execute(select(func.count()).select_from(Product))).scalar_one() or 0
    transactions_count = (
        await db.execute(select(func.count()).select_from(InventoryTransaction))
    ).scalar_one() or 0

    return RestorePreview(
        stores_count=stores_count,
        products_count=products_count,
        transactions_count=transactions_count,
        last_sync_timestamp=datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC"),
        estimated_critical_time_seconds=max(15, (products_count + stores_count) // 100),
        estimated_total_time_minutes=max(2, (transactions_count // 1000) + 2),
    )


@router.post("/restore/start", response_model=RestoreStartResponse)
async def start_prioritized_restore(
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    current_user: User = Depends(get_current_user),  # noqa: B008
) -> RestoreStartResponse:
    """Return a restore id and a fresh access token for the phased restore."""
    _restore_rate_limit(request, current_user)

    restore_id = f"restore_{uuid.uuid4().hex[:16]}"
    access_token = create_access_token(
        user_id=str(current_user.id),
        role=current_user.role,
        device_id="RESTORE-CLIENT",
        tenant_id=current_user.tenant_id,
    )

    now = datetime.now(UTC)
    restore_device = await db.scalar(select(Device).where(Device.id == "RESTORE-CLIENT").limit(1))
    if restore_device is None:
        anchor_store_id = current_user.assigned_store_id
        if anchor_store_id is None:
            anchor_store_id = await db.scalar(select(Store.id).limit(1))
        if anchor_store_id is not None:
            db.add(
                Device(
                    id="RESTORE-CLIENT",
                    tenant_id=current_user.tenant_id,
                    store_id=anchor_store_id,
                    device_name="Restore Client (temporary)",
                    is_active=True,
                    registered_at=now,
                )
            )
    elif not restore_device.is_active:
        restore_device.is_active = True
        restore_device.revocation_reason = None
        restore_device.revoked_at = None

    await db.commit()
    logger.info("[RESTORE] Issued restore token %s for user %s", restore_id, current_user.id)
    return RestoreStartResponse(restore_id=restore_id, access_token=access_token)
