"""
Store inventory endpoint — Issue 16.

GET /api/v1/stores/{store_id}/inventory
    Full product inventory snapshot for a single store.
    Returns every product that has at least one stock_balance row for this
    store, along with per-bucket quantities, the time of the most recent
    sync event, and the computed freshness classification per Section 14.4.

Freshness thresholds (Section 14.4):
    FRESH       — last sync within 30 minutes
    RECENT      — last sync within 6 hours
    STALE       — last sync within 24 hours
    VERY_STALE  — last sync older than 24 hours (or never synced)

AT-007 groundwork: a disconnected store is classified STALE / VERY_STALE
based on the most recent server_accepted_at timestamp in inventory_transactions
for devices belonging to that store.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db, require_permission
from app.core.permissions import Permission
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.tenant import LEGACY_TENANT_ID
from app.models.user import User

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/stores", tags=["stores"])


async def _pub_store(store_id: str) -> None:
    """Fire-and-forget SSE notification after a store write."""
    try:
        from app.services.event_bus import publish_change

        await publish_change("stores.changed", store_ids=[store_id])
    except Exception:  # noqa: BLE001, S110
        pass


# ---------------------------------------------------------------------------
# Freshness thresholds (Section 14.4)
# ---------------------------------------------------------------------------
_FRESH_THRESHOLD = timedelta(minutes=30)
_RECENT_THRESHOLD = timedelta(hours=6)
_STALE_THRESHOLD = timedelta(hours=24)


def compute_freshness(last_sync_at: datetime | None) -> str:
    """
    Classify a store's sync freshness per SRS Section 14.4.

    Returns one of: 'FRESH', 'RECENT', 'STALE', 'VERY_STALE'.
    A store that has never synced (last_sync_at is None) is VERY_STALE.

    SQLite (used in tests) returns naive datetimes from aggregate functions
    even when the column is declared timezone-aware.  We normalise by
    attaching UTC when the tzinfo is absent before computing the age.
    """
    if last_sync_at is None:
        return "VERY_STALE"
    # Normalise naive datetimes from SQLite aggregate results
    if last_sync_at.tzinfo is None:
        last_sync_at = last_sync_at.replace(tzinfo=UTC)
    age = datetime.now(UTC) - last_sync_at
    if age <= _FRESH_THRESHOLD:
        return "FRESH"
    if age <= _RECENT_THRESHOLD:
        return "RECENT"
    if age <= _STALE_THRESHOLD:
        return "STALE"
    return "VERY_STALE"


# ---------------------------------------------------------------------------
# Response schemas
# ---------------------------------------------------------------------------


class StoreListItem(BaseModel):
    id: str
    code: str
    name: str
    address: str | None
    is_active: bool
    is_placeholder: bool
    # Most recent accepted sync for this store (additive, backward compatible).
    last_sync_at: datetime | None = None


class CreateStoreRequest(BaseModel):
    id: str | None = None
    code: str
    name: str
    address: str | None = None


class UpdateStoreRequest(BaseModel):
    name: str
    address: str | None = None


class PatchStoreRequest(BaseModel):
    name: str | None = None
    address: str | None = None


class ToggleStoreActiveRequest(BaseModel):
    is_active: bool


class StoreProductRow(BaseModel):
    product_id: str
    product_sku: str
    product_name: str
    category: str
    unit: str
    stock_bucket: str
    quantity: int
    balance_updated_at: datetime


class StoreInventoryResponse(BaseModel):
    store_id: str
    store_code: str
    store_name: str
    is_active: bool
    last_sync_at: datetime | None
    freshness: str  # FRESH | RECENT | STALE | VERY_STALE
    products: list[StoreProductRow]
    total_products: int
    total_quantity: int


# ---------------------------------------------------------------------------
# GET /api/v1/stores
# ---------------------------------------------------------------------------


@router.get(
    "",
    response_model=list[StoreListItem],
    status_code=status.HTTP_200_OK,
    summary="List all stores (Issue 16)",
)
async def list_stores(
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
    include_placeholders: bool = False,
) -> list[StoreListItem]:
    """
    Return a list of all stores with basic information.
    Requires authentication.
    By default, excludes auto-provisioned "Auto Store" placeholders.
    """
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
    stmt = select(Store).order_by(Store.code)
    stmt = stmt.where((Store.tenant_id == effective_tenant_id) | (Store.tenant_id.is_(None)))
    if not include_placeholders:
        stmt = stmt.where(~Store.name.startswith("Auto Store ("))
    result = await db.execute(stmt)
    stores = result.scalars().all()

    # One aggregate query for per-store last sync (no N+1).
    sync_map: dict[str, datetime | None] = {}
    if stores:
        sync_stmt = (
            select(
                InventoryTransaction.store_id,
                func.max(InventoryTransaction.server_accepted_at),
            )
            .where(InventoryTransaction.store_id.in_([s.id for s in stores]))
            .group_by(InventoryTransaction.store_id)
        )
        for store_id, last_sync in (await db.execute(sync_stmt)).all():
            sync_map[store_id] = last_sync

    return [
        StoreListItem(
            id=store.id,
            code=store.code,
            name=store.name,
            address=store.address,
            is_active=bool(store.is_active),
            is_placeholder=store.name.startswith("Auto Store ("),
            last_sync_at=sync_map.get(store.id),
        )
        for store in stores
    ]


@router.post(
    "",
    response_model=StoreListItem,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new store",
)
async def create_store(
    request: CreateStoreRequest,
    response: Response,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    current_user: User = Depends(require_permission(Permission.STORE_ADMIN)),  # noqa: B008
) -> StoreListItem:
    """
    Create a new store with the given code, name, and optional address.
    Validates that the code is unique (409 on duplicate).
    Accepts an optional client-provided ID (e.g., "STORE-{CODE}") for
    deterministic ID alignment with the desktop app.

    Placeholder healing: sync ingestion auto-provisions "Auto Store (...)"
    placeholder rows for transaction store_ids the server does not know yet
    (e.g., a desktop store created offline whose registration POST lands
    after its first transactions). If a placeholder already owns the
    requested ID, it is adopted in place — same primary key, so every
    balance/transaction/device row attached by the early syncs stays valid —
    instead of failing with a 409 on the derived code.

    When a new store is created, it automatically gets all existing products
    with zero initial stock balances.
    """
    import uuid

    # Use client-provided ID if it follows the deterministic pattern
    # and matches the code, otherwise generate a UUID
    store_id = request.id
    expected_id = f"STORE-{request.code}"
    if not store_id or not store_id.startswith("STORE-") or store_id != expected_id:
        store_id = str(uuid.uuid4())

    # Heal a same-ID auto-provisioned placeholder left by sync ingestion.
    existing_by_id = await db.get(Store, store_id)
    if existing_by_id is not None and existing_by_id.name.startswith("Auto Store ("):
        if request.code != existing_by_id.code:
            code_clash = await db.execute(
                select(Store.id).where(
                    Store.code == request.code,
                    Store.id != store_id,
                )
            )
            if code_clash.scalar_one_or_none() is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Store with code '{request.code}' already exists",
                )
        existing_by_id.code = request.code
        existing_by_id.name = request.name
        existing_by_id.address = request.address
        existing_by_id.is_active = True
        await db.commit()
        await db.refresh(existing_by_id)
        asyncio.ensure_future(_pub_store(existing_by_id.id))
        logger.info(
            "Healed auto-provisioned placeholder store %s into '%s' (%s)",
            store_id,
            request.name,
            request.code,
        )
        response.status_code = status.HTTP_200_OK
        return StoreListItem(
            id=existing_by_id.id,
            code=existing_by_id.code,
            name=existing_by_id.name,
            address=existing_by_id.address,
            is_active=bool(existing_by_id.is_active),
            is_placeholder=existing_by_id.name.startswith("Auto Store ("),
        )

    # Heal a same-CODE auto-provisioned placeholder (different ID).
    # This handles the case where ingestion created a placeholder with a
    # different ID but the same code before the desktop pushed its creation.
    existing_by_code = await db.execute(
        select(Store).where(
            Store.code == request.code,
            Store.name.like("Auto Store (%"),
        )
    )
    existing_code_placeholder = existing_by_code.scalar_one_or_none()
    if existing_code_placeholder is not None:
        # Check if there's another real store with this code (shouldn't happen)
        real_store_with_code = await db.execute(
            select(Store.id).where(
                Store.code == request.code,
                Store.id != existing_code_placeholder.id,
                ~Store.name.like("Auto Store (%"),
            )
        )
        if real_store_with_code.scalar_one_or_none() is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Store with code '{request.code}' already exists",
            )
        existing_code_placeholder.code = request.code
        existing_code_placeholder.name = request.name
        existing_code_placeholder.address = request.address
        existing_code_placeholder.is_active = True
        # Keep the existing ID (which might be different from deterministic)
        await db.commit()
        await db.refresh(existing_code_placeholder)
        asyncio.ensure_future(_pub_store(existing_code_placeholder.id))
        logger.info(
            "Healed auto-provisioned placeholder store %s (by code match) into '%s' (%s)",
            existing_code_placeholder.id,
            request.name,
            request.code,
        )
        response.status_code = status.HTTP_200_OK
        return StoreListItem(
            id=existing_code_placeholder.id,
            code=existing_code_placeholder.code,
            name=existing_code_placeholder.name,
            address=existing_code_placeholder.address,
            is_active=bool(existing_code_placeholder.is_active),
            is_placeholder=existing_code_placeholder.name.startswith("Auto Store ("),
        )

    # Idempotency: if a NON-placeholder store already exists with the same
    # id AND code, return 200 with it (client may have timed out and retried).
    existing_by_id = await db.get(Store, store_id)
    if existing_by_id is not None and not existing_by_id.name.startswith("Auto Store ("):
        if existing_by_id.code == request.code:
            logger.info(
                "Idempotent create_store: store %s (%s) already exists, returning 200",
                store_id,
                request.code,
            )
            response.status_code = status.HTTP_200_OK
            return StoreListItem(
                id=existing_by_id.id,
                code=existing_by_id.code,
                name=existing_by_id.name,
                address=existing_by_id.address,
                is_active=bool(existing_by_id.is_active),
                is_placeholder=False,
            )
        # Same ID but different code — this is a conflict
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Store with id '{store_id}' already exists with different code",
        )

    # Check for duplicate code (real store)
    existing = await db.execute(select(Store).where(Store.code == request.code))
    if existing.scalar_one_or_none():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Store with code '{request.code}' already exists",
        )

    store = Store(
        id=store_id,
        tenant_id=current_user.tenant_id,
        code=request.code,
        name=request.name,
        address=request.address,
        is_active=True,
    )
    db.add(store)
    await db.commit()
    await db.refresh(store)

    # Get all existing products and create zero stock balances for the new store
    products_result = await db.execute(select(Product).where(Product.is_active.is_(True)))
    products = products_result.scalars().all()

    # Create stock balance entries for all products with zero quantity
    now = datetime.now(UTC)
    for product in products:
        stock_balance = StockBalance(
            id=str(uuid.uuid4()),
            tenant_id=current_user.tenant_id,
            store_id=store.id,
            product_id=product.id,
            stock_bucket="AVAILABLE",
            quantity=0,
            updated_at=now,
        )
        db.add(stock_balance)

    await db.commit()
    asyncio.ensure_future(_pub_store(store.id))

    return StoreListItem(
        id=store.id,
        code=store.code,
        name=store.name,
        address=store.address,
        is_active=bool(store.is_active),
        is_placeholder=store.name.startswith("Auto Store ("),
    )


@router.put(
    "/{store_id}",
    response_model=StoreListItem,
    status_code=status.HTTP_200_OK,
    summary="Update store name and address",
)
async def update_store(
    store_id: str,
    request: UpdateStoreRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.STORE_ADMIN)),  # noqa: B008
) -> StoreListItem:
    """
    Update a store's name and address. Code and ID are immutable.
    """
    store = await db.get(Store, store_id)
    if store is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Store not found")

    store.name = request.name
    store.address = request.address
    await db.commit()
    await db.refresh(store)
    asyncio.ensure_future(_pub_store(store.id))

    return StoreListItem(
        id=store.id,
        code=store.code,
        name=store.name,
        address=store.address,
        is_active=bool(store.is_active),
        is_placeholder=store.name.startswith("Auto Store ("),
    )


@router.patch(
    "/{store_id}",
    response_model=StoreListItem,
    status_code=status.HTTP_200_OK,
    summary="Partially update store fields",
)
async def patch_store(
    store_id: str,
    request: PatchStoreRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.STORE_ADMIN)),  # noqa: B008
) -> StoreListItem:
    """
    Partially update a store's name and address. Only fields present in request body are updated.
    Code and ID are immutable.
    """
    store = await db.get(Store, store_id)
    if store is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Store not found")

    update_data = request.model_dump(exclude_unset=True)
    for field, value in update_data.items():
        setattr(store, field, value)

    await db.commit()
    await db.refresh(store)
    asyncio.ensure_future(_pub_store(store.id))

    return StoreListItem(
        id=store.id,
        code=store.code,
        name=store.name,
        address=store.address,
        is_active=bool(store.is_active),
        is_placeholder=store.name.startswith("Auto Store ("),
    )


@router.patch(
    "/{store_id}/toggle-active",
    response_model=StoreListItem,
    status_code=status.HTTP_200_OK,
    summary="Toggle store active status",
)
async def toggle_store_active(
    store_id: str,
    request: ToggleStoreActiveRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.STORE_ADMIN)),  # noqa: B008
) -> StoreListItem:
    """
    Activate or deactivate a store.
    """
    store = await db.get(Store, store_id)
    if store is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Store not found")

    store.is_active = request.is_active
    await db.commit()
    await db.refresh(store)
    asyncio.ensure_future(_pub_store(store.id))

    return StoreListItem(
        id=store.id,
        code=store.code,
        name=store.name,
        address=store.address,
        is_active=bool(store.is_active),
        is_placeholder=store.name.startswith("Auto Store ("),
    )


# ---------------------------------------------------------------------------
# GET /api/v1/stores/{store_id}/inventory
# ---------------------------------------------------------------------------


@router.get(
    "/{store_id}/inventory",
    response_model=StoreInventoryResponse,
    status_code=status.HTTP_200_OK,
    summary="Full product inventory snapshot for a store (Section 14.1)",
)
async def get_store_inventory(
    store_id: str,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> StoreInventoryResponse:
    """
    Return all products with stock at this store, plus sync freshness.

    Freshness is computed from the most recent server_accepted_at timestamp
    in inventory_transactions for this store (AT-007: disconnected stores
    are classified STALE or VERY_STALE).

    Section 14.1 mockup "VIEW" drill-down target.
    """
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
    store = await db.get(Store, store_id)
    if store is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Store not found")
    # Tenant isolation: a user can only see their own tenant's stores
    if store.tenant_id is not None and store.tenant_id != effective_tenant_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Store not found")

    # Determine last sync timestamp — most recent server_accepted_at for this store
    last_sync_stmt = select(func.max(InventoryTransaction.server_accepted_at)).where(
        InventoryTransaction.store_id == store_id,
        InventoryTransaction.sync_status == "ACCEPTED",
    )
    last_sync_result = await db.execute(last_sync_stmt)
    last_sync_at: datetime | None = last_sync_result.scalar()

    freshness = compute_freshness(last_sync_at)

    # Fetch all stock balances for this store joined with product info
    stmt = (
        select(StockBalance, Product)
        .join(Product, StockBalance.product_id == Product.id)
        .where(StockBalance.store_id == store_id)
        .order_by(Product.name, StockBalance.stock_bucket)
    )
    result = await db.execute(stmt)
    rows = result.all()

    product_rows: list[StoreProductRow] = []
    total_quantity = 0
    seen_product_ids: set[str] = set()

    for balance, product in rows:
        product_rows.append(
            StoreProductRow(
                product_id=product.id,
                product_sku=product.sku,
                product_name=product.name,
                category=product.category,
                unit=product.unit or "pcs",
                stock_bucket=balance.stock_bucket,
                quantity=balance.quantity,
                balance_updated_at=balance.updated_at,
            )
        )
        total_quantity += balance.quantity
        seen_product_ids.add(product.id)

    logger.info(
        "STORE_INVENTORY store_id=%s freshness=%s products=%d user_id=%s",
        store_id,
        freshness,
        len(seen_product_ids),
        _user.id,
    )

    return StoreInventoryResponse(
        store_id=store.id,
        store_code=store.code,
        store_name=store.name,
        is_active=bool(store.is_active),
        last_sync_at=last_sync_at,
        freshness=freshness,
        products=product_rows,
        total_products=len(seen_product_ids),
        total_quantity=total_quantity,
    )


# ---------------------------------------------------------------------------
# GET /api/v1/stores/inventory/bulk
# ---------------------------------------------------------------------------


@router.get(
    "/inventory/bulk",
    response_model=list[StoreInventoryResponse],
    status_code=status.HTTP_200_OK,
    summary="Bulk fetch inventory for multiple stores",
)
async def get_stores_inventory_bulk(
    ids: str = Query(..., description="Comma-separated list of store IDs"),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> list[StoreInventoryResponse]:
    """
    Return inventory snapshots for multiple stores in a single request.
    Solves the N+1 problem when loading the store list view.

    Query param: ?ids=store1,store2,store3
    """
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
    store_ids = [s.strip() for s in ids.split(",") if s.strip()]
    if not store_ids:
        return []

    results: list[StoreInventoryResponse] = []
    for store_id in store_ids:
        store = await db.get(Store, store_id)
        if store is None:
            continue
        # Tenant isolation: skip stores not belonging to the user's tenant
        if store.tenant_id is not None and store.tenant_id != effective_tenant_id:
            continue

        last_sync_stmt = select(func.max(InventoryTransaction.server_accepted_at)).where(
            InventoryTransaction.store_id == store_id,
            InventoryTransaction.sync_status == "ACCEPTED",
        )
        last_sync_result = await db.execute(last_sync_stmt)
        last_sync_at: datetime | None = last_sync_result.scalar()

        freshness = compute_freshness(last_sync_at)

        stmt = (
            select(StockBalance, Product)
            .join(Product, StockBalance.product_id == Product.id)
            .where(StockBalance.store_id == store_id)
            .order_by(Product.name, StockBalance.stock_bucket)
        )
        result = await db.execute(stmt)
        rows = result.all()

        product_rows: list[StoreProductRow] = []
        total_quantity = 0
        seen_product_ids: set[str] = set()

        for balance, product in rows:
            product_rows.append(
                StoreProductRow(
                    product_id=product.id,
                    product_sku=product.sku,
                    product_name=product.name,
                    category=product.category,
                    unit=product.unit or "pcs",
                    stock_bucket=balance.stock_bucket,
                    quantity=balance.quantity,
                    balance_updated_at=balance.updated_at,
                )
            )
            total_quantity += balance.quantity
            seen_product_ids.add(product.id)

        results.append(
            StoreInventoryResponse(
                store_id=store.id,
                store_code=store.code,
                store_name=store.name,
                is_active=bool(store.is_active),
                last_sync_at=last_sync_at,
                freshness=freshness,
                products=product_rows,
                total_products=len(seen_product_ids),
                total_quantity=total_quantity,
            )
        )

    return results
