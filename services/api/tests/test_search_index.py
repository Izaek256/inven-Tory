"""
Tests for GET /api/v1/products/search-index.

Covers:
  - Full index shape: stores, per-store AVAILABLE quantities, version.
  - ETag emission and If-None-Match → 304 with no body.
  - Delta mode via ?since=<version>: only changed products returned.
  - Soft-deleted (inactive) products reported in deleted_ids.
  - Unauthenticated requests are rejected.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token, hash_password
from app.models.device import Device
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.user import User

URL = "/api/v1/products/search-index"


def _uid() -> str:
    return str(uuid.uuid4())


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
    return user


async def _seed_store(db: AsyncSession) -> Store:
    store = Store(
        id=_uid(),
        code=f"S-{uuid.uuid4().hex[:6].upper()}",
        name="Main Store",
        is_active=True,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    db.add(store)
    await db.flush()
    return store


async def _seed_device(db: AsyncSession, store_id: str, user_id: int) -> Device:
    device = Device(
        id=_uid(),
        store_id=store_id,
        device_name="Web",
        is_active=True,
        registered_at=datetime.now(UTC),
        registered_by_user_id=int(user_id),
    )
    db.add(device)
    await db.flush()
    return device


async def _seed_product(
    db: AsyncSession,
    *,
    name: str = "Widget",
    is_active: bool = True,
    updated_at: datetime | None = None,
) -> Product:
    product = Product(
        id=_uid(),
        sku=f"SKU-{uuid.uuid4().hex[:8].upper()}",
        name=name,
        category="Electronics",
        unit="pcs",
        is_active=is_active,
        low_stock_threshold=None,
        created_at=datetime.now(UTC),
        updated_at=updated_at or datetime.now(UTC),
    )
    db.add(product)
    await db.flush()
    return product


async def _seed_balance(
    db: AsyncSession, store_id: str, product_id: str, quantity: int
) -> StockBalance:
    balance = StockBalance(
        id=_uid(),
        store_id=store_id,
        product_id=product_id,
        stock_bucket="AVAILABLE",
        quantity=quantity,
        updated_at=datetime.now(UTC),
    )
    db.add(balance)
    await db.flush()
    return balance


async def _seed(
    db: AsyncSession, *, product_count: int = 2
) -> tuple[User, Store, list[Product], Device]:
    user = await _seed_user(db)
    store = await _seed_store(db)
    device = await _seed_device(db, store.id, user.id)
    products = [await _seed_product(db, name=f"Product {i}") for i in range(product_count)]
    for i, p in enumerate(products):
        await _seed_balance(db, store.id, p.id, quantity=10 + i)
    await db.commit()
    return user, store, products, device


def _headers(user: User, device: Device) -> dict[str, str]:
    token = create_access_token(user_id=str(user.id), role=user.role, device_id=device.id)
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_full_index_returns_products_and_store_quantities(
    client: TestClient, db_session: AsyncSession
) -> None:
    user, store, products, device = await _seed(db_session)

    resp = client.get(URL, headers=_headers(user, device))

    assert resp.status_code == 200
    data = resp.json()
    assert data["is_delta"] is False
    assert data["version"]
    assert data["deleted_ids"] == []
    assert [s["id"] for s in data["stores"]] == [store.id]
    by_id = {p["id"]: p for p in data["products"]}
    assert set(by_id) == {p.id for p in products}
    assert by_id[products[0].id]["q"] == {store.id: 10}
    assert resp.headers["etag"].startswith('"')


@pytest.mark.asyncio
async def test_if_none_match_returns_304(client: TestClient, db_session: AsyncSession) -> None:
    user, _, _, device = await _seed(db_session)
    headers = _headers(user, device)

    first = client.get(URL, headers=headers)
    assert first.status_code == 200
    etag = first.headers["etag"]

    second = client.get(URL, headers={**headers, "If-None-Match": etag})
    assert second.status_code == 304
    assert second.content == b""
    assert second.headers["etag"] == etag


@pytest.mark.asyncio
async def test_delta_returns_only_changed_products(
    client: TestClient, db_session: AsyncSession
) -> None:
    user, store, products, device = await _seed(db_session)
    before = client.get(URL, headers=_headers(user, device)).json()

    # Change exactly one product after the cursor.
    later = datetime.now(UTC) + timedelta(seconds=5)
    changed = products[1]
    changed.name = "Renamed Product"
    changed.updated_at = later
    await db_session.flush()
    await db_session.commit()

    resp = client.get(
        URL,
        params={"since": before["version"]},
        headers=_headers(user, device),
    )

    assert resp.status_code == 200
    data = resp.json()
    assert data["is_delta"] is True
    assert [p["id"] for p in data["products"]] == [changed.id]
    assert data["products"][0]["name"] == "Renamed Product"
    assert data["products"][0]["q"] == {store.id: 11}


@pytest.mark.asyncio
async def test_delta_reports_deactivated_products_as_deleted(
    client: TestClient, db_session: AsyncSession
) -> None:
    user, _, products, device = await _seed(db_session)
    before = client.get(URL, headers=_headers(user, device)).json()

    removed = products[0]
    removed.is_active = False
    removed.updated_at = datetime.now(UTC) + timedelta(seconds=5)
    await db_session.flush()
    await db_session.commit()

    data = client.get(
        URL, params={"since": before["version"]}, headers=_headers(user, device)
    ).json()

    assert data["is_delta"] is True
    assert removed.id in data["deleted_ids"]
    assert removed.id not in {p["id"] for p in data["products"]}


def test_search_index_requires_auth(client: TestClient) -> None:
    assert client.get(URL).status_code == 401
