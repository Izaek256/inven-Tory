"""Claim regression tests that only mean anything on a real PostgreSQL server.

Set ``TEST_DATABASE_URL`` to a throwaway database to run them, e.g.

    TEST_DATABASE_URL=postgresql+asyncpg://postgres:pw@localhost:5432/inventory_test \
      pytest services/api/tests/test_postgres_integration.py

The module drops and recreates the schema in that database, so never point it
at anything you care about.
"""

from __future__ import annotations

import os
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.setup_codes import hash_setup_code
from app.db import Base
from app.models.device import Device
from app.models.setup_code import SetupCode
from app.models.store import Store
from app.models.tenant import Tenant
from app.models.user import User
from app.services.tenant_claim import claim_tenant, web_device_id_for

TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL")

pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(
        not TEST_DATABASE_URL, reason="TEST_DATABASE_URL is not set (Postgres-only tests)"
    ),
]


async def _fresh_db():
    engine = create_async_engine(TEST_DATABASE_URL, future=True)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)
    return engine, async_sessionmaker(engine, expire_on_commit=False)


async def _seed_code(db, *, code: str = "INV-PGPG-PGPG-PGPG", used: bool = False) -> Tenant:
    tenant = Tenant(id=str(uuid.uuid4()), name="PG Tenant")
    db.add(tenant)
    await db.flush()
    db.add(
        SetupCode(
            tenant_id=tenant.id,
            code_hash=hash_setup_code(code),
            expires_at=datetime.now(UTC) + timedelta(days=7),
            used_at=datetime.now(UTC) if used else None,
        )
    )
    await db.commit()
    return tenant


def _claim(code: str, username: str, store_code: str, store_id: str) -> dict[str, str]:
    return {
        "setup_code": code,
        "username": username,
        "email": f"{username}@example.com",
        "full_name": "Owner",
        "password": "correct-horse-battery",
        "store_code": store_code,
        "store_name": f"{store_code} store",
        "store_id": store_id,
    }


@pytest.mark.asyncio
async def test_A_claim_creates_store_before_user_on_postgres() -> None:
    """Regression: the user's assigned_store_id FK failed on real PostgreSQL."""
    engine, factory = await _fresh_db()
    try:
        async with factory() as db:
            tenant = await _seed_code(db)
            result = await claim_tenant(
                db, **_claim("INV-PGPG-PGPG-PGPG", "owner", "MAIN", "STORE-PG-1")
            )
            await db.commit()

            user = await db.scalar(select(User).where(User.id == result.user_id))
            store = await db.scalar(select(Store).where(Store.id == "STORE-PG-1"))
            device = await db.scalar(
                select(Device).where(Device.id == web_device_id_for(tenant.id))
            )
            assert user is not None and user.assigned_store_id == store.id
            assert user.tenant_id == store.tenant_id == device.tenant_id == tenant.id
            assert device.store_id == store.id

            code = await db.scalar(select(SetupCode))
            assert code.used_at is not None and code.used_by_user_id == user.id
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_A_second_tenant_claim_does_not_touch_the_first_on_postgres() -> None:
    engine, factory = await _fresh_db()
    try:
        async with factory() as db:
            first = await _seed_code(db, code="INV-AAAA-AAAA-AAAA")
            second = Tenant(id=str(uuid.uuid4()), name="Second")
            db.add(second)
            await db.flush()
            db.add(
                SetupCode(
                    tenant_id=second.id,
                    code_hash=hash_setup_code("INV-BBBB-BBBB-BBBB"),
                    expires_at=datetime.now(UTC) + timedelta(days=7),
                )
            )
            await db.commit()

            one = await claim_tenant(
                db, **_claim("INV-AAAA-AAAA-AAAA", "alpha", "ALPHA", "STORE-A")
            )
            await db.commit()
            two = await claim_tenant(
                db, **_claim("INV-BBBB-BBBB-BBBB", "bravo", "BRAVO", "STORE-B")
            )
            await db.commit()

            first_user = await db.scalar(select(User).where(User.id == one.user_id))
            first_store = await db.scalar(select(Store).where(Store.id == one.store_id))
            assert first_user.tenant_id == first.id
            assert first_store.tenant_id == first.id
            assert first_user.assigned_store_id == one.store_id

            first_device = await db.scalar(
                select(Device).where(Device.id == web_device_id_for(first.id))
            )
            second_device = await db.scalar(
                select(Device).where(Device.id == web_device_id_for(second.id))
            )
            assert first_device.store_id == one.store_id
            assert second_device.store_id == two.store_id
            assert first_device.id != second_device.id
    finally:
        await engine.dispose()
