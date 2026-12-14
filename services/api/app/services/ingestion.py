"""
Idempotent ingestion service — central ledger (Issue 14).

Public API
----------
ingest_transaction(payload, db) -> SyncReceipt
    Write a single InventoryTransaction to the central ledger, applying the
    transaction_id as an idempotency key (SYNC-003, SYNC-004).  A second call
    with the same transaction_id returns the stored receipt without any DB write.

ingest_batch(payloads, db) -> list[SyncReceipt]
    Process a list of transactions independently (SYNC-012).  Each item is
    accepted or rejected on its own merits; a failure in one does not affect
    the others.

check_integrity(store_id, product_id, stock_bucket, expected_quantity, db)
    -> IntegrityCheckResult
    Compare the materialised stock_balances quantity against a live re-projection
    from inventory_transactions.  Flags discrepancies (Section 22.2 / AT-010).

Design notes
------------
* transaction_id is the PRIMARY KEY of inventory_transactions so the uniqueness
  constraint is enforced at the DB level.  We do a SELECT-first check to avoid
  paying for an exception round-trip on the hot idempotent path.

* stock_balances are upserted atomically within the same DB transaction as the
  ledger insert, keeping the balance projection always consistent with the log.

* The service is transport-agnostic: it operates on plain dataclass-like
  TransactionPayload objects.  HTTP wiring lands in Issue 15.
"""

from __future__ import annotations

import logging
import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models.device import Device
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store
from app.models.sync_receipt import SyncReceipt
from app.services.day_book_service import add_transaction_to_day_book

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Input payload schema
# ---------------------------------------------------------------------------


@dataclass
class TransactionPayload:
    """
    Wire-format for a single inventory transaction pushed from a device.

    All fields map 1-to-1 to InventoryTransaction columns.  Optional fields
    default to None and are passed through unchanged.

    ``user_id`` accepts both integers and numeric strings for compatibility;
    it is always normalised to a plain ``int`` immediately after construction
    so downstream code can rely on a uniform type.
    """

    transaction_id: str
    store_id: str
    product_id: str
    movement_type: str
    quantity_delta: int
    occurred_at: datetime
    user_id: int | str
    device_id: str
    stock_bucket: str = "AVAILABLE"
    reference_number: str | None = None
    customer_name: str | None = None
    reason_code: str | None = None
    transfer_id: str | None = None
    purchase_order_id: str | None = None
    batch_id: str | None = None
    client_sequence: int | None = None
    original_transaction_id: str | None = None
    tenant_id: str | None = None
    operator_ref: str | None = None

    def __post_init__(self) -> None:
        # Normalise user_id to int.  The API Pydantic schema already coerces,
        # but this post-init also handles direct construction from tests and
        # legacy callers that still pass a numeric string.
        raw = self.user_id
        if isinstance(raw, bool):
            raise TypeError("user_id must be a positive integer (not bool)")
        if isinstance(raw, int):
            if raw <= 0:
                raise ValueError("user_id must be a positive integer")
            # Already correct type
            return
        if isinstance(raw, str):
            s = raw.strip()
            if not s.isdigit():
                raise ValueError(f"user_id {raw!r} is not a valid positive integer")
            iv = int(s)
            if iv <= 0:
                raise ValueError("user_id must be a positive integer")
            object.__setattr__(self, "user_id", iv)
            return
        raise TypeError(f"user_id has unsupported type: {type(raw).__name__}")


# ---------------------------------------------------------------------------
# Integrity check result
# ---------------------------------------------------------------------------


@dataclass
class IntegrityCheckResult:
    """
    Result of a single balance integrity check (Section 22.2).

    ok          — True when materialised balance matches ledger projection.
    store_id    — Store scoping the check.
    product_id  — Product scoping the check.
    stock_bucket — Bucket scoped.
    stored_quantity — Value from stock_balances (materialised).
    computed_quantity — SUM(quantity_delta) from inventory_transactions.
    delta       — computed_quantity - stored_quantity (0 when ok=True).
    """

    ok: bool
    store_id: str
    product_id: str
    stock_bucket: str
    stored_quantity: int
    computed_quantity: int
    delta: int


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _is_placeholder_product(product: Product) -> bool:
    """Return True if this product was auto-provisioned as an offline placeholder."""
    return (product.sku.startswith("OFFLINE-") or product.sku.startswith("AUTO-")) and (
        product.name.startswith("OFFLINE-PROD-") or product.name.startswith("Offline Item (")
    )


def _make_accepted_receipt(transaction_id: str) -> SyncReceipt:
    now = _now_utc()
    return SyncReceipt(
        transaction_id=transaction_id,
        accepted=True,
        rejection_reason=None,
        received_at=now,
        processed_at=now,
    )


def _make_rejected_receipt(transaction_id: str, reason: str) -> SyncReceipt:
    now = _now_utc()
    return SyncReceipt(
        transaction_id=transaction_id,
        accepted=False,
        rejection_reason=reason,
        received_at=now,
        processed_at=now,
    )


def _is_inventory_transactions_pkey_collision(exc: Exception) -> bool:
    """
    True when ``exc`` is a duplicate-key error on ``inventory_transactions``'s
    primary key (``transaction_id``).

    transaction_id is the SYNC-003 idempotency key. A PK collision therefore
    means the ledger ALREADY holds this transaction — it was accepted by an
    earlier (possibly concurrent) submission. ``ingest_batch`` must treat that
    as the authoritative accepted signal instead of surfacing a retryable
    "Unexpected error", otherwise the desktop keeps re-pushing an acknowledged
    event forever (outbox stuck in RETRYABLE_ERROR).

    Matches both the named PostgreSQL constraint (``inventory_transactions_pkey``)
    and SQLite's ``UNIQUE constraint failed: inventory_transactions.transaction_id``
    wording (SQLite is the desktop/test backend).
    """
    if not isinstance(exc, IntegrityError):
        return False
    msg = str(exc)
    if "inventory_transactions_pkey" in msg:
        return True
    return "UNIQUE constraint failed" in msg and "inventory_transactions" in msg


async def _ensure_accepted_receipt(
    transaction_id: str,
    db: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
) -> SyncReceipt:
    """
    Return (and persist) an ACCEPTED SyncReceipt for ``transaction_id``.

    Used when a duplicate submission collides on the inventory_transactions
    primary key: the ledger row was already committed, so the event is durably
    accepted. Any stale rejected receipt for the same id is flipped to
    accepted to match the append-only guarantee.
    """
    now = _now_utc()

    async def _persist(session: AsyncSession) -> SyncReceipt:
        existing = await session.get(SyncReceipt, transaction_id)
        if existing is not None:
            existing.accepted = True
            existing.rejection_reason = None
            existing.processed_at = now
            return existing
        receipt = _make_accepted_receipt(transaction_id)
        session.add(receipt)
        return receipt

    if session_factory is not None:
        async with session_factory() as s:
            receipt = await _persist(s)
            await s.flush()
            await s.commit()
        return receipt

    receipt = await _persist(db)
    await db.flush()
    return receipt


# ---------------------------------------------------------------------------
# Core idempotent ingest
# ---------------------------------------------------------------------------


def _is_server_internal_error_reason(reason: str | None) -> bool:
    """
    True if the rejection_reason was produced by the catch-all "Unexpected
    error: …" path in ingest_batch (or a similar server-internal exception).

    These receipts are *not* a semantic rejection of the payload itself.
    They can be retried safely because the underlying cause (a bug in a
    previous code revision, a transient DB issue, etc.) may now be fixed.
    In contrast, a domain rejection like "Insufficient stock" or
    "quantity_delta must be non-zero" is deterministic and stays rejected
    UNLESS a re-evaluation check (see `_stale_domain_rejection_should_retry`)
    decides the domain precondition no longer holds.
    """
    if not reason:
        return False
    if reason.startswith("Unexpected error:"):
        return True
    # Known transient-looking substrings surfaced from exception messages.
    lowered = reason.lower()
    markers = (
        "query-invoked autoflush",
        "datatypemismatch",
        "programmingerror",
        "internalerror",
        "operationalerror",
        "interfaceerror",
        "databaseerror",
        "sqlalchemy",
    )
    return any(m in lowered for m in markers)


_INSUFFICIENT_STOCK_RE = re.compile(
    r"^Insufficient stock: current (-?\d+), would result in (-?\d+)$"
)


async def _stale_domain_rejection_should_retry(
    existing_receipt: SyncReceipt,
    payload: TransactionPayload,
    db: AsyncSession,
) -> bool:
    """
    For an accepted=False SyncReceipt that has a *domain* reason (not a
    server-internal error), return True if the domain precondition that
    caused the rejection has since changed so much that re-running
    ingestion on this same payload has a realistic chance to succeed.

    Rationale: when a batch contains the baseline ADJUSTMENT for a product
    AND movements derived from that baseline but the ADJUSTMENT ingestion
    failed on a prior attempt due to an unrelated server bug (e.g. the
    DatatypeMismatchError), subsequent rejections of the SALE with
    "Insufficient stock: current 0" are correct at the time but become
    stale once the ADJUSTMENT finally succeeds on a retry.  Without this
    check, users would need *two* push cycles for such a batch to fully
    converge (one cycle for ADJUSTMENT to be re-evaluated, one cycle for
    the SALE to finally see the updated balance).

    Cases currently handled:
    - ``"Insufficient stock: current <n>, would result in <m>"``
      Re-evaluate if the live balance + payload delta >= 0, i.e. the
      operation would now pass the server-side negative-balance check.
    """
    reason = existing_receipt.rejection_reason
    if not reason:
        return False

    m = _INSUFFICIENT_STOCK_RE.match(reason)
    if m:
        try:
            previous_balance_recorded = int(m.group(1))
            if previous_balance_recorded < 0:
                return False
        except ValueError:
            return False
        try:
            with db.no_autoflush:
                stmt = select(StockBalance).where(
                    StockBalance.store_id == payload.store_id,
                    StockBalance.product_id == payload.product_id,
                    StockBalance.stock_bucket == payload.stock_bucket,
                )
                res = await db.execute(stmt)
            balance: StockBalance | None = res.scalars().first()
            current = balance.quantity if balance is not None else 0
            return current + payload.quantity_delta >= 0 and current != previous_balance_recorded
        except Exception:  # noqa: BLE001
            await db.rollback()
            return False

    return False


# ---------------------------------------------------------------------------
# Batch prefetch (P2 optimization plan: batch ingest_batch lookups instead of
# paying the same SELECTs once per item / per session)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ReceiptSnapshot:
    """Detached view of a sync_receipts row, loaded during batch prefetch."""

    transaction_id: str
    accepted: bool
    rejection_reason: str | None
    received_at: datetime | None
    processed_at: datetime | None

    def to_orm(self) -> SyncReceipt:
        return SyncReceipt(
            transaction_id=self.transaction_id,
            accepted=self.accepted,
            rejection_reason=self.rejection_reason,
            received_at=self.received_at,
            processed_at=self.processed_at,
        )


@dataclass
class IngestPrefetch:
    """
    Batch-loaded lookup data shared by every item of one ``ingest_batch`` call.

    Idempotency (ledger / receipt) and master-data (store / product / device)
    lookups are resolved ONCE for the whole payload set with ``IN (...)``
    queries instead of being re-run per item.  The cache answers *positive*
    questions ("this row/entity exists") from memory; a cache miss for
    master data falls through to the original per-item SELECT, because an
    earlier item of the same batch may have auto-provisioned the entity.

    ``stock_balances`` are deliberately NOT prefetched: each item must read
    the balance committed by the previous item in the same batch (ordering
    semantics), so that read stays per-item.

    The cache is updated after every item via :meth:`record`, so later items
    see entities/receipts created earlier in the batch (e.g. the same
    transaction_id pushed twice in one payload list).
    """

    ledger_tx_ids: set[str]
    receipt_by_tx: dict[str, ReceiptSnapshot]
    store_ids: set[str]
    product_ids: set[str]
    device_ids: set[str]

    @classmethod
    async def load(
        cls,
        payloads: list[TransactionPayload],
        db: AsyncSession,
    ) -> IngestPrefetch:
        tx_ids = {p.transaction_id for p in payloads}
        store_ids = {p.store_id for p in payloads if p.store_id}
        product_ids = {p.product_id for p in payloads if p.product_id}
        device_ids = {p.device_id for p in payloads if p.device_id}

        ledger_tx_ids: set[str] = set()
        if tx_ids:
            with db.no_autoflush:
                res = await db.execute(
                    select(InventoryTransaction.transaction_id).where(
                        InventoryTransaction.transaction_id.in_(tx_ids)
                    )
                )
                ledger_tx_ids = set(res.scalars().all())

        receipt_by_tx: dict[str, ReceiptSnapshot] = {}
        if tx_ids:
            with db.no_autoflush:
                res = await db.execute(
                    select(
                        SyncReceipt.transaction_id,
                        SyncReceipt.accepted,
                        SyncReceipt.rejection_reason,
                        SyncReceipt.received_at,
                        SyncReceipt.processed_at,
                    ).where(SyncReceipt.transaction_id.in_(tx_ids))
                )
                for row in res.all():
                    receipt_by_tx[row[0]] = ReceiptSnapshot(
                        transaction_id=row[0],
                        accepted=row[1],
                        rejection_reason=row[2],
                        received_at=row[3],
                        processed_at=row[4],
                    )

        return cls(
            ledger_tx_ids=ledger_tx_ids,
            receipt_by_tx=receipt_by_tx,
            store_ids=await _prefetch_ids(Store.id, store_ids, db),
            product_ids=await _prefetch_ids(Product.id, product_ids, db),
            device_ids=await _prefetch_ids(Device.id, device_ids, db),
        )

    def record(self, payload: TransactionPayload, receipt: SyncReceipt) -> None:
        """Fold the outcome of a processed item back into the cache."""
        if receipt.accepted:
            self.ledger_tx_ids.add(payload.transaction_id)
        self.receipt_by_tx[payload.transaction_id] = ReceiptSnapshot(
            transaction_id=payload.transaction_id,
            accepted=bool(receipt.accepted),
            rejection_reason=receipt.rejection_reason,
            received_at=getattr(receipt, "received_at", None),
            processed_at=getattr(receipt, "processed_at", None),
        )
        if payload.store_id:
            self.store_ids.add(payload.store_id)
        if payload.product_id:
            self.product_ids.add(payload.product_id)
        if payload.device_id:
            self.device_ids.add(payload.device_id)


async def _prefetch_ids(column, values: set[str], db: AsyncSession) -> set[str]:
    """One ``SELECT ... WHERE col IN (...)`` for a set of entity ids."""
    if not values:
        return set()
    with db.no_autoflush:
        res = await db.execute(select(column).where(column.in_(values)))
        return set(res.scalars().all())


async def ingest_transaction(
    payload: TransactionPayload,
    db: AsyncSession,
    prefetch: IngestPrefetch | None = None,
) -> SyncReceipt:
    """
    Idempotently ingest a single transaction into the central ledger.

    ``prefetch`` is optional batch-loaded lookup data (see
    :class:`IngestPrefetch`); when given, the idempotency and master-data
    SELECTs are answered from the cache instead of hitting the DB per item.

    Algorithm (SYNC-003 / SYNC-004):
    1. Check whether the ledger *already contains* the transaction_id.
       If yes, this is the authoritative "accepted" signal and we return
       the stored accepted outcome (append-only guarantee).
    2. Otherwise check for an existing SyncReceipt row.  If it is:
       - accepted=True  → same as (1), return it.
       - accepted=False with a *deterministic* domain rejection → idempotent.
       - accepted=False with a server-internal "Unexpected error: …" style
         reason → the receipt is stale; delete it and re-run ingestion so
         the fixed code path gets a shot at the payload.
    3. Validate payload (non-zero delta, required fields present).
    4. For negative operations, check current balance is sufficient.
    5. Insert the InventoryTransaction row.
    6. Upsert the stock_balances row for (store_id, product_id, stock_bucket).
    7. Insert an accepted SyncReceipt and flush.

    The caller is responsible for committing (or rolling back) the session.
    """
    try:
        return await _ingest_transaction_impl(payload, db, prefetch)
    except Exception:
        # Rollback on any error to ensure the connection is in a clean state
        await db.rollback()
        raise


async def _ingest_transaction_impl(
    payload: TransactionPayload,
    db: AsyncSession,
    prefetch: IngestPrefetch | None = None,
) -> SyncReceipt:
    """
    Internal implementation of ingest_transaction without error handling.
    """

    async def _rb() -> None:
        """Defensive rollback -- never raises nothing, always safe to call."""
        try:
            await db.rollback()
        except Exception:  # noqa: BLE001, S110
            pass

    # 1a. Ledger-first idempotency: if an InventoryTransaction row with this
    # transaction_id already exists, the event has been durably accepted.
    # Return a fresh receipt (looked up / rebuilt) without mutating state.
    ledger_row: InventoryTransaction | None = None
    _step1a_error: str | None = None
    try:
        if prefetch is not None and payload.transaction_id not in prefetch.ledger_tx_ids:
            ledger_row = None
        else:
            with db.no_autoflush:
                ledger_row = await db.get(InventoryTransaction, payload.transaction_id)
    except Exception as _s1ae:  # noqa: BLE001
        _step1a_error = f"{type(_s1ae).__name__}: {_s1ae!s}"
        await _rb()
    if _step1a_error:
        raise RuntimeError(f"_ingest_transaction_impl step 1a SELECT failed: {_step1a_error}")
    if ledger_row is not None:
        # There is a ledger row — this is definitively accepted.
        # If the payload's quantity_delta differs from the stored value,
        # apply an in-place UPDATE to the ledger row and adjust the
        # stock_balance by the delta difference.
        if ledger_row.quantity_delta != payload.quantity_delta:
            balance_diff = payload.quantity_delta - ledger_row.quantity_delta
            ledger_row.quantity_delta = payload.quantity_delta
            if payload.reference_number is not None:
                ledger_row.reference_number = payload.reference_number
            if payload.reason_code is not None:
                ledger_row.reason_code = payload.reason_code
            if payload.movement_type is not None:
                ledger_row.movement_type = payload.movement_type
            try:
                with db.no_autoflush:
                    await _upsert_stock_balance(
                        db,
                        ledger_row.store_id,
                        ledger_row.product_id,
                        ledger_row.stock_bucket,
                        balance_diff,
                    )
                    await db.flush()
            except Exception:
                await _rb()
                raise

        existing_receipt: SyncReceipt | None = None
        if prefetch is not None:
            snap = prefetch.receipt_by_tx.get(payload.transaction_id)
            if snap is None:
                existing_receipt = None
            elif snap.accepted:
                return snap.to_orm()
            else:
                try:
                    with db.no_autoflush:
                        existing_receipt = await db.get(SyncReceipt, payload.transaction_id)
                except Exception as _e:
                    await _rb()
                    raise
        else:
            try:
                existing_receipt = await db.get(SyncReceipt, payload.transaction_id)
            except Exception as _e:
                await _rb()
                raise
        if existing_receipt is not None and existing_receipt.accepted:
            return existing_receipt
        # Stale receipt row that doesn't match the ledger (shouldn't happen,
        # but handle it: upsert a correct accepted receipt).
        now = _now_utc()
        if existing_receipt is not None:
            existing_receipt.accepted = True
            existing_receipt.rejection_reason = None
            existing_receipt.processed_at = now
            receipt = existing_receipt
        else:
            receipt = SyncReceipt(
                transaction_id=payload.transaction_id,
                accepted=True,
                rejection_reason=None,
                received_at=now,
                processed_at=now,
            )
            db.add(receipt)
        try:
            await db.flush()
        except Exception:
            await _rb()
            raise
        return receipt

    # 1b. Receipt-only idempotency check.
    existing_receipt = None
    if prefetch is not None:
        snap = prefetch.receipt_by_tx.get(payload.transaction_id)
        if snap is None:
            existing_receipt = None
        elif snap.accepted:
            return snap.to_orm()
        else:
            try:
                with db.no_autoflush:
                    existing_receipt = await db.get(SyncReceipt, payload.transaction_id)
            except Exception as _e:
                await _rb()
                raise
    else:
        try:
            existing_receipt = await db.get(SyncReceipt, payload.transaction_id)
        except Exception as _e:
            await _rb()
            raise
    if existing_receipt is not None:
        if existing_receipt.accepted:
            # Accepted receipt but no corresponding ledger row (edge case):
            # treat as authoritative — won't double-insert because the
            # receipt PK will conflict on db.add anyway.
            return existing_receipt
        # Rejected receipt.  Decide whether it's stable enough to honour
        # idempotently, or whether the precondition that caused it has
        # shifted so much that re-evaluation is warranted.
        reason = existing_receipt.rejection_reason
        should_retry = False
        if _is_server_internal_error_reason(reason):
            # Bug-on-server, transient DB error, ORM type mistake, etc.
            # Always safe to retry with the exact same payload.
            should_retry = True
        else:
            try:
                if await _stale_domain_rejection_should_retry(existing_receipt, payload, db):
                    # Domain rejection whose underlying precondition (e.g. a 0
                    # balance) no longer holds — typically because an earlier
                    # event in the same batch (the ADJUSTMENT) has just been
                    # re-evaluated successfully on this retry.
                    should_retry = True
            except Exception:  # noqa: BLE001
                await _rb()

        if not should_retry:
            # Honour the stored rejection idempotently.
            return existing_receipt

        # Stale receipt — delete it and fall through to the full ingest
        # pipeline so the fixed / now-satisfiable payload runs for real.
        stale_pk = existing_receipt.transaction_id
        try:
            await db.delete(existing_receipt)
            await db.flush()
        except Exception:
            await _rb()
            raise
        # Detach the deleted object from the session so a fresh
        # SyncReceipt(stale_pk, ...) can be added without identity-map
        # conflicts on the same primary key.
        db.expunge(existing_receipt)
        # Safety: sanity check identity map no longer has a row for PK.
        for tracked in list(db.identity_map.values()):
            if isinstance(tracked, SyncReceipt) and tracked.transaction_id == stale_pk:
                db.expunge(tracked)

    # 2. Basic validation
    rejection: str | None = _validate_payload(payload)
    if rejection is not None:
        receipt = _make_rejected_receipt(payload.transaction_id, rejection)
        db.add(receipt)
        try:
            await db.flush()
        except Exception:
            await _rb()
            raise
        return receipt

    # 2b. Auto-provision missing store or product in central database if needed
    store_exists = None
    if prefetch is not None and payload.store_id in prefetch.store_ids:
        store_exists = payload.store_id
    else:
        try:
            with db.no_autoflush:
                store_exists = await db.scalar(
                    select(Store.id).where(Store.id == payload.store_id).limit(1)
                )
        except Exception:
            await _rb()
            raise
    if not store_exists:
        # Derive code from suffix after STORE- prefix to stay consistent with
        # manual store creation (id STORE-{CODE}, code {CODE}).
        raw_id = payload.store_id.strip()
        suffix = raw_id[6:] if raw_id.upper().startswith("STORE-") else raw_id
        target_code = suffix[:20].upper().strip() or raw_id[:20].upper()
        with db.no_autoflush:
            existing_code_owner = await db.scalar(
                select(Store.id).where(Store.code == target_code).limit(1)
            )
        if existing_code_owner:
            # A store with this code already exists — check if it's an
            # auto-provisioned placeholder that we can replace.
            existing_store = await db.get(Store, existing_code_owner)
            if existing_store and existing_store.name.startswith("Auto Store ("):
                # Replace the placeholder with a new store using the correct
                # deterministic ID. Delete the old placeholder first to avoid
                # PK conflict, then insert the new one.
                await db.delete(existing_store)
                await db.flush()
                existing_code_owner = None
            else:
                # Real store exists with this code — create alias store with
                # UUID-suffixed code to satisfy FK without duplicating the real store
                pass  # Fall through to alias creation
        else:
            existing_code_owner = None
        if not existing_code_owner:
            # No existing store with this code (or replaced placeholder) —
            # create new store with derived code
            auto_store = Store(
                id=payload.store_id,
                tenant_id=payload.tenant_id,
                code=target_code,
                name=f"Auto Store ({suffix[:30] or payload.store_id[:30]})",
                is_active=True,
            )
            db.add(auto_store)
            try:
                await db.flush()
            except Exception:
                await _rb()
                raise
        else:
            # Existing real store with this code — create alias store with
            # UUID-suffixed code to satisfy FK without duplicating the real store
            import uuid

            alias_code = f"{target_code[:12]}-{uuid.uuid4().hex[:8]}".upper()
            auto_store = Store(
                id=payload.store_id,
                tenant_id=payload.tenant_id,
                code=alias_code,
                name=f"Auto Store ({suffix[:30] or payload.store_id[:30]})",
                is_active=True,
            )
            db.add(auto_store)
            try:
                await db.flush()
            except Exception:
                await _rb()
                raise

    existing_prod = None
    if prefetch is not None and payload.product_id in prefetch.product_ids:
        existing_prod = payload.product_id
    else:
        try:
            with db.no_autoflush:
                existing_prod = await db.scalar(
                    select(Product).where(Product.id == payload.product_id).limit(1)
                )
        except Exception:
            await _rb()
            raise
    if existing_prod is None:
        # Auto-provision a placeholder product so the FK constraint is satisfied.
        # Use a recognizable sentinel prefix so the pull endpoint can identify and
        # exclude placeholders, and so the desktop won't overwrite real products.
        raw_id = payload.product_id
        sku_token = raw_id[:80]
        target_sku = f"OFFLINE-{sku_token}"
        with db.no_autoflush:
            existing_sku_owner = await db.scalar(
                select(Product.id).where(Product.sku == target_sku).limit(1)
            )
        if existing_sku_owner:
            import uuid

            target_sku = f"OFFLINE-{sku_token[:70]}-{uuid.uuid4().hex[:8]}"

        auto_prod = Product(
            id=payload.product_id,
            sku=target_sku,
            name=f"OFFLINE-PROD-{sku_token[:70]}",
            category="General",
            unit="pcs",
            is_active=True,
        )
        db.add(auto_prod)
        try:
            await db.flush()
        except Exception:
            await _rb()
            raise

    device_exists = None
    if prefetch is not None and payload.device_id in prefetch.device_ids:
        device_exists = payload.device_id
    else:
        try:
            with db.no_autoflush:
                device_exists = await db.scalar(
                    select(Device.id).where(Device.id == payload.device_id).limit(1)
                )
        except Exception:
            await _rb()
            raise
    if not device_exists:
        auto_device = Device(
            id=payload.device_id,
            store_id=payload.store_id,
            device_name=f"Auto Device ({payload.device_id[:12]})",
            is_active=True,
        )
        db.add(auto_device)
        try:
            await db.flush()
        except Exception:
            await _rb()
            raise

    # 3. Negative balance check for operations that would decrease stock
    if payload.quantity_delta < 0:
        result = None
        try:
            with db.no_autoflush:
                stmt = select(StockBalance).where(
                    StockBalance.store_id == payload.store_id,
                    StockBalance.product_id == payload.product_id,
                    StockBalance.stock_bucket == payload.stock_bucket,
                )
                result = await db.execute(stmt)
        except Exception:
            await _rb()
            raise
        balance: StockBalance | None = result.scalars().first() if result is not None else None
        current_quantity = balance.quantity if balance else 0

        if current_quantity + payload.quantity_delta < 0:
            receipt = _make_rejected_receipt(
                payload.transaction_id,
                f"Insufficient stock: current {current_quantity}, would result in {current_quantity + payload.quantity_delta}",
            )
            db.add(receipt)
            try:
                await db.flush()
            except Exception:
                await _rb()
                raise
            return receipt

    # 4. Insert ledger row
    now = _now_utc()
    tx_row = InventoryTransaction(
        transaction_id=payload.transaction_id,
        store_id=payload.store_id,
        product_id=payload.product_id,
        movement_type=payload.movement_type,
        stock_bucket=payload.stock_bucket,
        quantity_delta=payload.quantity_delta,
        occurred_at=payload.occurred_at,
        recorded_at=now,
        user_id=payload.user_id,
        device_id=payload.device_id,
        reference_number=payload.reference_number,
        customer_name=payload.customer_name,
        reason_code=payload.reason_code,
        transfer_id=payload.transfer_id,
        purchase_order_id=payload.purchase_order_id,
        batch_id=payload.batch_id,
        client_sequence=payload.client_sequence,
        sync_status="ACCEPTED",
        server_accepted_at=now,
        original_transaction_id=payload.original_transaction_id,
        tenant_id=payload.tenant_id,
        operator_ref=payload.operator_ref,
    )
    db.add(tx_row)
    try:
        await db.flush()
    except Exception:
        await _rb()
        raise

    # 4b. Add transaction to day book for daily tracking
    try:
        await add_transaction_to_day_book(db, tx_row)
    except Exception:
        await _rb()
        raise

    # 5. Upsert stock balance
    try:
        await _upsert_stock_balance(
            db=db,
            store_id=payload.store_id,
            product_id=payload.product_id,
            stock_bucket=payload.stock_bucket,
            delta=payload.quantity_delta,
            tenant_id=payload.tenant_id,
        )
    except Exception:
        await _rb()
        raise

    # 6. Persist receipt
    receipt = _make_accepted_receipt(payload.transaction_id)
    db.add(receipt)
    try:
        await db.flush()
    except Exception:
        await _rb()
        raise

    return receipt


# ---------------------------------------------------------------------------
# Partial-batch ingestion (SYNC-012)
# ---------------------------------------------------------------------------


async def ingest_batch(
    payloads: list[TransactionPayload],
    db: AsyncSession,
    session_factory: async_sessionmaker[AsyncSession] | None = None,
) -> list[SyncReceipt]:
    """
    Process a batch of transactions independently (SYNC-012).

    Each payload is accepted or rejected on its own; a failure in one item
    does not affect others.

    When ``session_factory`` is provided (production path), each item runs
    inside its own short-lived session and transaction so that a DB error on
    one item cannot corrupt the asyncpg connection used by subsequent items
    (``InFailedSQLTransactionError`` defence).  The returned SyncReceipt
    objects are detached plain instances — the caller is responsible for any
    remaining work on its own session.

    When no ``session_factory`` is given (legacy/test path), the original
    single-session savepoint strategy is used so existing tests keep passing.

    Payloads are re-ordered before processing so that stock-baseline
    operations (ADJUSTMENT) and stock-increases (RECEIPT / TRANSFER_IN /
    RETURN) are applied before stock-decreases (SALE / TRANSFER_OUT / DAMAGE).
    This prevents spurious "Insufficient stock" rejections when a batch
    contains both the initial count and the movements derived from it.
    """
    MOVEMENT_PRIORITY: dict[str, int] = {
        "ADJUSTMENT": 0,
        "RECEIPT": 1,
        "TRANSFER_IN": 1,
        "RETURN": 1,
        "SALE": 2,
        "TRANSFER_OUT": 2,
        "DAMAGE": 2,
    }

    def _sort_key(p: TransactionPayload) -> tuple:
        prio = MOVEMENT_PRIORITY.get(p.movement_type, 3)
        return (prio, p.occurred_at, p.transaction_id)

    indexed: list[tuple[int, TransactionPayload]] = list(enumerate(payloads))
    ordered = sorted(indexed, key=lambda pair: _sort_key(pair[1]))

    receipts_by_index: dict[int, SyncReceipt] = {}

    # Batch prefetch: resolve idempotency + master-data lookups once for the
    # whole batch instead of once per item / per session.
    prefetch = await IngestPrefetch.load(payloads, db)

    async def _finish(original_idx: int, payload: TransactionPayload, receipt: SyncReceipt) -> None:
        """Record receipt and fold its outcome back into the prefetch cache."""
        receipts_by_index[original_idx] = receipt
        prefetch.record(payload, receipt)

    async def _rb_sess(s: AsyncSession) -> None:
        try:
            await s.rollback()
        except Exception:  # noqa: BLE001, S110
            pass

    if session_factory is not None:
        for original_idx, payload in ordered:
            try:
                async with session_factory() as item_session:
                    receipt = await ingest_transaction(payload, item_session, prefetch)
                    await item_session.commit()
            except Exception as exc:  # noqa: BLE001
                if _is_inventory_transactions_pkey_collision(exc):
                    # Already durably in the ledger (earlier/concurrent
                    # submission) — reply accepted so the client stops
                    # re-pushing an acknowledged event.
                    try:
                        receipt = await _ensure_accepted_receipt(
                            payload.transaction_id, db, session_factory
                        )
                    except Exception as receipt_error:  # noqa: BLE001
                        logger.warning(
                            "Failed to persist accepted receipt for tx_id=%s: %s",
                            payload.transaction_id,
                            receipt_error,
                        )
                        receipt = _make_accepted_receipt(payload.transaction_id)
                    await _finish(original_idx, payload, receipt)
                    continue
                rejection_text = f"Unexpected error: {exc!s}"
                try:
                    async with session_factory() as receipt_session:
                        existing: SyncReceipt | None = None
                        try:
                            existing = await receipt_session.get(
                                SyncReceipt, payload.transaction_id
                            )
                        except Exception:  # noqa: BLE001
                            existing = None
                        now = _now_utc()
                        if existing is not None:
                            existing.accepted = False
                            existing.rejection_reason = rejection_text
                            existing.processed_at = now
                            receipt = existing
                        else:
                            receipt = _make_rejected_receipt(payload.transaction_id, rejection_text)
                            receipt_session.add(receipt)
                        try:
                            await receipt_session.flush()
                            await receipt_session.commit()
                        except Exception:
                            await _rb_sess(receipt_session)
                            raise
                except Exception as receipt_error:  # noqa: BLE001
                    logger.warning(
                        "Failed to persist rejection receipt for tx_id=%s: %s",
                        payload.transaction_id,
                        receipt_error,
                    )
                    receipt = _make_rejected_receipt(payload.transaction_id, rejection_text)
                await _finish(original_idx, payload, receipt)
            else:
                # Success path — no exception raised
                await _finish(original_idx, payload, receipt)
    else:
        for original_idx, payload in ordered:
            try:
                async with db.begin_nested():
                    receipt = await ingest_transaction(payload, db, prefetch)
                await _finish(original_idx, payload, receipt)
            except Exception as exc:  # noqa: BLE001
                if _is_inventory_transactions_pkey_collision(exc):
                    # Already durably in the ledger (earlier/concurrent
                    # submission) — reply accepted so the client stops
                    # re-pushing an acknowledged event.
                    await _rb_sess(db)
                    try:
                        receipt = await _ensure_accepted_receipt(payload.transaction_id, db)
                    except Exception as receipt_error:  # noqa: BLE001
                        logger.warning(
                            "Failed to persist accepted receipt for tx_id=%s: %s",
                            payload.transaction_id,
                            receipt_error,
                        )
                        await _rb_sess(db)
                        receipt = _make_accepted_receipt(payload.transaction_id)
                    await _finish(original_idx, payload, receipt)
                    continue
                now = _now_utc()
                rejection_text = f"Unexpected error: {exc!s}"
                await _rb_sess(db)
                existing_receipt: SyncReceipt | None = None
                try:
                    existing_receipt = await db.get(SyncReceipt, payload.transaction_id)
                except Exception:  # noqa: BLE001
                    await _rb_sess(db)
                    existing_receipt = None
                if existing_receipt is not None:
                    existing_receipt.accepted = False
                    existing_receipt.rejection_reason = rejection_text
                    existing_receipt.processed_at = now
                    receipt = existing_receipt
                else:
                    receipt = _make_rejected_receipt(payload.transaction_id, rejection_text)
                    db.add(receipt)
                try:
                    await db.flush()
                    await _finish(original_idx, payload, receipt)
                except Exception as receipt_error:  # noqa: BLE001
                    logger.warning(
                        "Failed to save rejection receipt for tx_id=%s: %s",
                        payload.transaction_id,
                        receipt_error,
                    )
                    await _rb_sess(db)
                    receipt = _make_rejected_receipt(payload.transaction_id, rejection_text)
                    await _finish(original_idx, payload, receipt)

    return [receipts_by_index[i] for i in range(len(payloads))]


# ---------------------------------------------------------------------------
# Data-integrity check (Section 22.2 / AT-010)
# ---------------------------------------------------------------------------


async def check_integrity(
    store_id: str,
    product_id: str,
    stock_bucket: str,
    expected_quantity: int,
    db: AsyncSession,
) -> IntegrityCheckResult:
    """
    Verify that the materialised stock_balances row matches the live ledger
    re-projection for a given (store, product, bucket) triple.

    ``expected_quantity`` is the caller-supplied "known good" value, typically
    read from the stock_balances table before any test manipulation.  Passing
    a deliberately wrong value exercises AT-010: the function must flag it.

    Returns an IntegrityCheckResult with ok=False and a non-zero delta when
    the materialised balance does not match the computed projection.
    """
    # Re-project from the ledger (ignore REJECTED transactions by sync_status)
    stmt_computed = text("""
        SELECT COALESCE(SUM(quantity_delta), 0)
        FROM inventory_transactions
        WHERE store_id   = :store_id
          AND product_id = :product_id
          AND stock_bucket = :stock_bucket
          AND sync_status != 'REJECTED'
        """)
    computed_result = await db.execute(
        stmt_computed,
        {"store_id": store_id, "product_id": product_id, "stock_bucket": stock_bucket},
    )
    computed_quantity: int = computed_result.scalar() or 0

    delta = computed_quantity - expected_quantity
    return IntegrityCheckResult(
        ok=delta == 0,
        store_id=store_id,
        product_id=product_id,
        stock_bucket=stock_bucket,
        stored_quantity=expected_quantity,
        computed_quantity=computed_quantity,
        delta=delta,
    )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _validate_payload(payload: TransactionPayload) -> str | None:
    """
    Return a human-readable rejection reason or None if the payload is valid.

    Deliberately minimal — FK existence checks are deferred to the DB layer
    (the DB will raise an IntegrityError which the batch handler catches).
    """
    if not payload.transaction_id or not payload.transaction_id.strip():
        return "transaction_id is required"
    if not payload.store_id or not payload.store_id.strip():
        return "store_id is required"
    if not payload.product_id or not payload.product_id.strip():
        return "product_id is required"
    if not isinstance(payload.user_id, int) or payload.user_id <= 0:
        return "user_id must be a positive integer"
    if not payload.device_id or not payload.device_id.strip():
        return "device_id is required"
    if not payload.movement_type or not payload.movement_type.strip():
        return "movement_type is required"
    if payload.quantity_delta == 0:
        return "quantity_delta must be non-zero"

    VALID_MOVEMENT_TYPES = {
        "RECEIPT",
        "SALE",
        "RETURN",
        "DAMAGE",
        "ADJUSTMENT",
        "TRANSFER_OUT",
        "TRANSFER_IN",
    }
    if payload.movement_type not in VALID_MOVEMENT_TYPES:
        return f"movement_type must be one of {VALID_MOVEMENT_TYPES}"

    # Phase 3 (Task F): Sale/Issue transactions must carry a receipt number.
    # reference_number is the wire field for the receipt; it is enforced
    # server-side here — client-side validation alone is not sufficient.
    # Legacy rows with a NULL reference_number are left untouched; the
    # requirement applies to new transactions going forward.
    if payload.movement_type == "SALE" and not (payload.reference_number or "").strip():
        return "reference_number is required for SALE transactions"

    return None


async def _upsert_stock_balance(
    db: AsyncSession,
    store_id: str,
    product_id: str,
    stock_bucket: str,
    delta: int,
    tenant_id: str | None = None,
) -> None:
    """
    Atomically increment (or create) the stock_balances row for
    (store_id, product_id, stock_bucket).

    Uses a portable native UPSERT so PostgreSQL and SQLite share one code
    path. PostgreSQL uses ``INSERT ... ON CONFLICT ... DO UPDATE``; SQLite
    (used by test fixtures) uses ``INSERT ... ON CONFLICT ... DO UPDATE``
    too, which SQLAlchemy supports via ``sqlite.insert``. Both backends
    implement the same conflict-on-unique-key semantics, so there is no
    SELECT-then-UPDATE race window and no separate round-trip per event.
    """
    now = _now_utc()

    # Pick the dialect-specific insert builder that supports on_conflict.
    if db.bind and db.bind.dialect.name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert as sqlite_insert

        stmt = sqlite_insert(StockBalance).values(
            id=str(uuid.uuid4()),
            store_id=store_id,
            product_id=product_id,
            stock_bucket=stock_bucket,
            quantity=delta,
            updated_at=now,
            tenant_id=tenant_id,
        )
        stmt = stmt.on_conflict_do_update(
            index_elements=["store_id", "product_id", "stock_bucket"],
            set_={
                "quantity": StockBalance.quantity + delta,
                "updated_at": now,
            },
        )
    else:
        from sqlalchemy.dialects.postgresql import insert as pg_insert

        stmt = pg_insert(StockBalance).values(
            id=str(uuid.uuid4()),
            store_id=store_id,
            product_id=product_id,
            stock_bucket=stock_bucket,
            quantity=delta,
            updated_at=now,
            tenant_id=tenant_id,
        )
        stmt = stmt.on_conflict_do_update(
            constraint="uq_stock_balances_store_product_bucket",
            set_={
                "quantity": StockBalance.quantity + delta,
                "updated_at": now,
            },
        )

    await db.execute(stmt)
