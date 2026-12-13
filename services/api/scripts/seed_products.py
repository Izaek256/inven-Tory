"""
Seed the central catalogue with synthetic products for load-testing the web
dashboard's in-memory search index.

Usage (from services/api):
    python scripts/seed_products.py --count 10000 --stores 3
    python scripts/seed_products.py --count 10000 --reset

Creates (or reuses) stores, then inserts products and AVAILABLE stock balances
in batched SQL statements. Safe to re-run: existing SKUs are skipped.

Prints the elapsed time and rows/sec so dashboard timings can be reported.
"""

from __future__ import annotations

import argparse
import asyncio
import random
import sys
import time
import uuid
from datetime import UTC, datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import delete, func, insert, select

from app.db import get_session_factory
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store

CATEGORIES = [
    "Beverages",
    "Electronics",
    "Groceries",
    "Hardware",
    "Household",
    "Pharmacy",
    "Stationery",
    "Toiletries",
]
BRANDS = ["Acme", "Generic", "Hisense", "Nile", "Riverside", "Sunrise", "Zuri"]
UNITS = ["pcs", "box", "kg", "litre", "pack"]


def _uid() -> str:
    return str(uuid.uuid4())


async def _ensure_stores(session, count: int) -> list[Store]:  # type: ignore[no-untyped-def]
    existing = list((await session.execute(select(Store).order_by(Store.code))).scalars())
    stores = existing[:count]
    for i in range(len(stores), count):
        store = Store(
            id=_uid(),
            code=f"SEED-{i + 1:02d}",
            name=f"Seed Store {i + 1}",
            is_active=True,
            created_at=datetime.now(UTC),
            updated_at=datetime.now(UTC),
        )
        session.add(store)
        stores.append(store)
    await session.flush()
    return stores


async def seed(count: int, store_count: int, reset: bool, batch_size: int) -> None:
    factory = get_session_factory()
    async with factory() as session:
        if reset:
            await session.execute(delete(StockBalance))
            await session.execute(delete(Product))
            await session.commit()
            print("Cleared existing products and balances.")

        stores = await _ensure_stores(session, store_count)
        existing_skus = set(
            (await session.execute(select(Product.sku))).scalars().all(),
        )
        rng = random.Random(20241213)
        now = datetime.now(UTC)

        created_products = 0
        created_balances = 0
        started = time.perf_counter()

        for start in range(0, count, batch_size):
            product_rows: list[dict] = []
            sku_ids: list[tuple[str, str]] = []
            for i in range(start, min(start + batch_size, count)):
                sku = f"SEED-{i:06d}"
                if sku in existing_skus:
                    continue
                pid = _uid()
                product_rows.append(
                    {
                        "id": pid,
                        "sku": sku,
                        "name": f"Seed Product {i:06d}",
                        "brand": rng.choice(BRANDS),
                        "model": f"M-{i % 5000:04d}",
                        "category": rng.choice(CATEGORIES),
                        "unit": rng.choice(UNITS),
                        "barcode": f"600000{i:06d}",
                        "alternate_names": f"alias {i}",
                        "serial_tracking_enabled": False,
                        "is_active": True,
                        "low_stock_threshold": rng.choice([None, 3, 5, 10]),
                        "batch_tracking_enabled": False,
                        "created_at": now,
                        "updated_at": now,
                    }
                )
                sku_ids.append((pid, sku))

            if not product_rows:
                continue
            await session.execute(insert(Product), product_rows)
            created_products += len(product_rows)

            balance_rows: list[dict] = []
            for pid, _sku in sku_ids:
                for store in stores:
                    qty = rng.choice([0, 1, 3, 8, 20, 50, 120])
                    balance_rows.append(
                        {
                            "id": _uid(),
                            "store_id": store.id,
                            "product_id": pid,
                            "stock_bucket": "AVAILABLE",
                            "quantity": qty,
                            "updated_at": now,
                        }
                    )
            await session.execute(insert(StockBalance), balance_rows)
            created_balances += len(balance_rows)
            await session.commit()
            print(
                f"  … {created_products:,}/{count:,} products, {created_balances:,} balances",
                end="\r",
                flush=True,
            )

        elapsed = time.perf_counter() - started
        total_products = (await session.execute(select(func.count(Product.id)))).scalar_one()
        print(
            f"\nSeeded {created_products:,} products and {created_balances:,} balances "
            f"across {len(stores)} stores in {elapsed:.2f}s "
            f"({created_products / elapsed:,.0f} products/s). "
            f"Catalogue now holds {total_products:,} products."
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--count", type=int, default=10_000, help="products to create")
    parser.add_argument("--stores", type=int, default=3, help="stores to spread stock across")
    parser.add_argument("--batch", type=int, default=1_000, help="rows per insert batch")
    parser.add_argument("--reset", action="store_true", help="delete products/balances first")
    args = parser.parse_args()

    asyncio.run(seed(args.count, args.stores, args.reset, args.batch))


if __name__ == "__main__":
    main()
