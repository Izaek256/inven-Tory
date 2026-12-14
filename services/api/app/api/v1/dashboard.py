"""
Dashboard analytics endpoints — web Dashboard tile data (Phase 3, Task B) + Phase 4 analytics.

GET /api/v1/dashboard/metrics
    Aggregated KPI payload consumed by the web dashboard's tile grid:

    - total_products           — products in the master catalogue
    - total_stock_units        — SUM of AVAILABLE quantity across all stores
    - last_sync_at             — most recent stock-balance update (mirrors the
                                   per-store last-sync concept globally)
    - most_sold                — top products by SALE line quantity (needs the
                                   "sold" signal: movement_type == 'SALE')
    - low_stock                — products whose AVAILABLE quantity is below
                                   product.low_stock_threshold (reuses the existing
                                   threshold field; products without a threshold
                                   are not flagged)
    - cross_store              — how many products are stocked in more than one
                                   store, plus the combined quantity
    - receipt_linked_sales     — per-day volume of receipt-linked SALE activity
                                   (count of distinct receipt/reference numbers,
                                   items sold, and average items per receipt)

GET /api/v1/dashboard/stock-trend
    Daily total stock units time series over a date range.

GET /api/v1/dashboard/category-distribution
    Product count distribution by category (donut chart data).

GET /api/v1/dashboard/stock-status-by-category
    Per-category stacked bar data: In Stock / Low Stock / Out of Stock counts.

GET /api/v1/dashboard/kpi-deltas
    Period-over-period deltas for KPI tiles (current vs prior window).

GET /api/v1/dashboard/most-sold-extended
    Most-sold products with period-over-period trend indicators.

GET /api/v1/dashboard/recent-activity
    Recent activity feed with color-coded types.

GET /api/v1/dashboard/operations-summary
    Stock-moving operation counts for the selected period, grouped by
    movement type (sales, receipts, transfers, adjustments, returns,
    damage). Feeds the Transactions / Returns / Damage KPI tiles.

All endpoints are read-only aggregation.  All quantities are derived from the
existing StockBalance / InventoryTransaction projections; nothing is mutated.
"""

from __future__ import annotations

import logging
from datetime import UTC, date, datetime, time, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import get_current_user, get_db
from app.core.config import settings
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.tenant import LEGACY_TENANT_ID
from app.models.user import User

router = APIRouter(prefix="/dashboard", tags=["dashboard"])

# Number of days of receipt-linked sales history to report.
RECEIPT_SALES_DAYS = 14
# Number of top sellers to return.
MOST_SOLD_LIMIT = 5

# Movement type that represents a sale in this schema.
SALE_MOVEMENT_TYPE = "SALE"

# Stock buckets for status classification
AVAILABLE_BUCKET = "AVAILABLE"


def _effective_threshold(product_threshold: int | None) -> int:
    """Return the effective low-stock threshold for a product.

    Uses the product's own threshold when set; falls back to the global default.
    This is the SINGLE low-stock rule shared by all endpoints and the desktop.
    """
    if product_threshold is not None and product_threshold > 0:
        return product_threshold
    return settings.default_low_stock_threshold


def _stock_status(quantity: int, threshold: int) -> str:
    """Classify a (store, product) pair's stock status.

    Returns 'out_of_stock', 'low_stock', or 'in_stock'.
    """
    if quantity <= 0:
        return "out_of_stock"
    if quantity < threshold:
        return "low_stock"
    return "in_stock"


# ---------------------------------------------------------------------------
# Index-friendly date-range helpers
#
# Postgres can't use an index on `occurred_at` when a query filters with
# `func.date(occurred_at) >= :d` — the expression hides the column.  The
# helpers below convert an inclusive [start, end] *date* window into an
# equivalent timestamp range [start 00:00 UTC, end+1 00:00 UTC).  All
# `occurred_at` values are stored as UTC timestamps, so the window covers
# exactly the same rows `func.date()` would have matched, while remaining
# sargable and index-friendly.
# ---------------------------------------------------------------------------


def _date_window(start: date, end: date) -> tuple[datetime, datetime]:
    """Return the [start, end+1) UTC datetime range for an inclusive date window."""
    return (
        datetime.combine(start, time.min, tzinfo=UTC),
        datetime.combine(end + timedelta(days=1), time.min, tzinfo=UTC),
    )


# ---------------------------------------------------------------------------
# Response schemas
# ---------------------------------------------------------------------------


class MostSoldProduct(BaseModel):
    product_id: str
    product_name: str
    sku: str
    units_sold: int


class LowStockProduct(BaseModel):
    product_id: str
    product_name: str
    sku: str
    unit: str
    quantity: int
    threshold: int
    # Added for per-store breakdown (backward compatible — optional fields)
    store_id: str | None = None
    store_code: str | None = None
    store_name: str | None = None
    status: str = "low_stock"  # 'low_stock' | 'out_of_stock'


class LowStockByStore(BaseModel):
    store_id: str
    store_code: str
    store_name: str
    low_stock_count: int
    out_of_stock_count: int


class CrossStoreSummary(BaseModel):
    products_in_multiple_stores: int
    stores_with_stock: int
    combined_quantity: int


class ReceiptSalesDay(BaseModel):
    date: str  # YYYY-MM-DD
    receipt_count: int
    items_sold: int
    avg_items_per_receipt: float


class DashboardMetricsResponse(BaseModel):
    total_products: int
    total_stock_units: int
    last_sync_at: datetime | None
    most_sold: list[MostSoldProduct]
    low_stock: list[LowStockProduct]
    cross_store: CrossStoreSummary
    receipt_linked_sales: list[ReceiptSalesDay]
    # New fields (backward compatible — have defaults)
    out_of_stock: list[LowStockProduct] = []
    low_stock_count: int = 0
    out_of_stock_count: int = 0
    low_stock_by_store: list[LowStockByStore] = []
    distinct_low_stock_products: int = 0
    distinct_out_of_stock_products: int = 0


# ---------------------------------------------------------------------------
# Phase 4 Analytics Response Schemas
# ---------------------------------------------------------------------------


class StockTrendPoint(BaseModel):
    date: str  # YYYY-MM-DD
    total_stock_units: int


class StockTrendResponse(BaseModel):
    data: list[StockTrendPoint]
    date_range: dict[str, str]  # {start, end}


class CategoryDistributionPoint(BaseModel):
    category: str
    count: int
    percentage: float


class CategoryDistributionResponse(BaseModel):
    data: list[CategoryDistributionPoint]
    total_products: int


class StockStatusCategoryRow(BaseModel):
    category: str
    in_stock: int
    low_stock: int
    out_of_stock: int
    total: int


class StockStatusByCategoryResponse(BaseModel):
    data: list[StockStatusCategoryRow]


class KPIDelta(BaseModel):
    metric: str
    current_value: int | float
    prior_value: int | float
    delta_absolute: int | float
    delta_percentage: float | None
    period_label: str


class KPIDeltasResponse(BaseModel):
    deltas: list[KPIDelta]
    current_period: dict[str, str]
    prior_period: dict[str, str]


class MostSoldExtendedProduct(BaseModel):
    product_id: str
    product_name: str
    sku: str
    category: str
    units_sold: int
    trend_direction: Literal["up", "down", "neutral"]
    trend_percentage: float | None


class MostSoldExtendedResponse(BaseModel):
    data: list[MostSoldExtendedProduct]
    period: dict[str, str]


class RecentActivityItem(BaseModel):
    id: str
    type: Literal[
        "stock_added",
        "stock_sold",
        "transfer_completed",
        "receipt_linked",
        "stock_removed",
        "adjustment",
        "damage",
        "return",
    ]
    product_id: str
    product_name: str
    sku: str
    store_id: str
    store_name: str
    quantity: int
    occurred_at: datetime
    reference_number: str | None = None


class RecentActivityResponse(BaseModel):
    data: list[RecentActivityItem]
    total: int


class MovementTypeSummary(BaseModel):
    movement_type: str
    count: int
    units: int


class OperationsSummaryResponse(BaseModel):
    """Stock-moving operation counts for the selected period (read-only)."""

    total_transactions: int
    total_units_moved: int
    by_type: list[MovementTypeSummary]
    returns_count: int
    returns_units: int
    damage_count: int
    damage_units: int


@router.get(
    "/metrics",
    response_model=DashboardMetricsResponse,
    summary="Aggregated dashboard KPI metrics",
)
async def dashboard_metrics(
    store_id: str | None = Query(
        default=None, description="Scope metrics to a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> DashboardMetricsResponse:
    """Aggregate the KPI tile data for the web dashboard (read-only).

    When ``store_id`` is provided every metric is scoped to that store's
    data; otherwise metrics aggregate across all stores (backward compatible).
    """
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID

    if store_id:
        # Verify the store belongs to the user's tenant
        store = await db.get(Store, store_id)
        if store is None or (
            store.tenant_id is not None and store.tenant_id != effective_tenant_id
        ):
            # For backwards compatibility with tests that don't set tenant_id, return empty metrics
            return DashboardMetricsResponse(
                total_products=0,
                total_stock_units=0,
                last_sync_at=None,
                most_sold=[],
                low_stock=[],
                cross_store=CrossStoreSummary(
                    products_in_multiple_stores=0,
                    stores_with_stock=0,
                    combined_quantity=0,
                ),
                receipt_linked_sales=[],
            )
        total_products = int(
            (
                await db.execute(
                    select(func.count(func.distinct(StockBalance.product_id))).where(
                        and_(
                            StockBalance.store_id == store_id,
                            StockBalance.stock_bucket == "AVAILABLE",
                        )
                    )
                )
            ).scalar_one()
            or 0
        )
    else:
        total_products = int(
            (
                await db.execute(
                    select(func.count(Product.id)).where(
                        (Product.tenant_id == effective_tenant_id) | (Product.tenant_id.is_(None))
                    )
                )
            ).scalar_one()
            or 0
        )

    stock_stmt = (
        select(
            func.coalesce(func.sum(StockBalance.quantity), 0),
            func.max(StockBalance.updated_at),
        )
        .select_from(StockBalance)
        .join(Store, StockBalance.store_id == Store.id)
        .where(StockBalance.stock_bucket == "AVAILABLE")
        .where((Store.tenant_id == effective_tenant_id) | (Store.tenant_id.is_(None)))
    )
    if store_id:
        stock_stmt = stock_stmt.where(StockBalance.store_id == store_id)
    total_stock_units, last_sync_at = (await db.execute(stock_stmt)).one()
    total_stock_units = int(total_stock_units or 0)

    # Most-sold products: sum |quantity_delta| for SALE lines.
    sale_stmt = (
        select(
            InventoryTransaction.product_id,
            func.sum(func.abs(InventoryTransaction.quantity_delta)).label("units_sold"),
        )
        .select_from(InventoryTransaction)
        .join(Store, InventoryTransaction.store_id == Store.id)
        .where(InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE)
        .where((Store.tenant_id == effective_tenant_id) | (Store.tenant_id.is_(None)))
        .group_by(InventoryTransaction.product_id)
        .order_by(func.sum(func.abs(InventoryTransaction.quantity_delta)).desc())
        .limit(MOST_SOLD_LIMIT)
    )
    if store_id:
        sale_stmt = sale_stmt.where(InventoryTransaction.store_id == store_id)
    sale_rows = (await db.execute(sale_stmt)).all()
    sale_product_ids = [r.product_id for r in sale_rows]
    sale_name_map: dict[str, tuple[str, str]] = {}
    if sale_product_ids:
        p_rows = (
            await db.execute(
                select(Product.id, Product.name, Product.sku).where(
                    Product.id.in_(sale_product_ids)
                )
            )
        ).all()
        sale_name_map = {prow.id: (prow.name, prow.sku) for prow in p_rows}

    most_sold: list[MostSoldProduct] = []
    for row in sale_rows:
        name, sku = sale_name_map.get(row.product_id, ("Unknown", "N/A"))
        most_sold.append(
            MostSoldProduct(
                product_id=row.product_id,
                product_name=name,
                sku=sku,
                units_sold=int(row.units_sold or 0),
            )
        )

    # Low-stock and out-of-stock alerts using the UNIFIED rule:
    #   effective_threshold = product.low_stock_threshold ?? DEFAULT_LOW_STOCK_THRESHOLD
    #   Per (store, product) pair:
    #     out_of_stock  if qty <= 0
    #     low_stock     if 0 < qty < threshold
    #   "Tracked" means: an AVAILABLE stock_balance row exists for that (store, product).
    #
    # This matches the desktop behaviour exactly (Rust search_products uses
    # `threshold.unwrap_or(5)` for the same classification).

    if store_id:
        # Scoped: one row per product that is tracked in this store.
        attn_stmt = (
            select(
                Product,
                StockBalance.quantity,
                Store.id.label("s_id"),
                Store.code.label("s_code"),
                Store.name.label("s_name"),
            )
            .join(
                StockBalance,
                and_(
                    StockBalance.product_id == Product.id,
                    StockBalance.stock_bucket == "AVAILABLE",
                    StockBalance.store_id == store_id,
                ),
            )
            .join(Store, Store.id == StockBalance.store_id)
            .order_by(StockBalance.quantity)
        )
    else:
        # All stores: one row per (store, product) pair.
        attn_stmt = (
            select(
                Product,
                StockBalance.quantity,
                Store.id.label("s_id"),
                Store.code.label("s_code"),
                Store.name.label("s_name"),
            )
            .join(
                StockBalance,
                and_(
                    StockBalance.product_id == Product.id,
                    StockBalance.stock_bucket == "AVAILABLE",
                ),
            )
            .join(Store, Store.id == StockBalance.store_id)
            .order_by(StockBalance.quantity)
        )

    attn_rows = (await db.execute(attn_stmt)).all()

    low_stock: list[LowStockProduct] = []
    out_of_stock: list[LowStockProduct] = []
    # For per-store breakdown
    store_counts: dict[str, dict[str, int]] = {}  # store_id → {low, out, code, name}
    seen_low_product_ids: set[str] = set()
    seen_out_product_ids: set[str] = set()

    for product, quantity, s_id, s_code, s_name in attn_rows:
        quantity = int(quantity or 0)
        threshold = _effective_threshold(product.low_stock_threshold)
        status = _stock_status(quantity, threshold)
        if status == "in_stock":
            continue

        item = LowStockProduct(
            product_id=product.id,
            product_name=product.name,
            sku=product.sku,
            unit=product.unit or "pcs",
            quantity=quantity,
            threshold=threshold,
            store_id=s_id,
            store_code=s_code,
            store_name=s_name,
            status=status,
        )

        if status == "low_stock":
            low_stock.append(item)
            seen_low_product_ids.add(product.id)
        else:
            out_of_stock.append(item)
            seen_out_product_ids.add(product.id)

        if s_id not in store_counts:
            store_counts[s_id] = {"low": 0, "out": 0, "code": s_code, "name": s_name}
        if status == "low_stock":
            store_counts[s_id]["low"] += 1
        else:
            store_counts[s_id]["out"] += 1

    low_stock.sort(key=lambda r: r.quantity - r.threshold)
    out_of_stock.sort(key=lambda r: r.quantity - r.threshold)

    low_stock_by_store: list[LowStockByStore] = [
        LowStockByStore(
            store_id=s_id,
            store_code=str(counts["code"]),
            store_name=str(counts["name"]),
            low_stock_count=counts["low"],
            out_of_stock_count=counts["out"],
        )
        for s_id, counts in store_counts.items()
    ]

    # Cross-store distribution: products present in more than one store.
    # Single-store scope has no cross-store dimension by definition.
    if store_id:
        has_stock_stmt = (
            select(StockBalance.store_id)
            .where(
                and_(
                    StockBalance.store_id == store_id,
                    StockBalance.stock_bucket == "AVAILABLE",
                    StockBalance.quantity > 0,
                )
            )
            .limit(1)
        )
        stores_with_stock = 1 if (await db.execute(has_stock_stmt)).first() else 0
        cross_store = CrossStoreSummary(
            products_in_multiple_stores=0,
            stores_with_stock=stores_with_stock,
            combined_quantity=total_stock_units,
        )
    else:
        store_count_stmt = (
            select(StockBalance.product_id, func.count(func.distinct(StockBalance.store_id)))
            .where(StockBalance.stock_bucket == "AVAILABLE")
            .group_by(StockBalance.product_id)
            .having(func.count(func.distinct(StockBalance.store_id)) > 1)
        )
        multi_rows = (await db.execute(store_count_stmt)).all()
        multi_ids = [r[0] for r in multi_rows]

        combined_quantity = 0
        if multi_ids:
            combined_stmt = (
                select(
                    Product.id,
                    func.coalesce(func.sum(StockBalance.quantity), 0),
                )
                .join(StockBalance, StockBalance.product_id == Product.id)
                .where(
                    and_(
                        Product.id.in_(multi_ids),
                        StockBalance.stock_bucket == "AVAILABLE",
                    )
                )
                .group_by(Product.id)
            )
            for row in (await db.execute(combined_stmt)).all():
                combined_quantity += int(row[1] or 0)

        store_totals_stmt = (
            select(Store.id)
            .outerjoin(StockBalance, StockBalance.store_id == Store.id)
            .where(
                and_(
                    StockBalance.stock_bucket == "AVAILABLE",
                    StockBalance.quantity > 0,
                )
            )
            .group_by(Store.id)
        )
        stores_with_stock = len((await db.execute(store_totals_stmt)).all())

        cross_store = CrossStoreSummary(
            products_in_multiple_stores=len(multi_ids),
            stores_with_stock=stores_with_stock,
            combined_quantity=combined_quantity,
        )

    # Receipt-linked sales volume per day (SALE lines with a reference number).
    since = datetime.now(UTC).date() - timedelta(days=RECEIPT_SALES_DAYS - 1)
    day_map: dict[str, dict[str, int]] = {}
    for offset in range(RECEIPT_SALES_DAYS):
        d = (since + timedelta(days=offset)).isoformat()
        day_map[d] = {"receipts": 0, "items": 0}

    since_start, _ = _date_window(since, since)
    receipt_stmt = (
        select(
            func.date(InventoryTransaction.occurred_at).label("sale_date"),
            InventoryTransaction.reference_number,
            func.count(InventoryTransaction.transaction_id).label("line_items"),
        )
        .where(
            and_(
                InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                InventoryTransaction.reference_number.is_not(None),
                InventoryTransaction.reference_number != "",
                InventoryTransaction.occurred_at >= since_start,
            )
        )
        .group_by("sale_date", InventoryTransaction.reference_number)
    )
    if store_id:
        receipt_stmt = receipt_stmt.where(InventoryTransaction.store_id == store_id)
    for row in (await db.execute(receipt_stmt)).all():
        d = row.sale_date
        if isinstance(d, (datetime, date)):
            d = d.isoformat()
        if d not in day_map:
            continue
        day_map[d]["items"] += int(row.line_items or 0)
        day_map[d]["receipts"] += 1

    receipt_linked_sales: list[ReceiptSalesDay] = []
    for d, counts in day_map.items():
        receipt_count = int(counts["receipts"])
        items = int(counts["items"])
        receipt_linked_sales.append(
            ReceiptSalesDay(
                date=d,
                receipt_count=receipt_count,
                items_sold=items,
                avg_items_per_receipt=round(items / receipt_count, 2) if receipt_count else 0.0,
            )
        )

    return DashboardMetricsResponse(
        total_products=total_products,
        total_stock_units=total_stock_units,
        last_sync_at=last_sync_at,
        most_sold=most_sold,
        low_stock=low_stock,
        cross_store=cross_store,
        receipt_linked_sales=receipt_linked_sales,
        out_of_stock=out_of_stock,
        low_stock_count=len(low_stock),
        out_of_stock_count=len(out_of_stock),
        low_stock_by_store=low_stock_by_store,
        distinct_low_stock_products=len(seen_low_product_ids),
        distinct_out_of_stock_products=len(seen_out_product_ids),
    )


# ---------------------------------------------------------------------------
# Phase 4 Analytics Endpoints
# ---------------------------------------------------------------------------


def _parse_date_range(
    start_date: str | None, end_date: str | None, default_days: int = 7
) -> tuple[date, date]:
    """Parse and validate date range params, defaulting to last N days."""
    today = datetime.now(UTC).date()
    if end_date:
        try:
            end = date.fromisoformat(end_date)
        except ValueError:
            end = today
    else:
        end = today

    if start_date:
        try:
            start = date.fromisoformat(start_date)
        except ValueError:
            start = end - timedelta(days=default_days - 1)
    else:
        start = end - timedelta(days=default_days - 1)

    if start > end:
        logging.getLogger(__name__).warning(
            "Date range inverted: start=%s > end=%s, swapping", start, end
        )
        start, end = end, start

    return start, end


def _prior_period(start: date, end: date) -> tuple[date, date]:
    """Calculate the prior period of equal length."""
    delta = end - start
    prior_end = start - timedelta(days=1)
    prior_start = prior_end - delta
    return prior_start, prior_end


@router.get(
    "/stock-trend",
    response_model=StockTrendResponse,
    summary="Daily total stock units time series",
)
async def stock_trend(
    start_date: str | None = Query(default=None, description="Start date YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="End date YYYY-MM-DD"),
    store_id: str | None = Query(
        default=None, description="Scope trend to a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> StockTrendResponse:
    """
    Return daily total AVAILABLE stock units across all stores for the date range.

    Computed as: starting AVAILABLE total at range start + cumulative net
    InventoryTransaction deltas (AVAILABLE bucket) per day.  This produces a
    correct running total rather than a snapshot of rows updated on that day.

    When ``store_id`` is provided both the starting total and the daily
    deltas are scoped to that store.
    """
    effective_tenant_id = _user.tenant_id or LEGACY_TENANT_ID
    start, end = _parse_date_range(start_date, end_date, default_days=7)

    # Starting total: current AVAILABLE stock across all stores.
    stock_stmt = (
        select(func.coalesce(func.sum(StockBalance.quantity), 0))
        .select_from(StockBalance)
        .join(Store, StockBalance.store_id == Store.id)
        .where(StockBalance.stock_bucket == AVAILABLE_BUCKET)
        .where((Store.tenant_id == effective_tenant_id) | (Store.tenant_id.is_(None)))
    )
    if store_id:
        stock_stmt = stock_stmt.where(StockBalance.store_id == store_id)
    start_total = int((await db.execute(stock_stmt)).scalar_one() or 0)

    # Generate all dates in range (zero-filled).
    date_map: dict[str, int] = {}
    current = start
    while current <= end:
        date_map[current.isoformat()] = 0
        current += timedelta(days=1)

    # Daily net deltas from AVAILABLE-bucket transactions in range.
    window_start, window_end = _date_window(start, end)
    delta_stmt = (
        select(
            func.date(InventoryTransaction.occurred_at).label("tx_date"),
            func.sum(InventoryTransaction.quantity_delta).label("net_delta"),
        )
        .select_from(InventoryTransaction)
        .join(Store, InventoryTransaction.store_id == Store.id)
        .where(
            and_(
                InventoryTransaction.stock_bucket == AVAILABLE_BUCKET,
                InventoryTransaction.occurred_at >= window_start,
                InventoryTransaction.occurred_at < window_end,
                (Store.tenant_id == effective_tenant_id) | (Store.tenant_id.is_(None)),
            )
        )
        .group_by("tx_date")
    )
    if store_id:
        delta_stmt = delta_stmt.where(InventoryTransaction.store_id == store_id)
    for row in (await db.execute(delta_stmt)).all():
        d = row.tx_date
        if isinstance(d, (datetime, date)):
            d = d.isoformat()
        if d in date_map:
            date_map[d] = int(row.net_delta or 0)

    # Build running total: start_total + cumulative delta per day.
    running = start_total
    cumulative: dict[str, int] = {}
    for d in sorted(date_map.keys()):
        running += date_map[d]
        cumulative[d] = running

    data = [
        StockTrendPoint(date=d, total_stock_units=max(0, cumulative[d]))
        for d in sorted(cumulative.keys())
    ]

    return StockTrendResponse(
        data=data, date_range={"start": start.isoformat(), "end": end.isoformat()}
    )


@router.get(
    "/category-distribution",
    response_model=CategoryDistributionResponse,
    summary="Product count distribution by category",
)
async def category_distribution(
    store_id: str | None = Query(
        default=None, description="Scope to products stocked in a single store"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> CategoryDistributionResponse:
    """
    Return product count per category with percentage breakdown.
    Only includes active products. When ``store_id`` is provided, only
    products with an AVAILABLE balance in that store are counted.
    """
    if store_id:
        stmt = (
            select(Product.category, func.count(func.distinct(Product.id)).label("count"))
            .join(
                StockBalance,
                and_(
                    StockBalance.product_id == Product.id,
                    StockBalance.stock_bucket == AVAILABLE_BUCKET,
                    StockBalance.store_id == store_id,
                ),
            )
            .where(
                Product.is_active.is_(True),
                Product.category.is_not(None),
            )
            .group_by(Product.category)
            .order_by(func.count(func.distinct(Product.id)).desc())
        )
    else:
        stmt = (
            select(Product.category, func.count(Product.id).label("count"))
            .where(
                Product.is_active.is_(True),
                Product.category.is_not(None),
            )
            .group_by(Product.category)
            .order_by(func.count(Product.id).desc())
        )
    result = await db.execute(stmt)
    rows = result.all()

    total = sum(r.count for r in rows)
    data = [
        CategoryDistributionPoint(
            category=r.category,
            count=r.count,
            percentage=round(r.count / total * 100, 1) if total else 0.0,
        )
        for r in rows
    ]

    return CategoryDistributionResponse(data=data, total_products=total)


@router.get(
    "/stock-status-by-category",
    response_model=StockStatusByCategoryResponse,
    summary="Per-category stock status: In Stock / Low Stock / Out of Stock",
)
async def stock_status_by_category(
    store_id: str | None = Query(default=None, description="Scope quantities to a single store"),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> StockStatusByCategoryResponse:
    """
    Return stacked bar data per category.
    Reuses the same low-stock threshold logic as the Low-Stock Alerts tile.
    When ``store_id`` is provided, quantities come from that store only and
    products never stocked there are excluded.
    """
    # Get all active products with their category, threshold, and total available quantity
    status_join = and_(
        StockBalance.product_id == Product.id,
        StockBalance.stock_bucket == AVAILABLE_BUCKET,
    )
    if store_id:
        status_join = and_(status_join, StockBalance.store_id == store_id)
    stmt = (
        select(
            Product.id,
            Product.category,
            Product.low_stock_threshold,
            func.coalesce(func.sum(StockBalance.quantity), 0).label("total_qty"),
        )
        .outerjoin(StockBalance, status_join)
        .where(
            Product.is_active.is_(True),
        )
        .group_by(Product.id, Product.category, Product.low_stock_threshold)
    )
    if store_id:
        stmt = stmt.where(StockBalance.product_id.is_not(None))
    result = await db.execute(stmt)
    rows = result.all()

    # Aggregate by category
    cat_map: dict[str, dict[str, int]] = {}
    for r in rows:
        cat = r.category or "Uncategorised"
        qty = int(r.total_qty) if r.total_qty is not None else 0
        threshold = r.low_stock_threshold  # noqa: F841

        if cat not in cat_map:
            cat_map[cat] = {"in_stock": 0, "low_stock": 0, "out_of_stock": 0}

        eff_threshold = _effective_threshold(r.low_stock_threshold)
        status = _stock_status(qty, eff_threshold)
        cat_map[cat][status] += 1

    data = [
        StockStatusCategoryRow(
            category=cat,
            in_stock=v["in_stock"],
            low_stock=v["low_stock"],
            out_of_stock=v["out_of_stock"],
            total=v["in_stock"] + v["low_stock"] + v["out_of_stock"],
        )
        for cat, v in sorted(
            cat_map.items(),
            key=lambda x: x[1]["in_stock"] + x[1]["low_stock"] + x[1]["out_of_stock"],
            reverse=True,
        )
    ]

    return StockStatusByCategoryResponse(data=data)


@router.get(
    "/kpi-deltas",
    response_model=KPIDeltasResponse,
    summary="Period-over-period deltas for KPI tiles",
)
async def kpi_deltas(
    start_date: str | None = Query(default=None, description="Start date YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="End date YYYY-MM-DD"),
    store_id: str | None = Query(
        default=None, description="Scope deltas to a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> KPIDeltasResponse:
    """
    Compute current vs prior period deltas for key metrics.
    Defaults to last 7 days vs the 7 days before that.
    When ``store_id`` is provided the snapshot and movement metrics are
    scoped to that store.
    """
    start, end = _parse_date_range(start_date, end_date, default_days=7)
    prior_start, prior_end = _prior_period(start, end)

    # Helper to compute metric for a given period
    async def _compute_metrics(period_start: date, period_end: date) -> dict[str, int | float]:
        # Total products: catalogue-wide, or products stocked in the store.
        if store_id:
            total_products = int(
                (
                    await db.execute(
                        select(func.count(func.distinct(StockBalance.product_id))).where(
                            and_(
                                StockBalance.store_id == store_id,
                                StockBalance.stock_bucket == AVAILABLE_BUCKET,
                            )
                        )
                    )
                ).scalar_one()
                or 0
            )
        else:
            total_products = int(
                (await db.execute(select(func.count(Product.id)))).scalar_one() or 0
            )

        # Total stock units (current snapshot, not period-dependent)
        stock_stmt = select(func.coalesce(func.sum(StockBalance.quantity), 0)).where(
            StockBalance.stock_bucket == AVAILABLE_BUCKET
        )
        if store_id:
            stock_stmt = stock_stmt.where(StockBalance.store_id == store_id)
        total_stock_units = int((await db.execute(stock_stmt)).scalar_one() or 0)

        # Most-sold units in period
        window_start, window_end = _date_window(period_start, period_end)
        sale_stmt = select(
            func.coalesce(func.sum(func.abs(InventoryTransaction.quantity_delta)), 0)
        ).where(
            and_(
                InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                InventoryTransaction.occurred_at >= window_start,
                InventoryTransaction.occurred_at < window_end,
            )
        )
        if store_id:
            sale_stmt = sale_stmt.where(InventoryTransaction.store_id == store_id)
        most_sold_units = int((await db.execute(sale_stmt)).scalar_one() or 0)

        # Receipt-linked sales in period
        receipt_stmt = select(
            func.count(func.distinct(InventoryTransaction.reference_number)).label("receipts"),
            func.coalesce(func.sum(func.abs(InventoryTransaction.quantity_delta)), 0).label(
                "items"
            ),
        ).where(
            and_(
                InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                InventoryTransaction.reference_number.is_not(None),
                InventoryTransaction.reference_number != "",
                InventoryTransaction.occurred_at >= window_start,
                InventoryTransaction.occurred_at < window_end,
            )
        )
        if store_id:
            receipt_stmt = receipt_stmt.where(InventoryTransaction.store_id == store_id)
        receipt_row = (await db.execute(receipt_stmt)).one()
        receipt_count = int(receipt_row.receipts or 0)
        receipt_items = int(receipt_row.items or 0)

        # Cross-store products in period (products that moved in multiple stores)
        cross_stmt = (
            select(func.count(func.distinct(InventoryTransaction.product_id)))
            .where(
                and_(
                    InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                    InventoryTransaction.occurred_at >= window_start,
                    InventoryTransaction.occurred_at < window_end,
                )
            )
            .group_by(InventoryTransaction.product_id)
            .having(func.count(func.distinct(InventoryTransaction.store_id)) > 1)
        )
        if store_id:
            cross_stmt = cross_stmt.where(InventoryTransaction.store_id == store_id)
        cross_count = len((await db.execute(cross_stmt)).all())

        return {
            "total_products": total_products,
            "total_stock_units": total_stock_units,
            "most_sold_units": most_sold_units,
            "receipt_count": receipt_count,
            "receipt_items": receipt_items,
            "cross_store_products": cross_count,
        }

    current = await _compute_metrics(start, end)
    prior = await _compute_metrics(prior_start, prior_end)

    deltas: list[KPIDelta] = []
    metric_configs = [
        ("Total Products", "total_products", "products", False),
        ("Total Stock Units", "total_stock_units", "units", False),
        ("Units Sold", "most_sold_units", "units", True),
        ("Receipts", "receipt_count", "receipts", True),
        ("Items Sold (Receipts)", "receipt_items", "items", True),
        ("Cross-Store Products", "cross_store_products", "products", True),
    ]

    for label, key, unit, is_rate in metric_configs:
        curr_val = current[key]
        prior_val = prior[key]
        delta_abs = curr_val - prior_val
        delta_pct = round((delta_abs / prior_val * 100), 1) if prior_val != 0 else None

        if is_rate and prior_val != 0:
            period_label = f"{delta_pct:+.1f}% vs prior period"
        else:
            period_label = f"{delta_abs:+d} {unit} vs prior period"

        deltas.append(
            KPIDelta(
                metric=label,
                current_value=curr_val,
                prior_value=prior_val,
                delta_absolute=delta_abs,
                delta_percentage=delta_pct,
                period_label=period_label,
            )
        )

    return KPIDeltasResponse(
        deltas=deltas,
        current_period={"start": start.isoformat(), "end": end.isoformat()},
        prior_period={"start": prior_start.isoformat(), "end": prior_end.isoformat()},
    )


@router.get(
    "/most-sold-extended",
    response_model=MostSoldExtendedResponse,
    summary="Most-sold products with period-over-period trends",
)
async def most_sold_extended(
    start_date: str | None = Query(default=None, description="Start date YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="End date YYYY-MM-DD"),
    limit: int = Query(default=10, ge=1, le=50, description="Number of products to return"),
    store_id: str | None = Query(
        default=None, description="Scope to sales in a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> MostSoldExtendedResponse:
    """
    Return top products by units sold in the current period with trend vs prior period.
    When ``store_id`` is provided only sales in that store count.
    """
    start, end = _parse_date_range(start_date, end_date, default_days=7)
    prior_start, prior_end = _prior_period(start, end)

    # Current period sales
    curr_start, curr_end = _date_window(start, end)
    curr_stmt = (
        select(
            InventoryTransaction.product_id,
            func.sum(func.abs(InventoryTransaction.quantity_delta)).label("units_sold"),
        )
        .where(
            and_(
                InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                InventoryTransaction.occurred_at >= curr_start,
                InventoryTransaction.occurred_at < curr_end,
            )
        )
        .group_by(InventoryTransaction.product_id)
        .order_by(func.sum(func.abs(InventoryTransaction.quantity_delta)).desc())
        .limit(limit)
    )
    if store_id:
        curr_stmt = curr_stmt.where(InventoryTransaction.store_id == store_id)
    curr_rows = (await db.execute(curr_stmt)).all()
    curr_product_ids = [r.product_id for r in curr_rows]
    curr_map = {r.product_id: int(r.units_sold or 0) for r in curr_rows}

    # Prior period sales for the same products
    prior_map: dict[str, int] = {}
    if curr_product_ids:
        p_start, p_end = _date_window(prior_start, prior_end)
        prior_stmt = (
            select(
                InventoryTransaction.product_id,
                func.sum(func.abs(InventoryTransaction.quantity_delta)).label("units_sold"),
            )
            .where(
                and_(
                    InventoryTransaction.movement_type == SALE_MOVEMENT_TYPE,
                    InventoryTransaction.product_id.in_(curr_product_ids),
                    InventoryTransaction.occurred_at >= p_start,
                    InventoryTransaction.occurred_at < p_end,
                )
            )
            .group_by(InventoryTransaction.product_id)
        )
        if store_id:
            prior_stmt = prior_stmt.where(InventoryTransaction.store_id == store_id)
        for row in (await db.execute(prior_stmt)).all():
            prior_map[row.product_id] = int(row.units_sold or 0)

    # Fetch product details
    product_map: dict[str, tuple[str, str, str]] = {}
    if curr_product_ids:
        p_rows = (
            await db.execute(
                select(Product.id, Product.name, Product.sku, Product.category).where(
                    Product.id.in_(curr_product_ids)
                )
            )
        ).all()
        product_map = {p.id: (p.name, p.sku, p.category) for p in p_rows}

    data: list[MostSoldExtendedProduct] = []
    for row in curr_rows:
        pid = row.product_id
        curr_sold = curr_map.get(pid, 0)
        prior_sold = prior_map.get(pid, 0)

        if prior_sold > 0:
            pct_change = round((curr_sold - prior_sold) / prior_sold * 100, 1)
            trend_dir: Literal["up", "down", "neutral"] = "up" if pct_change > 0 else "down"
        elif curr_sold > 0:
            pct_change = None
            trend_dir = "up"
        else:
            pct_change = None
            trend_dir = "neutral"

        name, sku, category = product_map.get(pid, ("Unknown", "N/A", "Uncategorized"))

        data.append(
            MostSoldExtendedProduct(
                product_id=pid,
                product_name=name,
                sku=sku,
                category=category,
                units_sold=curr_sold,
                trend_direction=trend_dir,
                trend_percentage=pct_change,
            )
        )

    return MostSoldExtendedResponse(
        data=data, period={"start": start.isoformat(), "end": end.isoformat()}
    )


@router.get(
    "/recent-activity",
    response_model=RecentActivityResponse,
    summary="Recent activity feed with color-coded types",
)
async def recent_activity(
    limit: int = Query(default=20, ge=1, le=100, description="Number of items to return"),
    store_id: str | None = Query(
        default=None, description="Scope feed to a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> RecentActivityResponse:
    """
    Return recent inventory activity with type classification for color coding.
    Types: stock_added, stock_sold, transfer_completed, receipt_linked, stock_removed, adjustment, damage, return
    When ``store_id`` is provided only that store's movements are returned.
    """
    stmt = (
        select(InventoryTransaction, Product, Store)
        .outerjoin(Product, InventoryTransaction.product_id == Product.id)
        .outerjoin(Store, InventoryTransaction.store_id == Store.id)
        .order_by(InventoryTransaction.occurred_at.desc())
        .limit(limit)
    )
    if store_id:
        stmt = stmt.where(InventoryTransaction.store_id == store_id)
    result = await db.execute(stmt)
    rows = result.all()

    def _classify_activity(tx: InventoryTransaction) -> str:
        mt = tx.movement_type.upper()
        if mt == "SALE":
            return "stock_sold" if tx.reference_number else "stock_removed"
        elif mt == "RECEIPT":
            return "stock_added"
        elif mt == "TRANSFER":
            return "transfer_completed"
        elif mt == "RETURN":
            return "return"
        elif mt == "DAMAGE":
            return "damage"
        elif mt == "ADJUSTMENT":
            return "adjustment"
        else:
            return "stock_added" if tx.quantity_delta > 0 else "stock_removed"

    data: list[RecentActivityItem] = []
    for tx, product, store in rows:
        # Skip rows where the join produced no product or store (orphaned tx)
        if product is None or store is None:
            continue
        data.append(
            RecentActivityItem(
                id=tx.transaction_id,
                type=_classify_activity(tx),
                product_id=product.id,
                product_name=product.name,
                sku=product.sku,
                store_id=store.id,
                store_name=store.name,
                quantity=abs(tx.quantity_delta),
                occurred_at=tx.occurred_at,
                reference_number=tx.reference_number,
            )
        )

    return RecentActivityResponse(data=data, total=len(data))


@router.get(
    "/operations-summary",
    response_model=OperationsSummaryResponse,
    summary="Stock-moving operation counts by movement type for a period",
)
async def operations_summary(
    start_date: str | None = Query(default=None, description="Start date YYYY-MM-DD"),
    end_date: str | None = Query(default=None, description="End date YYYY-MM-DD"),
    store_id: str | None = Query(
        default=None, description="Scope counts to a single store (store tabs)"
    ),
    db: AsyncSession = Depends(get_db),  # noqa: B008
    _user: User = Depends(get_current_user),  # noqa: B008
) -> OperationsSummaryResponse:
    """
    Count every stock-moving operation (sales, receipts, transfers,
    adjustments, returns, damage) in the selected date range, grouped by
    movement type.  Read-only aggregation over InventoryTransaction; units
    are the absolute quantity deltas so inflows and outflows both count.
    When ``store_id`` is provided only that store's operations count.
    """
    start, end = _parse_date_range(start_date, end_date, default_days=7)
    window_start, window_end = _date_window(start, end)

    stmt = (
        select(
            InventoryTransaction.movement_type,
            func.count(InventoryTransaction.transaction_id).label("count"),
            func.coalesce(func.sum(func.abs(InventoryTransaction.quantity_delta)), 0).label(
                "units"
            ),
        )
        .where(
            and_(
                InventoryTransaction.occurred_at >= window_start,
                InventoryTransaction.occurred_at < window_end,
            )
        )
        .group_by(InventoryTransaction.movement_type)
        .order_by(func.count(InventoryTransaction.transaction_id).desc())
    )
    if store_id:
        stmt = stmt.where(InventoryTransaction.store_id == store_id)
    rows = (await db.execute(stmt)).all()

    by_type: list[MovementTypeSummary] = []
    returns_count = returns_units = damage_count = damage_units = 0
    total_transactions = 0
    total_units_moved = 0

    for row in rows:
        mt = (row.movement_type or "UNKNOWN").upper()
        count = int(row.count or 0)
        units = int(row.units or 0)
        by_type.append(MovementTypeSummary(movement_type=mt, count=count, units=units))
        total_transactions += count
        total_units_moved += units
        if mt == "RETURN":
            returns_count += count
            returns_units += units
        elif mt == "DAMAGE":
            damage_count += count
            damage_units += units

    return OperationsSummaryResponse(
        total_transactions=total_transactions,
        total_units_moved=total_units_moved,
        by_type=by_type,
        returns_count=returns_count,
        returns_units=returns_units,
        damage_count=damage_count,
        damage_units=damage_units,
    )
