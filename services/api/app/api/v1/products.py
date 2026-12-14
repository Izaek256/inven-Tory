"""
Product search and inventory endpoints — Issue 16 (FR-SRCH-001–005).

GET /api/v1/products/search?q=<query>[&limit=<n>]
    Full-text substring search across name, SKU, barcode, brand, model
    and alternate_names.  Returns matching products with no stock data
    (stock detail lives in /products/{id}/inventory).

GET /api/v1/products/{product_id}/inventory
    Per-store stock breakdown for a single product (FR-SRCH-002/003).
    Returns one row per store that has a stock_balance entry, plus the
    global total across all stores and buckets.

GET /api/v1/products/{product_id}/history
    Movement history for a single product (FR-SRCH-004).
    Returns the 100 most recent InventoryTransaction rows newest-first,
    scoped to the product and optionally filtered by store.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db, require_global_admin, require_permission
from app.core.permissions import Permission
from app.models.audit_event import AuditEvent
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.tenant import LEGACY_TENANT_ID
from app.models.user import User

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/products", tags=["products"])


async def _pub_product(product_id: str) -> None:
    """Fire-and-forget SSE notification after a product write."""
    try:
        from app.services.event_bus import publish_change

        await publish_change("products.changed", product_ids=[product_id])
    except Exception:  # noqa: BLE001, S110
        pass  # SSE is best-effort; never fail a write endpoint because of it


# ---------------------------------------------------------------------------
# Response schemas
# ---------------------------------------------------------------------------


class StoreQuantity(BaseModel):
    """Per-store quantity breakdown for a product (AVAILABLE bucket only)."""

    store_id: str
    store_name: str
    quantity: int


class ProductSearchResult(BaseModel):
    id: str
    sku: str
    name: str
    brand: str | None
    model: str | None
    category: str
    unit: str
    is_active: bool
    low_stock_threshold: int | None
    total_quantity: int | None = None
    last_balance_update: datetime | None = None
    # Cross-store breakdown — populated when ?scope=all-stores is requested.
    # Defaults to an empty list so existing consumers are unaffected.
    store_quantities: list[StoreQuantity] = []


class ProductListItem(BaseModel):
    id: str
    sku: str
    name: str
    brand: str | None
    model: str | None
    category: str
    unit: str
    barcode: str | None
    alternate_names: str | None
    serial_tracking_enabled: bool
    is_active: bool


class CreateProductRequest(BaseModel):
    sku: str | None = None
    name: str
    brand: str | None = None
    model: str | None = None
    category: str
    unit: str = "pcs"
    barcode: str | None = None
    alternate_names: str | None = None
    serial_tracking_enabled: bool = False


class UpdateProductRequest(BaseModel):
    name: str
    brand: str | None = None
    model: str | None = None
    category: str
    unit: str = "pcs"
    barcode: str | None = None
    alternate_names: str | None = None
    serial_tracking_enabled: bool = False


class PatchProductRequest(BaseModel):
    name: str | None = None
    brand: str | None = None
    model: str | None = None
    category: str | None = None
    unit: str | None = None
    barcode: str | None = None
    alternate_names: str | None = None
    serial_tracking_enabled: bool | None = None


class ToggleProductActiveRequest(BaseModel):
    is_active: bool


class ProductSearchResponse(BaseModel):
    results: list[ProductSearchResult]
    total: int
    query: str


# ---------------------------------------------------------------------------
# GET /api/v1/products/search-index  — compact in-memory index for the web
# ---------------------------------------------------------------------------


class SearchIndexStore(BaseModel):
    id: str
    code: str
    name: str


class SearchIndexProduct(BaseModel):
    """Compact product record for the client-side in-memory search index."""

    id: str
    sku: str
    name: str
    brand: str | None
    model: str | None
    category: str
    barcode: str | None
    alternate_names: str | None
    unit: str
    low_stock_threshold: int | None
    is_active: bool
    # Per-store AVAILABLE quantities keyed by store_id
    q: dict[str, int] = {}


class SearchIndexResponse(BaseModel):
    """Compact search index — the whole active catalogue in one response.

    Supports:
    - ETag + 304 Not Modified for efficient re-validation
    - ?since=<ISO datetime or version> delta updates (changed + deleted_ids)
    - gzip encoding (the GZipMiddleware handles this transparently)
    """

    generated_at: datetime
    version: str  # hash of the latest product updated_at
    stores: list[SearchIndexStore]
    products: list[SearchIndexProduct]
    # Delta mode: products here are ONLY the changed ones since ?since=
    is_delta: bool = False
    deleted_ids: list[str] = []


@router.get(
    "/search-index",
    response_model=SearchIndexResponse,
    status_code=status.HTTP_200_OK,
    summary="Compact in-memory search index for the web dashboard",
)
async def get_search_index(
    request: Request,
    response: Response,
    since: str | None = Query(
        default=None,
        description="ISO datetime or version hash. When provided, returns only products "
        "changed/deleted since that point (delta mode). "
        "If more than 500 products changed, returns a full refresh instead.",
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> SearchIndexResponse:
    """
    Return a compact search index of the whole product catalogue with
    per-store AVAILABLE quantities. Designed for the web dashboard's
    client-side in-memory search (Part 3).

    Features:
    - Single aggregate query for all store balances (no N+1).
    - ETag derived from the most recent product.updated_at timestamp;
      If-None-Match triggers a 304 when unchanged.
    - ?since=<ISO> returns only changed products + deleted_ids.
    - Automatically gzip-compressed by the GZipMiddleware.

    Requires the same authentication as /products/search.
    """
    from hashlib import md5

    # Compute the version hash from the latest product AND stock-balance
    # updates plus catalogue shape. Stock-only changes must invalidate the
    # index too (otherwise quantities would never refresh).
    product_version = (
        await db.execute(select(func.max(Product.updated_at)).where(Product.is_active.is_(True)))
    ).scalar_one_or_none()
    stock_version = (
        await db.execute(
            select(func.max(StockBalance.updated_at)).where(
                StockBalance.stock_bucket == "AVAILABLE"
            )
        )
    ).scalar_one_or_none()
    product_count = (
        await db.execute(select(func.count(Product.id)).where(Product.is_active.is_(True)))
    ).scalar_one()
    store_count = (
        await db.execute(select(func.count(Store.id)).where(Store.is_active.is_(True)))
    ).scalar_one()
    version_ts = "|".join(
        [
            product_version.isoformat() if product_version else "empty",
            stock_version.isoformat() if stock_version else "empty",
            str(product_count),
            str(store_count),
        ]
    )
    etag = f'"{md5(version_ts.encode()).hexdigest()}"'

    # Conditional GET: an unchanged index is a 304 with no body.
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers={"ETag": etag})
    response.headers["ETag"] = etag

    # Fetch all stores
    stores_rows = (await db.execute(select(Store).order_by(Store.name))).scalars().all()
    stores = [
        SearchIndexStore(id=s.id, code=s.code, name=s.name) for s in stores_rows if s.is_active
    ]
    store_ids = [s.id for s in stores]

    # Determine delta mode
    is_delta = False
    deleted_ids: list[str] = []
    since_dt: datetime | None = None
    if since:
        try:
            since_dt = datetime.fromisoformat(since.replace("Z", "+00:00"))  # noqa: FURB162
            if since_dt.tzinfo is None:
                since_dt = since_dt.replace(tzinfo=UTC)
        except (ValueError, AttributeError):
            since_dt = None

    # Fetch products (full or delta)
    DELTA_MAX = 500
    if since_dt is not None:
        # Products can change in two ways: catalogue edits (Product.updated_at)
        # or a stock movement (StockBalance.updated_at). Include both.
        changed_balance_ids = list(
            (
                await db.execute(
                    select(StockBalance.product_id)
                    .where(
                        and_(
                            StockBalance.updated_at > since_dt,
                            StockBalance.stock_bucket == "AVAILABLE",
                        )
                    )
                    .distinct()
                )
            )
            .scalars()
            .all()
        )
        changed_product_count = (
            await db.execute(select(func.count(Product.id)).where(Product.updated_at > since_dt))
        ).scalar_one()
        if int(changed_product_count) + len(changed_balance_ids) <= DELTA_MAX:
            is_delta = True
            effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
            tenant_filter = (Product.tenant_id == effective_tenant_id) | (
                Product.tenant_id.is_(None)
            )
            if changed_balance_ids:
                products_stmt = select(Product).where(
                    and_(
                        tenant_filter,
                        or_(
                            Product.updated_at > since_dt,
                            Product.id.in_(changed_balance_ids),
                        ),
                    )
                )
            else:
                products_stmt = select(Product).where(
                    and_(tenant_filter, Product.updated_at > since_dt)
                )
            # Note: hard-deletes cannot be detected without a tombstone table.
            # deleted_ids stays empty until a product_deletions table exists.
        else:
            # Too many changes — return a full refresh.
            since_dt = None
            is_delta = False

    if not is_delta:
        effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
        products_stmt = (
            select(Product)
            .where(
                and_(
                    Product.is_active.is_(True),
                    (Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None)),
                )
            )
            .order_by(Product.name)
        )

    result = await db.execute(products_stmt)
    products_list: list[Product] = list(result.scalars().all())

    # Soft-deleted products arrive as inactive in delta mode. Report them as
    # deleted so clients drop them from their persisted index.
    if is_delta:
        deleted_ids.extend(p.id for p in products_list if not p.is_active)
        products_list = [p for p in products_list if p.is_active]

    product_ids = [p.id for p in products_list]

    # Single aggregate query for all AVAILABLE balances — no N+1
    qty_map: dict[str, dict[str, int]] = {}  # product_id → {store_id: qty}
    if product_ids and store_ids:
        sb_stmt = select(
            StockBalance.product_id,
            StockBalance.store_id,
            StockBalance.quantity,
        ).where(
            and_(
                StockBalance.product_id.in_(product_ids),
                StockBalance.store_id.in_(store_ids),
                StockBalance.stock_bucket == "AVAILABLE",
            )
        )
        for row in (await db.execute(sb_stmt)).all():
            if row.product_id not in qty_map:
                qty_map[row.product_id] = {}
            qty_map[row.product_id][row.store_id] = int(row.quantity)

    index_products = [
        SearchIndexProduct(
            id=p.id,
            sku=p.sku,
            name=p.name,
            brand=p.brand,
            model=p.model,
            category=p.category,
            barcode=p.barcode,
            alternate_names=p.alternate_names,
            unit=p.unit or "pcs",
            low_stock_threshold=p.low_stock_threshold,
            is_active=bool(p.is_active),
            q=qty_map.get(p.id, {}),
        )
        for p in products_list
    ]

    logger.info(
        "SEARCH_INDEX products=%d stores=%d delta=%s user_id=%s",
        len(index_products),
        len(stores),
        is_delta,
        _user.id,
    )

    # Version doubles as the ?since cursor, so it must be the newest
    # product/stock timestamp (the ETag also folds in catalogue shape).
    latest_ts = max((d for d in (product_version, stock_version) if d is not None), default=None)

    return SearchIndexResponse(
        generated_at=datetime.now(UTC),
        version=latest_ts.isoformat() if latest_ts else "empty",
        stores=stores,
        products=index_products,
        is_delta=is_delta,
        deleted_ids=deleted_ids,
    )


class StoreInventoryRow(BaseModel):
    store_id: str
    store_code: str
    store_name: str
    stock_bucket: str
    quantity: int
    updated_at: datetime


class ProductInventoryResponse(BaseModel):
    product_id: str
    product_name: str
    product_sku: str
    stores: list[StoreInventoryRow]
    total_quantity: int


class MovementHistoryRow(BaseModel):
    transaction_id: str
    store_id: str
    store_code: str
    store_name: str
    movement_type: str
    stock_bucket: str
    quantity_delta: int
    occurred_at: datetime
    reference_number: str | None
    reason_code: str | None


class ProductHistoryResponse(BaseModel):
    product_id: str
    product_name: str
    product_sku: str
    rows: list[MovementHistoryRow]
    total_rows: int


# ---------------------------------------------------------------------------
# GET /api/v1/products/search
# ---------------------------------------------------------------------------


@router.get(
    "",
    response_model=list[ProductListItem],
    status_code=status.HTTP_200_OK,
    summary="List all products",
)
async def list_products(
    is_active: bool | None = Query(default=None, description="Filter by active status"),
    offset: int = Query(default=0, ge=0, description="Pagination offset"),
    limit: int = Query(default=100, ge=1, le=10000, description="Maximum results to return"),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> list[ProductListItem]:
    """
    Return a list of all products with basic information.
    Requires authentication.
    """
    stmt = select(Product).order_by(Product.name).offset(offset).limit(limit)
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
    stmt = stmt.where((Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None)))
    if is_active is not None:
        stmt = stmt.where(Product.is_active == is_active)
    result = await db.execute(stmt)
    products = result.scalars().all()

    return [
        ProductListItem(
            id=p.id,
            sku=p.sku,
            name=p.name,
            brand=p.brand,
            model=p.model,
            category=p.category,
            unit=p.unit or "pcs",
            barcode=p.barcode,
            alternate_names=p.alternate_names,
            serial_tracking_enabled=bool(p.serial_tracking_enabled),
            is_active=bool(p.is_active),
        )
        for p in products
    ]


@router.post(
    "",
    response_model=ProductListItem,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new product",
)
async def create_product(
    request: CreateProductRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    current_user: User = Depends(require_permission(Permission.PRODUCT_ADMIN)),  # noqa: B008
) -> ProductListItem:
    """
    Create a new product with the given fields.
    Validates SKU uniqueness; auto-generates SKU from category if omitted.
    """
    import random
    import uuid

    sku = (request.sku or "").strip().upper()
    if not sku:
        prefix = "".join(c for c in request.category if c.isalnum())[:4].upper() or "PROD"
        sku = f"{prefix}-{random.randint(1000, 9999)}"

    # Check for duplicate SKU
    existing = await db.execute(select(Product).where(Product.sku == sku))
    if existing.scalar_one_or_none():
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Product with SKU '{sku}' already exists",
        )

    product = Product(
        id=str(uuid.uuid4()),
        tenant_id=current_user.tenant_id,
        sku=sku,
        name=request.name,
        brand=request.brand,
        model=request.model,
        category=request.category,
        unit=request.unit,
        barcode=request.barcode,
        alternate_names=request.alternate_names,
        serial_tracking_enabled=request.serial_tracking_enabled,
        is_active=True,
    )
    db.add(product)
    await db.commit()
    await db.refresh(product)
    asyncio.ensure_future(_pub_product(product.id))

    return ProductListItem(
        id=product.id,
        sku=product.sku,
        name=product.name,
        brand=product.brand,
        model=product.model,
        category=product.category,
        unit=product.unit or "pcs",
        barcode=product.barcode,
        alternate_names=product.alternate_names,
        serial_tracking_enabled=bool(product.serial_tracking_enabled),
        is_active=bool(product.is_active),
    )


@router.put(
    "/{product_id}",
    response_model=ProductListItem,
    status_code=status.HTTP_200_OK,
    summary="Update product fields",
)
async def update_product(
    product_id: str,
    request: UpdateProductRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.PRODUCT_ADMIN)),  # noqa: B008
) -> ProductListItem:
    """
    Update a product's fields. SKU and ID are immutable.
    """
    product = await db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")

    # Capture old values for audit log
    old_values = {
        "name": product.name,
        "brand": product.brand,
        "model": product.model,
        "category": product.category,
        "unit": product.unit,
        "barcode": product.barcode,
        "alternate_names": product.alternate_names,
        "serial_tracking_enabled": product.serial_tracking_enabled,
    }

    product.name = request.name
    product.brand = request.brand
    product.model = request.model
    product.category = request.category
    product.unit = request.unit
    product.barcode = request.barcode
    product.alternate_names = request.alternate_names
    product.serial_tracking_enabled = request.serial_tracking_enabled
    await db.commit()
    await db.refresh(product)

    # Write audit log entry
    import json
    import uuid
    from datetime import UTC, datetime

    audit = AuditEvent(
        id=str(uuid.uuid4()),
        actor_user_id=str(_user.id),
        actor_device_id=None,
        event_type="PRODUCT_UPDATED",
        entity_type="Product",
        entity_id=product.id,
        detail=json.dumps(
            {
                "old_values": old_values,
                "new_values": {
                    "name": product.name,
                    "brand": product.brand,
                    "model": product.model,
                    "category": product.category,
                    "unit": product.unit,
                    "barcode": product.barcode,
                    "alternate_names": product.alternate_names,
                    "serial_tracking_enabled": product.serial_tracking_enabled,
                },
            }
        ),
        occurred_at=datetime.now(UTC),
    )
    db.add(audit)
    await db.commit()
    asyncio.ensure_future(_pub_product(product.id))

    return ProductListItem(
        id=product.id,
        sku=product.sku,
        name=product.name,
        brand=product.brand,
        model=product.model,
        category=product.category,
        unit=product.unit or "pcs",
        barcode=product.barcode,
        alternate_names=product.alternate_names,
        serial_tracking_enabled=bool(product.serial_tracking_enabled),
        is_active=bool(product.is_active),
    )


@router.patch(
    "/{product_id}",
    response_model=ProductListItem,
    status_code=status.HTTP_200_OK,
    summary="Partially update product fields",
)
async def patch_product(
    product_id: str,
    request: PatchProductRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.PRODUCT_ADMIN)),  # noqa: B008
) -> ProductListItem:
    """
    Partially update a product's fields. Only fields present in request body are updated.
    SKU and ID are immutable.
    """
    product = await db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")

    # Capture old values for audit log
    old_values = {
        "name": product.name,
        "brand": product.brand,
        "model": product.model,
        "category": product.category,
        "unit": product.unit,
        "barcode": product.barcode,
        "alternate_names": product.alternate_names,
        "serial_tracking_enabled": product.serial_tracking_enabled,
    }

    update_data = request.model_dump(exclude_unset=True)
    for field, value in update_data.items():
        setattr(product, field, value)

    await db.commit()
    await db.refresh(product)

    # Write audit log entry
    import json
    import uuid
    from datetime import UTC, datetime

    new_values = {
        "name": product.name,
        "brand": product.brand,
        "model": product.model,
        "category": product.category,
        "unit": product.unit,
        "barcode": product.barcode,
        "alternate_names": product.alternate_names,
        "serial_tracking_enabled": product.serial_tracking_enabled,
    }
    audit = AuditEvent(
        id=str(uuid.uuid4()),
        actor_user_id=str(_user.id),
        actor_device_id=None,
        event_type="PRODUCT_UPDATED",
        entity_type="Product",
        entity_id=product.id,
        detail=json.dumps(
            {
                "old_values": old_values,
                "new_values": new_values,
            }
        ),
        occurred_at=datetime.now(UTC),
    )
    db.add(audit)
    await db.commit()
    asyncio.ensure_future(_pub_product(product.id))

    return ProductListItem(
        id=product.id,
        sku=product.sku,
        name=product.name,
        brand=product.brand,
        model=product.model,
        category=product.category,
        unit=product.unit or "pcs",
        barcode=product.barcode,
        alternate_names=product.alternate_names,
        serial_tracking_enabled=bool(product.serial_tracking_enabled),
        is_active=bool(product.is_active),
    )


@router.patch(
    "/{product_id}/toggle-active",
    response_model=ProductListItem,
    status_code=status.HTTP_200_OK,
    summary="Toggle product active status",
)
async def toggle_product_active(
    product_id: str,
    request: ToggleProductActiveRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(require_permission(Permission.PRODUCT_ADMIN)),  # noqa: B008
) -> ProductListItem:
    """
    Activate or deactivate a product.
    """
    product = await db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")

    # Capture old value for audit log
    old_active = product.is_active

    product.is_active = request.is_active
    await db.commit()
    await db.refresh(product)

    # Write audit log entry
    import json
    import uuid
    from datetime import UTC, datetime

    audit = AuditEvent(
        id=str(uuid.uuid4()),
        actor_user_id=str(_user.id),
        actor_device_id=None,
        event_type="PRODUCT_TOGGLED_ACTIVE",
        entity_type="Product",
        entity_id=product.id,
        detail=json.dumps(
            {
                "old_is_active": old_active,
                "new_is_active": product.is_active,
            }
        ),
        occurred_at=datetime.now(UTC),
    )
    db.add(audit)
    await db.commit()
    asyncio.ensure_future(_pub_product(product.id))

    return ProductListItem(
        id=product.id,
        sku=product.sku,
        name=product.name,
        brand=product.brand,
        model=product.model,
        category=product.category,
        unit=product.unit or "pcs",
        barcode=product.barcode,
        alternate_names=product.alternate_names,
        serial_tracking_enabled=bool(product.serial_tracking_enabled),
        is_active=bool(product.is_active),
    )


@router.get(
    "/search",
    response_model=ProductSearchResponse,
    status_code=status.HTTP_200_OK,
    summary="Global product search (FR-SRCH-001)",
)
async def search_products(
    q: str = Query(
        default="", min_length=0, max_length=200, description="Search term (empty returns all)"
    ),
    limit: int = Query(default=100, ge=1, le=1000, description="Maximum results to return"),
    offset: int = Query(default=0, ge=0, description="Pagination offset"),
    scope: str = Query(
        default="",
        description="Set to 'all-stores' to include per-store quantity breakdown "
        "(field 'store_quantities') in each result. Backward-compatible: omitted or "
        "any other value returns the original shape.",
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> ProductSearchResponse:
    """
    Substring search across product name, SKU, barcode, brand, model
    and alternate_names.  Case-insensitive.  If q is empty, returns all
    products (general catalogue mode).

    Each result includes the total AVAILABLE stock quantity and the
    last balance update timestamp for that product.

    With ``?scope=all-stores`` each result additionally carries a
    ``store_quantities`` array (one entry per store that holds AVAILABLE
    stock for that product) plus the same ``total_quantity`` — this is the
    cross-store distribution table format shared by the web dashboard and
    the desktop global-search modal.  Read-only aggregation; no store is
    ever modified by this endpoint.

    Requires INVENTORY_READ permission (all authenticated roles qualify).
    """

    if q.strip():
        effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
        tenant_clause = (Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None))
        if db.bind.dialect.name == "postgresql":
            # Trigram-accelerated token-AND substring search with ranking.
            # Each whitespace-separated token must match at least ONE of the
            # indexed columns as a substring (trigram-accelerated by the GIN
            # indexes added in migration 0009). Results are ranked:
            #   1. exact SKU/barcode match
            #   2. SKU starts with token
            #   3. word-prefix in name
            #   4. substring match
            # Typo-tolerance: for tokens of 4+ chars we also try similarity
            # (pg_trgm) so "frezer" finds "freezer".
            tokens = [t.lower() for t in q.strip().split() if t.strip()]
            if tokens:
                # Build per-token clauses (each token must match somewhere)

                token_clauses = []
                for token in tokens:
                    pat = f"%{token}%"
                    # Normalised SKU: strip non-alphanumeric from both sides
                    norm_token = "".join(c for c in token if c.isalnum())
                    norm_pat = f"%{norm_token}%"
                    col_clause = or_(
                        func.lower(Product.name).like(pat),
                        func.lower(Product.sku).like(pat),
                        func.lower(func.coalesce(Product.brand, "")).like(pat),
                        func.lower(func.coalesce(Product.model, "")).like(pat),
                        func.lower(Product.category).like(pat),
                        func.lower(func.coalesce(Product.barcode, "")).like(pat),
                        func.lower(func.coalesce(Product.alternate_names, "")).like(pat),
                        # Normalised SKU match
                        func.lower(func.regexp_replace(Product.sku, "[^a-zA-Z0-9]", "", "g")).like(
                            norm_pat
                        ),
                    )
                    token_clauses.append(col_clause)

                where_clause = and_(*token_clauses) if len(token_clauses) > 1 else token_clauses[0]
                where_clause = and_(where_clause, tenant_clause)

            # Ranking expression: exact SKU = 100, SKU prefix = 50, name prefix = 20, else 1
            q_lower = q.strip().lower()
            ranking = case(
                (func.lower(Product.sku) == q_lower, 100),
                (func.lower(func.coalesce(Product.barcode, "")) == q_lower, 100),
                (func.lower(Product.sku).like(f"{q_lower}%"), 50),
                (func.lower(Product.name).like(f"{q_lower}%"), 20),
                else_=1,
            )

            if tokens:
                stmt = (
                    select(Product)
                    .where(where_clause)
                    .order_by(ranking.desc(), Product.name)
                    .limit(limit)
                    .offset(offset)
                )
                count_stmt = select(func.count()).select_from(Product).where(where_clause)
                total: int = (await db.execute(count_stmt)).scalar_one()

                # Typo fallback: if zero results and any token is 4+ chars,
                # try similarity match (pg_trgm) for the first long token.
                if total == 0:
                    long_tokens = [t for t in tokens if len(t) >= 4]
                    if long_tokens:
                        sim_token = long_tokens[0]
                        sim_clause = and_(
                            tenant_clause,
                            or_(
                                func.similarity(Product.name, sim_token) > 0.2,
                                func.similarity(func.coalesce(Product.brand, ""), sim_token) > 0.2,
                                func.similarity(func.coalesce(Product.model, ""), sim_token) > 0.2,
                            ),
                        )
                        stmt = (
                            select(Product)
                            .where(sim_clause)
                            .order_by(func.similarity(Product.name, sim_token).desc())
                            .limit(limit)
                            .offset(offset)
                        )
                        count_stmt = select(func.count()).select_from(Product).where(sim_clause)
                        total = (await db.execute(count_stmt)).scalar_one()
            else:
                stmt = (
                    select(Product)
                    .where(tenant_clause)
                    .order_by(Product.name)
                    .limit(limit)
                    .offset(offset)
                )
                count_stmt = select(func.count()).select_from(Product).where(tenant_clause)
                total = (await db.execute(count_stmt)).scalar_one()
        else:
            term = f"%{q.lower()}%"
            effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
            where_clause = and_(
                (Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None)),
                or_(
                    func.lower(Product.name).like(term),
                    func.lower(Product.sku).like(term),
                    func.lower(func.coalesce(Product.brand, "")).like(term),
                    func.lower(func.coalesce(Product.model, "")).like(term),
                    func.lower(func.coalesce(Product.barcode, "")).like(term),
                    func.lower(func.coalesce(Product.alternate_names, "")).like(term),
                ),
            )
            stmt = (
                select(Product)
                .where(where_clause)
                .order_by(Product.name)
                .limit(limit)
                .offset(offset)
            )
            count_stmt = select(func.count()).select_from(Product).where(where_clause)
            total = (await db.execute(count_stmt)).scalar_one()
    else:
        effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
        stmt = (
            select(Product)
            .where((Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None)))
            .order_by(Product.name)
            .limit(limit)
            .offset(offset)
        )
        count_stmt = (
            select(func.count())
            .select_from(Product)
            .where((Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None)))
        )
        total = (await db.execute(count_stmt)).scalar_one()

    result = await db.execute(stmt)
    products: list[Product] = list(result.scalars().all())

    # Fetch stock totals and last balance update for matched products in one query
    product_ids = [p.id for p in products]
    stock_map: dict[str, tuple[int, datetime | None]] = {}
    if product_ids:
        sb_stmt = (
            select(
                StockBalance.product_id,
                func.sum(StockBalance.quantity).label("total_qty"),
                func.max(StockBalance.updated_at).label("last_update"),
            )
            .where(
                and_(
                    StockBalance.product_id.in_(product_ids),
                    StockBalance.stock_bucket == "AVAILABLE",
                )
            )
            .group_by(StockBalance.product_id)
        )
        sb_result = await db.execute(sb_stmt)
        for row in sb_result.all():
            stock_map[row.product_id] = (int(row.total_qty or 0), row.last_update)

    # Cross-store distribution (Task D): when ?scope=all-stores is requested,
    # fetch one row per (product, store) holding AVAILABLE stock so the web
    # dashboard and the desktop global-search modal can render a dynamic
    # per-store column table.  Read-only — no store is mutated here.
    all_stores_scope = scope.strip().lower() == "all-stores"
    per_store_map: dict[str, list[StoreQuantity]] = {}
    if all_stores_scope and product_ids:
        store_stmt = (
            select(
                StockBalance.product_id,
                Store.id.label("store_id"),
                Store.name.label("store_name"),
                StockBalance.quantity,
            )
            .join(Store, StockBalance.store_id == Store.id)
            .where(
                and_(
                    StockBalance.product_id.in_(product_ids),
                    StockBalance.stock_bucket == "AVAILABLE",
                    StockBalance.quantity != 0,
                )
            )
            .order_by(Store.name)
        )
        store_result = await db.execute(store_stmt)
        for row in store_result.all():
            per_store_map.setdefault(row.product_id, []).append(
                StoreQuantity(
                    store_id=row.store_id,
                    store_name=row.store_name,
                    quantity=int(row.quantity),
                )
            )

    logger.info("PRODUCT_SEARCH q=%r results=%d user_id=%s", q, len(products), _user.id)

    return ProductSearchResponse(
        results=[
            ProductSearchResult(
                id=p.id,
                sku=p.sku,
                name=p.name,
                brand=p.brand,
                model=p.model,
                category=p.category,
                unit=p.unit or "pcs",
                is_active=bool(p.is_active),
                low_stock_threshold=p.low_stock_threshold,
                total_quantity=stock_map.get(p.id, (0, None))[0],
                last_balance_update=stock_map.get(p.id, (0, None))[1],
                store_quantities=per_store_map.get(p.id, []),
            )
            for p in products
        ],
        total=total,
        query=q,
    )


# ---------------------------------------------------------------------------
# GET /api/v1/products/{product_id}/inventory
# ---------------------------------------------------------------------------


@router.get(
    "/{product_id}/inventory",
    response_model=ProductInventoryResponse,
    status_code=status.HTTP_200_OK,
    summary="Per-store inventory breakdown for a product (FR-SRCH-002/003)",
)
async def get_product_inventory(
    product_id: str,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> ProductInventoryResponse:
    """
    Return current stock quantities for a product, broken down by store
    and stock bucket.  Also computes the global total across all stores.

    FR-SRCH-002: quantity by store.
    FR-SRCH-003: total global quantity.
    """
    product = await db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")

    # Fetch all balance rows for this product, joined with store info
    stmt = (
        select(StockBalance, Store)
        .join(Store, StockBalance.store_id == Store.id)
        .where(StockBalance.product_id == product_id)
        .order_by(Store.name, StockBalance.stock_bucket)
    )
    result = await db.execute(stmt)
    rows = result.all()

    store_rows: list[StoreInventoryRow] = []
    total_quantity = 0

    for balance, store in rows:
        store_rows.append(
            StoreInventoryRow(
                store_id=store.id,
                store_code=store.code,
                store_name=store.name,
                stock_bucket=balance.stock_bucket,
                quantity=balance.quantity,
                updated_at=balance.updated_at,
            )
        )
        total_quantity += balance.quantity

    return ProductInventoryResponse(
        product_id=product.id,
        product_name=product.name,
        product_sku=product.sku,
        stores=store_rows,
        total_quantity=total_quantity,
    )


# ---------------------------------------------------------------------------
# GET /api/v1/products/{product_id}/history
# ---------------------------------------------------------------------------


@router.get(
    "/{product_id}/history",
    response_model=ProductHistoryResponse,
    status_code=status.HTTP_200_OK,
    summary="Movement history for a product (FR-SRCH-004)",
)
async def get_product_history(
    product_id: str,
    store_id: str | None = Query(default=None, description="Filter by store"),
    limit: int = Query(default=100, ge=1, le=500, description="Maximum rows to return"),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> ProductHistoryResponse:
    """
    Return movement history for a product (FR-SRCH-004).

    Newest events first.  Optionally scoped to a single store.
    Limited to 100 rows by default (max 500).
    """
    product = await db.get(Product, product_id)
    if product is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Product not found")

    stmt = (
        select(InventoryTransaction, Store)
        .join(Store, InventoryTransaction.store_id == Store.id)
        .where(InventoryTransaction.product_id == product_id)
    )

    if store_id is not None:
        stmt = stmt.where(InventoryTransaction.store_id == store_id)

    stmt = stmt.order_by(InventoryTransaction.occurred_at.desc()).limit(limit)

    result = await db.execute(stmt)
    tx_rows = result.all()

    now = datetime.now(UTC)
    logger.info(
        "PRODUCT_HISTORY product_id=%s store_id=%s rows=%d user_id=%s at=%s",
        product_id,
        store_id,
        len(tx_rows),
        _user.id,
        now,
    )

    return ProductHistoryResponse(
        product_id=product.id,
        product_name=product.name,
        product_sku=product.sku,
        rows=[
            MovementHistoryRow(
                transaction_id=tx.transaction_id,
                store_id=store.id,
                store_code=store.code,
                store_name=store.name,
                movement_type=tx.movement_type,
                stock_bucket=tx.stock_bucket,
                quantity_delta=tx.quantity_delta,
                occurred_at=tx.occurred_at,
                reference_number=tx.reference_number,
                reason_code=tx.reason_code,
            )
            for tx, store in tx_rows
        ],
        total_rows=len(tx_rows),
    )


# ---------------------------------------------------------------------------
# Admin: Delete All Data (GLOBAL_ADMIN only)
# ---------------------------------------------------------------------------


class DeleteAllDataRequest(BaseModel):
    """Confirmation request for wiping all product-related data."""

    confirm_store_name: str


class DeleteAllDataResponse(BaseModel):
    """Response from the delete all data operation."""

    message: str
    wiped_tables: list[str]


@router.delete(
    "/admin/wipe-all-data",
    response_model=DeleteAllDataResponse,
    status_code=status.HTTP_200_OK,
    summary="Wipe all product-related data (GLOBAL_ADMIN only)",
)
async def wipe_all_data(
    request: DeleteAllDataRequest,
    db: AsyncSession = Depends(get_db),  # noqa: B008
    current_user: User = Depends(require_global_admin()),  # noqa: B008
) -> DeleteAllDataResponse:
    """
    Wipe all product-related data from the server database.

    This is an irreversible operation restricted to GLOBAL_ADMIN role.
    Requires typing the store name as confirmation.

    Tables wiped:
    - products
    - stock_balances
    - inventory_transactions
    - day_books
    - day_book_entries
    - transfers
    - sync_receipts
    - outbox_events (if exists)
    - devices

    Tables preserved:
    - users (for authentication)
    - stores (but all except one are deactivated)
    """
    import uuid
    from datetime import UTC, datetime

    from sqlalchemy import text

    # Verify the store name matches an active store (case-insensitive,
    # consistent with the desktop client's local wipe confirmation).
    store_result = await db.execute(text("SELECT name FROM stores WHERE is_active = true"))
    active_names = [row[0] for row in store_result.all()]

    if not active_names:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="No active store found")

    provided = (request.confirm_store_name or "").strip().lower()
    store_name = next((n for n in active_names if n.strip().lower() == provided), None)

    if store_name is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Store name confirmation failed. No active store matches "
            f"'{request.confirm_store_name}'.",
        )

    wiped_tables: list[str] = []

    # Delete in correct order due to foreign key constraints
    await db.execute(text("DELETE FROM day_book_entries"))
    wiped_tables.append("day_book_entries")

    await db.execute(text("DELETE FROM day_books"))
    wiped_tables.append("day_books")

    await db.execute(text("DELETE FROM inventory_transactions"))
    wiped_tables.append("inventory_transactions")

    await db.execute(text("DELETE FROM stock_balances"))
    wiped_tables.append("stock_balances")

    await db.execute(text("DELETE FROM transfers"))
    wiped_tables.append("transfers")

    await db.execute(text("DELETE FROM sync_receipts"))
    wiped_tables.append("sync_receipts")

    await db.execute(text("DELETE FROM products"))
    wiped_tables.append("products")

    await db.execute(text("DELETE FROM devices"))
    wiped_tables.append("devices")

    # Deactivate all stores except the first one
    await db.execute(
        text(
            "UPDATE stores SET is_active = false, updated_at = :now WHERE code != (SELECT code FROM stores ORDER BY id LIMIT 1)"
        ),
        {"now": datetime.now(UTC)},
    )

    # Ensure the first store is active
    await db.execute(
        text(
            "UPDATE stores SET is_active = true, updated_at = :now WHERE code = (SELECT code FROM stores ORDER BY id LIMIT 1)"
        ),
        {"now": datetime.now(UTC)},
    )

    # Write audit log entry
    audit = AuditEvent(
        id=str(uuid.uuid4()),
        actor_user_id=str(current_user.id),
        actor_device_id=None,
        event_type="DATA_WIPED",
        entity_type="System",
        entity_id=None,
        detail=f"All product-related data wiped by user {current_user.username} ({current_user.id}). Tables: {', '.join(wiped_tables)}",
        occurred_at=datetime.now(UTC),
    )
    db.add(audit)

    await db.commit()

    return DeleteAllDataResponse(
        message=f"All product-related data wiped successfully. Store '{store_name}' preserved for authentication.",
        wiped_tables=wiped_tables,
    )
