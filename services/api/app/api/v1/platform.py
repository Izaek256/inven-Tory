"""Platform administration API — a separate identity from tenant users.

Everything here is intentionally outside tenant scoping: a platform admin
manages companies and their setup codes, but never reads a company's stock,
sales or users' passwords. A tenant ``GLOBAL_ADMIN`` token has audience
``tenant`` and type ``access``, so it fails ``decode_platform_token`` and gets
401 on every route below.
"""

from __future__ import annotations

import logging
import re
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, status
from jose import JWTError
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_db
from app.core.config import settings
from app.core.rate_limit import client_ip, rate_limiter
from app.core.security import (
    create_platform_token,
    decode_platform_token,
    hash_password,
    verify_password,
)
from app.core.setup_codes import generate_setup_code, hash_setup_code
from app.models.device import Device
from app.models.platform_admin import PlatformAdmin, PlatformAuditLog
from app.models.setup_code import SetupCode
from app.models.store import Store
from app.models.sync_receipt import SyncReceipt
from app.models.tenant import Tenant
from app.models.user import User

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/platform", tags=["platform"])

_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$")


def _utc_now() -> datetime:
    return datetime.now(UTC)


# ---------------------------------------------------------------------------
# Auth dependency
# ---------------------------------------------------------------------------


async def get_current_platform_admin(
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
) -> PlatformAdmin:
    auth_header = request.headers.get("authorization", "")
    if not auth_header.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        payload = decode_platform_token(auth_header[len("Bearer ") :])
        admin_id = int(payload["sub"])
    except (JWTError, KeyError, TypeError, ValueError):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate platform credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )

    admin = await db.scalar(select(PlatformAdmin).where(PlatformAdmin.id == admin_id))
    if admin is None or not admin.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate platform credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if payload.get("ver", 0) != admin.token_version:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Could not validate platform credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )
    request.state.platform_admin_id = admin.id
    return admin


async def _audit(
    db: AsyncSession,
    request: Request,
    admin: PlatformAdmin | None,
    action: str,
    *,
    target_type: str | None = None,
    target_id: str | None = None,
    detail: str | None = None,
) -> None:
    db.add(
        PlatformAuditLog(
            actor_id=admin.id if admin else None,
            actor_username=admin.username if admin else None,
            action=action,
            target_type=target_type,
            target_id=target_id,
            detail=(detail or "")[:1000] or None,
            ip=client_ip(request),
        )
    )


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------


class PlatformLoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=100)
    password: str = Field(..., min_length=1, max_length=200)


class PlatformAdminOut(BaseModel):
    id: int
    username: str
    email: str
    full_name: str | None


class PlatformLoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    admin: PlatformAdminOut


class TenantCreate(BaseModel):
    name: str = Field(..., min_length=2, max_length=255)
    slug: str | None = Field(default=None, max_length=50)

    @field_validator("slug")
    @classmethod
    def validate_slug(cls, value: str | None) -> str | None:
        if value is None:
            return None
        slug = value.strip().lower()
        if not _SLUG_RE.match(slug):
            raise ValueError("Slug must be 3-50 chars: lowercase letters, digits and hyphens.")
        return slug


class TenantUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=255)
    is_active: bool | None = None


class TenantSummary(BaseModel):
    id: str
    name: str
    slug: str | None
    is_active: bool
    created_at: datetime
    stores: int
    devices: int
    users: int
    last_sync_at: datetime | None
    open_setup_codes: int


class SetupCodeOut(BaseModel):
    id: str
    status: str
    note: str | None
    created_at: datetime
    expires_at: datetime
    used_at: datetime | None
    used_by: str | None
    revoked_at: datetime | None


class SetupCodeCreated(SetupCodeOut):
    code: str


class SetupCodeCreate(BaseModel):
    note: str | None = Field(default=None, max_length=255)
    ttl_days: int | None = Field(default=None, ge=1, le=90)


class AuditOut(BaseModel):
    id: int
    actor_username: str | None
    action: str
    target_type: str | None
    target_id: str | None
    detail: str | None
    ip: str | None
    created_at: datetime


def _code_status(code: SetupCode, now: datetime) -> str:
    if code.revoked_at is not None:
        return "revoked"
    if code.used_at is not None:
        return "used"
    expires_at = code.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at <= now:
        return "expired"
    return "unused"


def _slugify(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:45]
    if len(slug) < 3:
        slug = f"company-{slug}".strip("-")
    return slug[:50].strip("-")


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


@router.post("/auth/login", response_model=PlatformLoginResponse)
async def platform_login(
    body: PlatformLoginRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
) -> PlatformLoginResponse:
    ip = client_ip(request)
    ip_key = f"platform_login:ip:{ip}"
    user_key = f"platform_login:user:{body.username.strip().lower()}"
    for key in (user_key, ip_key):
        retry_after = rate_limiter.is_locked(key)
        if retry_after:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=f"Too many failed attempts. Try again in {retry_after} seconds.",
                headers={"Retry-After": str(retry_after)},
            )
    if not rate_limiter.hit(ip_key, settings.login_rate_limit_per_minute, 60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many login attempts. Try again in a minute.",
            headers={"Retry-After": "60"},
        )

    admin = await db.scalar(
        select(PlatformAdmin).where(
            func.lower(PlatformAdmin.username) == body.username.strip().lower()
        )
    )
    if (
        admin is None
        or not admin.is_active
        or not verify_password(body.password, admin.hashed_password)
    ):
        rate_limiter.record_failure(user_key)
        await _audit(db, request, None, "platform.login_failed", detail=body.username[:100])
        await db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or password.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    admin.last_login_at = _utc_now()
    rate_limiter.clear(user_key)
    await _audit(db, request, admin, "platform.login")
    await db.commit()
    return PlatformLoginResponse(
        access_token=create_platform_token(str(admin.id), admin.token_version),
        admin=PlatformAdminOut(
            id=admin.id,
            username=admin.username,
            email=admin.email,
            full_name=admin.full_name,
        ),
    )


@router.get("/auth/me", response_model=PlatformAdminOut)
async def platform_me(
    admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> PlatformAdminOut:
    return PlatformAdminOut(
        id=admin.id, username=admin.username, email=admin.email, full_name=admin.full_name
    )


# ---------------------------------------------------------------------------
# Tenants
# ---------------------------------------------------------------------------


async def _summary(db: AsyncSession, tenant: Tenant) -> TenantSummary:
    stores = await db.scalar(
        select(func.count()).select_from(Store).where(Store.tenant_id == tenant.id)
    )
    devices = await db.scalar(
        select(func.count()).select_from(Device).where(Device.tenant_id == tenant.id)
    )
    users = await db.scalar(
        select(func.count()).select_from(User).where(User.tenant_id == tenant.id)
    )
    last_sync = await db.scalar(
        select(func.max(SyncReceipt.processed_at)).where(SyncReceipt.tenant_id == tenant.id)
    )
    now = _utc_now()
    open_codes = (
        await db.scalar(
            select(func.count())
            .select_from(SetupCode)
            .where(
                SetupCode.tenant_id == tenant.id,
                SetupCode.used_at.is_(None),
                SetupCode.revoked_at.is_(None),
                SetupCode.expires_at > now,
            )
        )
        or 0
    )
    return TenantSummary(
        id=tenant.id,
        name=tenant.name,
        slug=tenant.slug,
        is_active=tenant.is_active,
        created_at=tenant.created_at,
        stores=stores or 0,
        devices=devices or 0,
        users=users or 0,
        last_sync_at=last_sync,
        open_setup_codes=open_codes,
    )


@router.get("/tenants", response_model=list[TenantSummary])
async def list_tenants(
    search: str | None = None,
    active: bool | None = None,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> list[TenantSummary]:
    query = select(Tenant).order_by(Tenant.created_at.desc())
    if search and search.strip():
        pattern = f"%{search.strip().lower()}%"
        query = query.where(
            func.lower(Tenant.name).like(pattern) | func.lower(Tenant.slug).like(pattern)
        )
    if active is not None:
        query = query.where(Tenant.is_active.is_(active))
    tenants = (await db.execute(query)).scalars().all()
    return [await _summary(db, tenant) for tenant in tenants]


@router.post("/tenants", response_model=TenantSummary, status_code=status.HTTP_201_CREATED)
async def create_tenant(
    body: TenantCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> TenantSummary:
    slug = body.slug or _slugify(body.name)
    if await db.scalar(select(Tenant.id).where(Tenant.slug == slug).limit(1)):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="That slug is already in use."
        )
    tenant = Tenant(name=body.name.strip(), slug=slug)
    db.add(tenant)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="That slug is already in use."
        )
    await _audit(db, request, admin, "tenant.created", target_type="tenant", target_id=tenant.id)
    await db.commit()
    return await _summary(db, tenant)


@router.get("/tenants/{tenant_id}", response_model=TenantSummary)
async def get_tenant(
    tenant_id: str,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> TenantSummary:
    tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found.")
    return await _summary(db, tenant)


@router.patch("/tenants/{tenant_id}", response_model=TenantSummary)
async def update_tenant(
    tenant_id: str,
    body: TenantUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> TenantSummary:
    tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found.")
    if body.name is not None:
        tenant.name = body.name.strip()
    if body.is_active is not None:
        tenant.is_active = body.is_active
    tenant.updated_at = _utc_now()
    await _audit(
        db,
        request,
        admin,
        "tenant.updated",
        target_type="tenant",
        target_id=tenant.id,
        detail=f"name={tenant.name} active={tenant.is_active}",
    )
    await db.commit()
    return await _summary(db, tenant)


class TenantMembers(BaseModel):
    stores: list[dict[str, object]]
    devices: list[dict[str, object]]
    users: list[dict[str, object]]


@router.get("/tenants/{tenant_id}/members", response_model=TenantMembers)
async def tenant_members(
    tenant_id: str,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> TenantMembers:
    tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found.")
    stores = (await db.execute(select(Store).where(Store.tenant_id == tenant_id))).scalars().all()
    devices = (
        (await db.execute(select(Device).where(Device.tenant_id == tenant_id))).scalars().all()
    )
    users = (await db.execute(select(User).where(User.tenant_id == tenant_id))).scalars().all()
    return TenantMembers(
        stores=[
            {"id": s.id, "code": s.code, "name": s.name, "is_active": s.is_active} for s in stores
        ],
        devices=[
            {
                "id": d.id,
                "device_name": d.device_name,
                "store_id": d.store_id,
                "is_active": d.is_active,
                "last_seen_at": d.last_seen_at,
            }
            for d in devices
        ],
        users=[
            {
                "id": u.id,
                "username": u.username,
                "full_name": u.full_name,
                "role": u.role,
                "is_active": u.is_active,
            }
            for u in users
        ],
    )


# ---------------------------------------------------------------------------
# Setup codes
# ---------------------------------------------------------------------------


def _code_out(code: SetupCode, now: datetime, used_by: str | None = None) -> SetupCodeOut:
    return SetupCodeOut(
        id=code.id,
        status=_code_status(code, now),
        note=code.note,
        created_at=code.created_at,
        expires_at=code.expires_at,
        used_at=code.used_at,
        used_by=used_by,
        revoked_at=code.revoked_at,
    )


@router.get("/tenants/{tenant_id}/setup-codes", response_model=list[SetupCodeOut])
async def list_setup_codes(
    tenant_id: str,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> list[SetupCodeOut]:
    tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found.")
    now = _utc_now()
    codes = (
        (
            await db.execute(
                select(SetupCode)
                .where(SetupCode.tenant_id == tenant_id)
                .order_by(SetupCode.created_at.desc())
            )
        )
        .scalars()
        .all()
    )
    used_by_ids = {c.used_by_user_id for c in codes if c.used_by_user_id is not None}
    names: dict[int, str] = {}
    if used_by_ids:
        rows = (
            await db.execute(select(User.id, User.username).where(User.id.in_(used_by_ids)))
        ).all()
        names = {row[0]: row[1] for row in rows}
    return [_code_out(c, now, names.get(c.used_by_user_id or -1)) for c in codes]


@router.post(
    "/tenants/{tenant_id}/setup-codes",
    response_model=SetupCodeCreated,
    status_code=status.HTTP_201_CREATED,
)
async def create_setup_code(
    tenant_id: str,
    body: SetupCodeCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> SetupCodeCreated:
    tenant = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found.")
    if not tenant.is_active:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot issue codes for a disabled company.",
        )
    max_ttl = settings.setup_code_ttl_days
    ttl = body.ttl_days or max_ttl
    if ttl > max_ttl:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Setup codes may last at most {max_ttl} days.",
        )

    # Revoke all previous unused codes for this tenant (single active code policy)
    now = _utc_now()
    await db.execute(
        update(SetupCode)
        .where(
            SetupCode.tenant_id == tenant_id,
            SetupCode.used_at.is_(None),
            SetupCode.revoked_at.is_(None),
        )
        .values(revoked_at=now)
    )

    plaintext = generate_setup_code()
    code = SetupCode(
        tenant_id=tenant.id,
        code_hash=hash_setup_code(plaintext),
        expires_at=now + timedelta(days=ttl),
        note=(body.note or "").strip() or None,
    )
    db.add(code)
    await db.flush()
    await _audit(
        db,
        request,
        admin,
        "setup_code.issued",
        target_type="setup_code",
        target_id=code.id,
        detail=f"tenant={tenant.id} ttl_days={ttl}",
    )
    await db.commit()
    base = _code_out(code, now)
    return SetupCodeCreated(**base.model_dump(), code=plaintext)


@router.post("/setup-codes/{code_id}/revoke", response_model=SetupCodeOut)
async def revoke_setup_code(
    code_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> SetupCodeOut:
    code = await db.scalar(select(SetupCode).where(SetupCode.id == code_id))
    if code is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Setup code not found.")
    if code.used_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="A used code cannot be revoked."
        )
    if code.revoked_at is None:
        code.revoked_at = _utc_now()
    await _audit(
        db,
        request,
        admin,
        "setup_code.revoked",
        target_type="setup_code",
        target_id=code.id,
    )
    await db.commit()
    return _code_out(code, _utc_now())


# ---------------------------------------------------------------------------
# Audit log
# ---------------------------------------------------------------------------


@router.get("/audit", response_model=list[AuditOut])
async def audit_log(
    limit: int = 100,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _admin: PlatformAdmin = Depends(get_current_platform_admin),  # noqa: B008
) -> list[AuditOut]:
    limit = max(1, min(limit, 500))
    rows = (
        (
            await db.execute(
                select(PlatformAuditLog).order_by(PlatformAuditLog.created_at.desc()).limit(limit)
            )
        )
        .scalars()
        .all()
    )
    return [
        AuditOut(
            id=r.id,
            actor_username=r.actor_username,
            action=r.action,
            target_type=r.target_type,
            target_id=r.target_id,
            detail=r.detail,
            ip=r.ip,
            created_at=r.created_at,
        )
        for r in rows
    ]


# Imported for the bootstrap CLI and tests.
def hash_admin_password(plain: str) -> str:
    return hash_password(plain)


__all__ = ["PlatformAdmin", "get_current_platform_admin", "router"]
