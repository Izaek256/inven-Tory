"""Shared tenant/account claim used by ``/tenants/claim`` and ``/genesis``.

The whole claim runs in the caller's transaction. The caller commits on
success and rolls back on any error, so a failed claim never burns the setup
code and never leaves a half-created tenant behind.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import hash_password
from app.core.setup_codes import hash_setup_code
from app.models.device import Device
from app.models.setup_code import SetupCode
from app.models.store import Store
from app.models.tenant import Tenant
from app.models.user import User

_INVALID_CODE = "Invalid or expired setup code."


def web_device_id_for(tenant_id: str) -> str:
    """Per-tenant dashboard device id (``DEV-`` + 32 hex chars = 36)."""
    compact = tenant_id.replace("-", "")[:32]
    return f"WEB-{compact}"


@dataclass
class ClaimResult:
    tenant_id: str
    user_id: int
    username: str
    store_id: str
    store_code: str


async def claim_tenant(
    db: AsyncSession,
    *,
    setup_code: str,
    username: str,
    email: str,
    full_name: str,
    password: str,
    store_code: str,
    store_name: str,
    store_address: str | None = None,
    store_id: str | None = None,
) -> ClaimResult:
    """Create the first account of a tenant from a single-use setup code.

    Order matters on PostgreSQL: the store must exist before the user that
    points at it (``fk_users_assigned_store_id``).  Never updates an existing
    user or store.  Caller commits.
    """
    now = datetime.now(UTC)
    code_hash = hash_setup_code(setup_code)

    code = (
        await db.execute(select(SetupCode).where(SetupCode.code_hash == code_hash))
    ).scalar_one_or_none()
    if code is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=_INVALID_CODE)
    if code.used_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This setup code has already been used.",
        )
    if code.revoked_at is not None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=_INVALID_CODE)
    expires_at = code.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at <= now:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=_INVALID_CODE)

    tenant = (
        await db.execute(select(Tenant).where(Tenant.id == code.tenant_id))
    ).scalar_one_or_none()
    if tenant is None or not tenant.is_active:
        # Same message for unknown/disabled tenant: never disclose existence.
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=_INVALID_CODE)

    username = username.strip()
    existing = (
        await db.execute(select(User).where(User.username == username))
    ).scalar_one_or_none()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                "An account with that username already exists. "
                "Sign in with the existing account instead of claiming a new one."
            ),
        )

    sid = (store_id or str(uuid4())).strip()
    if await db.scalar(select(Store.id).where(Store.id == sid).limit(1)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Store '{sid}' already exists on this server.",
        )

    code_upper = store_code.strip().upper()
    if await db.scalar(select(Store.id).where(Store.code == code_upper).limit(1)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Store code '{code_upper}' already exists on this server.",
        )

    # Burn the code atomically: only one concurrent claim can win.
    burned = await db.execute(
        update(SetupCode)
        .where(SetupCode.id == code.id, SetupCode.used_at.is_(None))
        .values(used_at=now)
    )
    if burned.rowcount != 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This setup code has already been used.",
        )

    # 1. Store first — the user's assigned_store_id references it.
    store = Store(
        id=sid,
        tenant_id=tenant.id,
        code=code_upper,
        name=store_name.strip(),
        address=(store_address or "").strip() or None,
        is_active=True,
        created_at=now,
        updated_at=now,
    )
    db.add(store)
    await db.flush()

    # 2. The first server account for this tenant.
    user = User(
        tenant_id=tenant.id,
        username=username,
        email=email.strip(),
        full_name=full_name.strip(),
        hashed_password=hash_password(password),
        role="GLOBAL_ADMIN",
        assigned_store_id=sid,
        is_active=True,
        is_superuser=True,
        is_verified=True,
        created_at=now,
        updated_at=now,
    )
    db.add(user)
    await db.flush()

    # 3. Per-tenant dashboard device. Never re-point another tenant's device.
    web_device_id = web_device_id_for(tenant.id)
    web_dev = await db.scalar(select(Device).where(Device.id == web_device_id).limit(1))
    if web_dev is None:
        db.add(
            Device(
                id=web_device_id,
                tenant_id=tenant.id,
                store_id=sid,
                device_name="Web Management Dashboard",
                is_active=True,
                registered_at=now,
            )
        )
    elif web_dev.tenant_id in (None, tenant.id):
        web_dev.store_id = sid
        web_dev.is_active = True
        web_dev.revoked_at = None
        web_dev.revocation_reason = None

    # 4. Link the consumed code to the first user for audit.
    await db.execute(
        update(SetupCode).where(SetupCode.id == code.id).values(used_by_user_id=user.id)
    )

    await db.flush()
    return ClaimResult(
        tenant_id=tenant.id,
        user_id=user.id,
        username=user.username,
        store_id=sid,
        store_code=code_upper,
    )


__all__ = ["ClaimResult", "claim_tenant", "web_device_id_for"]
