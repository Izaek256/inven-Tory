"""WP1 scenario tests: setup codes, tenant claim, genesis lockdown, restore auth."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.rate_limit import rate_limiter
from app.core.security import create_access_token, hash_password, verify_password
from app.core.setup_codes import hash_setup_code
from app.models.device import Device
from app.models.setup_code import SetupCode
from app.models.store import Store
from app.models.tenant import Tenant
from app.models.user import User


def _claim_body(code: str, username: str = "owner") -> dict:
    return {
        "setup_code": code,
        "username": username,
        "email": f"{username}@example.com",
        "full_name": "Owner",
        "password": "correct-horse-battery",
        "store_code": "MAIN",
        "store_name": "Main Store",
        "store_id": f"STORE-{uuid.uuid4().hex[:8].upper()}",
    }


async def _seed_code(
    db: AsyncSession,
    *,
    code: str = "INV-AAAA-BBBB-CCCC",
    expires_in_days: int = 7,
    used: bool = False,
) -> tuple[Tenant, SetupCode]:
    tenant = Tenant(id=str(uuid.uuid4()), name="Acme")
    db.add(tenant)
    await db.flush()
    setup = SetupCode(
        tenant_id=tenant.id,
        code_hash=hash_setup_code(code),
        expires_at=datetime.now(UTC) + timedelta(days=expires_in_days),
        used_at=datetime.now(UTC) if used else None,
    )
    db.add(setup)
    await db.commit()
    return tenant, setup


async def _seed_user_device(db: AsyncSession) -> tuple[User, Device]:
    store = Store(
        id=str(uuid.uuid4()),
        code=f"S{uuid.uuid4().hex[:5]}",
        name="Store",
        is_active=True,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add(store)
    await db.flush()
    user = User(
        email=f"u{uuid.uuid4().hex[:6]}@example.com",
        username=f"u{uuid.uuid4().hex[:6]}",
        hashed_password=hash_password("pw"),
        role="STORE_MANAGER",
        is_active=True,
        assigned_store_id=store.id,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add(user)
    await db.flush()
    device = Device(
        id=str(uuid.uuid4()),
        store_id=store.id,
        device_name="POS",
        is_active=True,
        registered_at=datetime.now(UTC),
        registered_by_user_id=user.id,
    )
    db.add(device)
    await db.commit()
    return user, device


@pytest.mark.asyncio
async def test_L3_valid_setup_code_creates_tenant_account_and_burns_code(
    client, db_session: AsyncSession
) -> None:
    tenant, setup = await _seed_code(db_session)
    resp = client.post("/api/v1/tenants/claim", json=_claim_body("INV-AAAA-BBBB-CCCC"))
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["tenant_id"] == tenant.id
    assert body["server_id"] == tenant.id
    assert body["store_code"] == "MAIN"

    user = await db_session.scalar(select(User).where(User.username == "owner"))
    assert user is not None
    assert user.tenant_id == tenant.id

    refreshed = await db_session.scalar(select(SetupCode).where(SetupCode.id == setup.id))
    assert refreshed.used_at is not None

    # Replay is rejected and creates nothing.
    replay = client.post("/api/v1/tenants/claim", json=_claim_body("INV-AAAA-BBBB-CCCC"))
    assert replay.status_code == 409

    # L2: unknown account without a setup code is rejected and creates nothing.
    missing = client.post("/api/v1/tenants/claim", json=_claim_body("INV-NOPE-NOPE-NOPE"))
    assert missing.status_code == 400
    assert await db_session.scalar(select(User).where(User.username == "owner")) is not None


@pytest.mark.asyncio
async def test_L4_expired_and_used_codes_are_rejected(client, db_session: AsyncSession) -> None:
    await _seed_code(db_session, code="INV-EXPD-EXPD-EXPD", expires_in_days=-1)
    resp = client.post("/api/v1/tenants/claim", json=_claim_body("INV-EXPD-EXPD-EXPD"))
    assert resp.status_code == 400

    await _seed_code(db_session, code="INV-USED-USED-USED", used=True)
    used = client.post("/api/v1/tenants/claim", json=_claim_body("INV-USED-USED-USED"))
    assert used.status_code == 409


@pytest.mark.asyncio
async def test_L4_claim_lockout_after_repeated_bad_codes(
    client, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(settings, "rate_limit_enabled", True)
    monkeypatch.setattr(settings, "login_lockout_threshold", 2)
    monkeypatch.setattr(settings, "login_lockout_minutes", 5)
    monkeypatch.setattr(settings, "claim_rate_limit_per_hour", 100)
    rate_limiter.reset()

    for _ in range(2):
        assert (
            client.post("/api/v1/tenants/claim", json=_claim_body("INV-BAD1-BAD1-BAD1")).status_code
            == 400
        )
    blocked = client.post("/api/v1/tenants/claim", json=_claim_body("INV-BAD2-BAD2-BAD2"))
    assert blocked.status_code == 429
    rate_limiter.reset()


@pytest.mark.asyncio
async def test_E1_genesis_requires_code_and_never_overwrites(
    client, db_session: AsyncSession
) -> None:
    _tenant, _ = await _seed_code(db_session, code="INV-GENS-GENS-GENS")
    body = _claim_body("INV-GENS-GENS-GENS", username="admin")
    body.pop("setup_code")
    assert client.post("/api/v1/genesis", json=body).status_code == 422

    body = _claim_body("INV-GENS-GENS-GENS", username="admin")
    first = client.post("/api/v1/genesis", json=body)
    assert first.status_code == 200, first.text
    user = await db_session.scalar(select(User).where(User.username == "admin"))
    original_hash = user.hashed_password

    # A second genesis with the same (now burned) code cannot change the password.
    body["password"] = "attacker-password"
    again = client.post("/api/v1/genesis", json=body)
    assert again.status_code in (400, 409)
    await db_session.refresh(user)
    assert user.hashed_password == original_hash
    assert verify_password("correct-horse-battery", user.hashed_password)
    assert not verify_password("attacker-password", user.hashed_password)


@pytest.mark.asyncio
async def test_E2_restore_endpoints_require_auth(client) -> None:
    assert client.post("/api/v1/restore/preview").status_code == 401
    assert client.post("/api/v1/restore/start").status_code == 401


@pytest.mark.asyncio
async def test_E2_restore_works_with_token_and_no_body(client, db_session: AsyncSession) -> None:
    user, device = await _seed_user_device(db_session)
    token = create_access_token(str(user.id), user.role, device.id)
    headers = {"Authorization": f"Bearer {token}"}
    preview = client.post("/api/v1/restore/preview", headers=headers)
    assert preview.status_code == 200, preview.text
    start = client.post("/api/v1/restore/start", headers=headers)
    assert start.status_code == 200, start.text
    assert start.json()["access_token"]


def test_G4_setup_codes_are_random_and_stored_hashed() -> None:
    from app.core.setup_codes import generate_setup_code, hash_setup_code

    code = generate_setup_code()
    assert code.startswith("INV-") and len(code) == 18
    assert generate_setup_code() != code
    digest = hash_setup_code(code)
    assert len(digest) == 64 and code not in digest
    assert hash_setup_code(code.lower()) == digest


@pytest.mark.asyncio
async def test_A_claim_stamps_tenant_on_store_user_and_device(
    client, db_session: AsyncSession
) -> None:
    from app.models.device import Device as DeviceModel
    from app.services.tenant_claim import web_device_id_for

    tenant, _ = await _seed_code(db_session, code="INV-STMP-STMP-STMP")
    resp = client.post("/api/v1/tenants/claim", json=_claim_body("INV-STMP-STMP-STMP"))
    assert resp.status_code == 201, resp.text

    store = await db_session.scalar(select(Store).where(Store.code == "MAIN"))
    user = await db_session.scalar(select(User).where(User.username == "owner"))
    device = await db_session.scalar(
        select(DeviceModel).where(DeviceModel.id == web_device_id_for(tenant.id))
    )
    assert store is not None and store.tenant_id == tenant.id
    assert user is not None and user.tenant_id == tenant.id
    assert device is not None and device.tenant_id == tenant.id
    assert device.store_id == store.id == user.assigned_store_id


@pytest.mark.asyncio
async def test_A_two_tenants_get_separate_dashboard_devices(
    client, db_session: AsyncSession
) -> None:
    from app.models.device import Device as DeviceModel
    from app.services.tenant_claim import web_device_id_for

    first, _ = await _seed_code(db_session, code="INV-ONE1-ONE1-ONE1")
    body = _claim_body("INV-ONE1-ONE1-ONE1", username="one")
    assert client.post("/api/v1/tenants/claim", json=body).status_code == 201

    second, _ = await _seed_code(db_session, code="INV-TWO2-TWO2-TWO2")
    body = _claim_body("INV-TWO2-TWO2-TWO2", username="two")
    body["store_code"] = "SECOND"
    assert client.post("/api/v1/tenants/claim", json=body).status_code == 201

    devices = {d.id: d for d in (await db_session.execute(select(DeviceModel))).scalars().all()}
    one = devices[web_device_id_for(first.id)]
    two = devices[web_device_id_for(second.id)]
    assert one.tenant_id == first.id and two.tenant_id == second.id
    assert one.store_id != two.store_id
    assert one.store_id == body["store_id"] or one.store_id.startswith("STORE-")
    # The first tenant's device was not re-pointed by the second claim.
    assert one.store_id != two.store_id


@pytest.mark.asyncio
async def test_A_failed_claim_rolls_back_and_leaves_code_unused(
    client, db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    import app.services.tenant_claim as claim_module

    _tenant, setup = await _seed_code(db_session, code="INV-ROLL-ROLL-ROLL")
    setup_id = setup.id

    def boom(*_args, **_kwargs):
        raise RuntimeError("simulated failure after the code was burned")

    monkeypatch.setattr(claim_module, "hash_password", boom)

    failed = client.post("/api/v1/tenants/claim", json=_claim_body("INV-ROLL-ROLL-ROLL"))
    assert failed.status_code == 500
    assert "still unused" in failed.json()["detail"]

    refreshed = await db_session.scalar(select(SetupCode).where(SetupCode.id == setup_id))
    assert refreshed.used_at is None
    assert refreshed.used_by_user_id is None
    assert await db_session.scalar(select(User).where(User.username == "owner")) is None
    assert await db_session.scalar(select(Store).where(Store.code == "MAIN")) is None

    # The same code still works once the failure is gone.
    monkeypatch.undo()
    retry = client.post("/api/v1/tenants/claim", json=_claim_body("INV-ROLL-ROLL-ROLL"))
    assert retry.status_code == 201, retry.text
