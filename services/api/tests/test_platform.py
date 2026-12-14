"""Platform admin API — separate identity, tenant management and setup codes."""

from __future__ import annotations

import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token, create_platform_token, hash_password
from app.models.device import Device
from app.models.platform_admin import PlatformAdmin, PlatformAuditLog
from app.models.store import Store
from app.models.tenant import Tenant
from app.models.user import User

PLATFORM = "/api/v1/platform"


async def _admin(db: AsyncSession, username: str = "root", password: str = "platformpass1"):
    admin = PlatformAdmin(
        username=username,
        email=f"{username}@example.com",
        full_name="Platform Root",
        hashed_password=hash_password(password),
    )
    db.add(admin)
    await db.commit()
    return admin


def _login(client: TestClient, username: str = "root", password: str = "platformpass1"):
    return client.post(f"{PLATFORM}/auth/login", json={"username": username, "password": password})


def _headers(client: TestClient) -> dict[str, str]:
    resp = _login(client)
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


@pytest.mark.asyncio
async def test_B_platform_routes_require_platform_token(
    client: TestClient, db_session: AsyncSession
) -> None:
    assert client.get(f"{PLATFORM}/tenants").status_code == 401

    # A company GLOBAL_ADMIN token must never reach platform routes.
    tenant = Tenant(name="Company A", slug="company-a")
    db_session.add(tenant)
    await db_session.flush()
    store = Store(
        id=str(uuid.uuid4()), code="A1", name="A store", tenant_id=tenant.id, is_active=True
    )
    db_session.add(store)
    await db_session.flush()
    user = User(
        email="a@example.com",
        username="company-admin",
        hashed_password=hash_password("companypass1"),
        role="GLOBAL_ADMIN",
        tenant_id=tenant.id,
        assigned_store_id=store.id,
    )
    db_session.add(user)
    await db_session.flush()
    tenant_token = create_access_token(str(user.id), "GLOBAL_ADMIN", str(uuid.uuid4()), tenant.id)
    headers = {"Authorization": f"Bearer {tenant_token}"}
    assert client.get(f"{PLATFORM}/tenants", headers=headers).status_code == 401


@pytest.mark.asyncio
async def test_B_platform_token_cannot_access_tenant_routes(
    client: TestClient, db_session: AsyncSession
) -> None:
    """A platform admin token must never be able to access tenant data."""
    admin = await _admin(db_session)
    platform_token = create_platform_token(str(admin.id), admin.token_version)
    headers = {"Authorization": f"Bearer {platform_token}"}

    # Platform token cannot access tenant routes
    assert client.get("/api/v1/products", headers=headers).status_code == 401
    assert client.get("/api/v1/stores", headers=headers).status_code == 401
    assert client.get("/api/v1/auth/me", headers=headers).status_code == 401


@pytest.mark.asyncio
async def test_B_platform_login_is_rate_limited(
    client: TestClient, db_session: AsyncSession
) -> None:
    await _admin(db_session)
    for _ in range(6):
        resp = _login(client, password="wrong-password")
    assert resp.status_code == 429
    assert resp.headers.get("Retry-After")


@pytest.mark.asyncio
async def test_B_create_tenant_issue_code_and_audit(
    client: TestClient, db_session: AsyncSession
) -> None:
    await _admin(db_session)
    headers = _headers(client)

    created = client.post(
        f"{PLATFORM}/tenants", json={"name": "Acme Retail", "slug": "acme-retail"}, headers=headers
    )
    assert created.status_code == 201, created.text
    tenant_id = created.json()["id"]
    assert created.json()["slug"] == "acme-retail"
    assert created.json()["stores"] == 0

    duplicate = client.post(
        f"{PLATFORM}/tenants", json={"name": "Other", "slug": "acme-retail"}, headers=headers
    )
    assert duplicate.status_code == 409

    listed = client.get(f"{PLATFORM}/tenants?search=acme", headers=headers)
    assert listed.status_code == 200 and [t["id"] for t in listed.json()] == [tenant_id]

    issued = client.post(
        f"{PLATFORM}/tenants/{tenant_id}/setup-codes",
        json={"note": "Owner onboarding", "ttl_days": 3},
        headers=headers,
    )
    assert issued.status_code == 201, issued.text
    code = issued.json()["code"]
    assert code.startswith("INV-") and issued.json()["status"] == "unused"
    code_id = issued.json()["id"]

    # The plaintext is never returned again.
    codes = client.get(f"{PLATFORM}/tenants/{tenant_id}/setup-codes", headers=headers)
    assert codes.status_code == 200
    assert codes.json()[0]["id"] == code_id
    assert "code" not in codes.json()[0]

    # One unused code can be revoked; a used/revoked one cannot.
    revoked = client.post(f"{PLATFORM}/setup-codes/{code_id}/revoke", headers=headers)
    assert revoked.status_code == 200 and revoked.json()["status"] == "revoked"
    again = client.post(f"{PLATFORM}/setup-codes/{code_id}/revoke", headers=headers)
    assert again.status_code == 200 and again.json()["status"] == "revoked"

    # The revoked code can no longer create an account.
    claim = client.post(
        "/api/v1/tenants/claim",
        json={
            "setup_code": code,
            "username": "acme-owner",
            "email": "owner@acme.example",
            "full_name": "Acme Owner",
            "password": "longenoughpass1",
            "store_code": "ACME1",
            "store_name": "Acme Main",
            "store_id": "STORE-ACME-1",
        },
    )
    assert claim.status_code == 400

    audit = client.get(f"{PLATFORM}/audit", headers=headers)
    assert audit.status_code == 200
    actions = [row["action"] for row in audit.json()]
    assert "tenant.created" in actions and "setup_code.issued" in actions
    assert "setup_code.revoked" in actions

    stored = (
        (
            await db_session.execute(
                select(PlatformAuditLog).where(PlatformAuditLog.action == "platform.login")
            )
        )
        .scalars()
        .all()
    )
    assert stored


@pytest.mark.asyncio
async def test_B_issued_code_claims_tenant_end_to_end(
    client: TestClient, db_session: AsyncSession
) -> None:
    await _admin(db_session)
    headers = _headers(client)
    tenant = client.post(f"{PLATFORM}/tenants", json={"name": "Beta Ltd"}, headers=headers).json()

    issued = client.post(f"{PLATFORM}/tenants/{tenant['id']}/setup-codes", json={}, headers=headers)
    code = issued.json()["code"]

    claim = client.post(
        "/api/v1/tenants/claim",
        json={
            "setup_code": code,
            "username": "beta-owner",
            "email": "owner@beta.example",
            "full_name": "Beta Owner",
            "password": "longenoughpass1",
            "store_code": "BETA1",
            "store_name": "Beta Main",
            "store_id": "STORE-BETA-1",
        },
    )
    assert claim.status_code == 201, claim.text

    detail = client.get(f"{PLATFORM}/tenants/{tenant['id']}", headers=headers).json()
    assert detail["stores"] == 1 and detail["users"] == 1

    # Replay is rejected and the code shows as used.
    replay = client.post(
        "/api/v1/tenants/claim",
        json={
            "setup_code": code,
            "username": "beta-owner-2",
            "email": "owner2@beta.example",
            "full_name": "Beta Owner 2",
            "password": "longenoughpass1",
            "store_code": "BETA2",
            "store_name": "Beta Two",
            "store_id": "STORE-BETA-2",
        },
    )
    assert replay.status_code == 409
    codes = client.get(f"{PLATFORM}/tenants/{tenant['id']}/setup-codes", headers=headers).json()
    assert codes[0]["status"] == "used"
    assert codes[0]["used_by"] == "beta-owner"

    members = client.get(f"{PLATFORM}/tenants/{tenant['id']}/members", headers=headers)
    assert members.status_code == 200
    assert members.json()["users"][0]["username"] == "beta-owner"
    assert "hashed_password" not in members.json()["users"][0]


@pytest.mark.asyncio
async def test_B_disabled_tenant_cannot_login_or_sync(
    client: TestClient, db_session: AsyncSession
) -> None:
    await _admin(db_session)
    headers = _headers(client)
    tenant = client.post(f"{PLATFORM}/tenants", json={"name": "Gamma Co"}, headers=headers).json()
    issued = client.post(f"{PLATFORM}/tenants/{tenant['id']}/setup-codes", json={}, headers=headers)
    claim = client.post(
        "/api/v1/tenants/claim",
        json={
            "setup_code": issued.json()["code"],
            "username": "gamma-owner",
            "email": "owner@gamma.example",
            "full_name": "Gamma Owner",
            "password": "longenoughpass1",
            "store_code": "GAMMA1",
            "store_name": "Gamma Main",
        },
    )
    assert claim.status_code == 201, claim.text

    login = client.post(
        "/api/v1/auth/login", json={"username": "gamma-owner", "password": "longenoughpass1"}
    )
    assert login.status_code == 200, login.text
    access = login.json()["access_token"]
    user_headers = {"Authorization": f"Bearer {access}"}

    disabled = client.patch(
        f"{PLATFORM}/tenants/{tenant['id']}", json={"is_active": False}, headers=headers
    )
    assert disabled.status_code == 200 and disabled.json()["is_active"] is False

    blocked = client.post(
        "/api/v1/auth/login", json={"username": "gamma-owner", "password": "longenoughpass1"}
    )
    assert blocked.status_code == 403
    assert client.get("/api/v1/auth/me", headers=user_headers).status_code == 403

    tenant_row = await db_session.scalar(select(Tenant).where(Tenant.id == tenant["id"]))
    user = await db_session.scalar(select(User).where(User.username == "gamma-owner"))
    assert tenant_row is not None and tenant_row.is_active is False
    assert user is not None and user.tenant_id == tenant["id"]
    device = await db_session.scalar(select(Device).where(Device.tenant_id == tenant["id"]))
    assert device is not None
