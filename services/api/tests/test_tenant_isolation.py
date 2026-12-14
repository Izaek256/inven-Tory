"""Tenant isolation: a token can only touch its own tenant's rows (T1-T3)."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token, hash_password
from app.models.device import Device
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.tenant import Tenant
from app.models.user import User


async def _tenant_world(db: AsyncSession, label: str) -> dict:
    tenant = Tenant(id=str(uuid.uuid4()), name=label)
    db.add(tenant)
    await db.flush()

    store = Store(
        id=str(uuid.uuid4()),
        tenant_id=tenant.id,
        code=f"{label.upper()[:3]}-{uuid.uuid4().hex[:4].upper()}",
        name=f"{label} store",
        is_active=True,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    product = Product(
        id=str(uuid.uuid4()),
        tenant_id=tenant.id,
        sku=f"{label.upper()[:3]}-{uuid.uuid4().hex[:6].upper()}",
        name=f"{label} product",
        category="General",
        unit="pcs",
        is_active=True,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add_all([store, product])
    await db.flush()

    user = User(
        tenant_id=tenant.id,
        email=f"{label}@example.com",
        username=f"{label}-user",
        hashed_password=hash_password("secret123"),
        role="STORE_MANAGER",
        is_active=True,
        assigned_store_id=store.id,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add(user)
    await db.flush()

    device = Device(
        id=f"DEV-{label.upper()}",
        tenant_id=tenant.id,
        store_id=store.id,
        device_name=f"{label} device",
        is_active=True,
        registered_at=datetime.now(UTC),
        registered_by_user_id=user.id,
    )
    db.add(device)
    await db.commit()

    token = create_access_token(str(user.id), user.role, device.id, tenant_id=tenant.id)
    return {
        "tenant": tenant,
        "store": store,
        "product": product,
        "user": user,
        "device": device,
        "token": token,
    }


def _event(world: dict) -> dict:
    return {
        "transaction_id": str(uuid.uuid4()),
        "store_id": world["store"].id,
        "product_id": world["product"].id,
        "movement_type": "RECEIPT",
        "quantity_delta": 5,
        "occurred_at": datetime.now(UTC).isoformat(),
        "user_id": 1,
        "device_id": world["device"].id,
    }


@pytest.mark.asyncio
async def test_T1_push_rejects_another_tenants_store(
    client: TestClient, db_session: AsyncSession
) -> None:
    mine = await _tenant_world(db_session, "alpha")
    other = await _tenant_world(db_session, "bravo")

    resp = client.post(
        "/api/v1/sync/push",
        headers={"Authorization": f"Bearer {mine['token']}"},
        json={"events": [_event(other)]},
    )
    assert resp.status_code == 403, resp.text
    assert resp.json()["detail"] == "Store does not belong to this tenant."

    rows = (await db_session.execute(select(InventoryTransaction))).scalars().all()
    assert rows == []


@pytest.mark.asyncio
async def test_T2_push_rejects_another_tenants_device(
    client: TestClient, db_session: AsyncSession
) -> None:
    mine = await _tenant_world(db_session, "charlie")
    other = await _tenant_world(db_session, "delta")

    own_event = _event(mine)
    # Own store, but another tenant's device id.
    own_event["device_id"] = other["device"].id

    resp = client.post(
        "/api/v1/sync/push",
        headers={"Authorization": f"Bearer {mine['token']}"},
        json={"events": [own_event]},
    )
    assert resp.status_code == 403, resp.text
    assert resp.json()["detail"] == "Device does not belong to this tenant."


@pytest.mark.asyncio
async def test_T3_pull_and_restore_only_see_own_tenant(
    client: TestClient, db_session: AsyncSession
) -> None:
    mine = await _tenant_world(db_session, "echo")
    other = await _tenant_world(db_session, "foxtrot")
    headers = {"Authorization": f"Bearer {mine['token']}"}

    pull = client.post("/api/v1/sync/pull", headers=headers, json={})
    assert pull.status_code == 200, pull.text
    body = pull.json()
    assert {p["id"] for p in body["products"]} == {mine["product"].id}
    assert {s["id"] for s in body["stores"]} == {mine["store"].id}

    preview = client.get("/api/v1/restore/preview", headers=headers)
    assert preview.status_code == 200, preview.text
    assert preview.json()["stores_count"] == 1
    assert preview.json()["products_count"] == 1

    critical = client.get("/api/v1/restore/critical", headers=headers)
    assert critical.status_code == 200, critical.text
    assert {p["id"] for p in critical.json()["products"]} == {mine["product"].id}
    assert {s["id"] for s in critical.json()["stores"]} == {mine["store"].id}
    assert other["product"].id not in {p["id"] for p in critical.json()["products"]}


@pytest.mark.asyncio
async def test_T3_balance_rows_are_written_to_the_pushing_tenant(
    client: TestClient, db_session: AsyncSession
) -> None:
    mine = await _tenant_world(db_session, "golf")
    resp = client.post(
        "/api/v1/sync/push",
        headers={"Authorization": f"Bearer {mine['token']}"},
        json={"events": [_event(mine)]},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["accepted_count"] == 1

    balances = (await db_session.execute(select(StockBalance))).scalars().all()
    assert balances
    assert all(b.tenant_id == mine["tenant"].id for b in balances)

    tx = (await db_session.execute(select(InventoryTransaction))).scalars().one()
    assert tx.tenant_id == mine["tenant"].id
    assert tx.operator_ref == "1"
    assert tx.user_id == mine["user"].id


@pytest.mark.asyncio
async def test_T3_read_endpoints_only_see_own_tenant(
    client: TestClient, db_session: AsyncSession
) -> None:
    """Cross-tenant isolation for read endpoints: stores, products, transactions, users, devices."""
    mine = await _tenant_world(db_session, "hotel")
    other = await _tenant_world(db_session, "india")
    headers = {"Authorization": f"Bearer {mine['token']}"}

    # Products list/search
    products = client.get("/api/v1/products", headers=headers)
    assert products.status_code == 200
    assert {p["id"] for p in products.json()} == {mine["product"].id}

    search = client.get("/api/v1/products/search?q=hotel", headers=headers)
    assert search.status_code == 200
    assert {p["id"] for p in search.json()["results"]} == {mine["product"].id}

    # Stores list
    stores = client.get("/api/v1/stores", headers=headers)
    assert stores.status_code == 200
    assert {s["id"] for s in stores.json()} == {mine["store"].id}

    # Transactions list
    tx = client.get("/api/v1/transactions", headers=headers)
    assert tx.status_code == 200
    # No transactions pushed yet, so empty
    assert tx.json()["total"] == 0

    # Users list (requires USER_ADMIN permission, so use GLOBAL_ADMIN for this test)
    admin_user = User(
        tenant_id=mine["tenant"].id,
        email="admin@hotel.example.com",
        username="hotel-admin",
        hashed_password=hash_password("secret123"),
        role="GLOBAL_ADMIN",
        is_active=True,
        assigned_store_id=mine["store"].id,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db_session.add(admin_user)
    await db_session.commit()
    admin_token = create_access_token(str(admin_user.id), admin_user.role, mine["device"].id, mine["tenant"].id)
    admin_headers = {"Authorization": f"Bearer {admin_token}"}

    users = client.get("/api/v1/users", headers=admin_headers)
    assert users.status_code == 200
    # Should see both users from hotel tenant
    assert {u["username"] for u in users.json()} == {"hotel-user", "hotel-admin"}

    # Devices list (requires DEVICE_REGISTER permission)
    devices = client.get("/api/v1/devices", headers=admin_headers)
    assert devices.status_code == 200
    assert {d["id"] for d in devices.json()} == {mine["device"].id}

    # Dashboard metrics
    metrics = client.get("/api/v1/dashboard/metrics", headers=headers)
    assert metrics.status_code == 200
    assert metrics.json()["total_products"] == 1
