"""
Simulate stock activity so the web dashboard has live-looking data.

Usage (from services/api):
    python scripts/simulate_activity.py --events 500 --days 7

Picks random products/stores/devices already in the database, writes SALE and
RECEIPT rows to the ledger, and applies the matching AVAILABLE balance delta.
Prints elapsed time and events/sec.

Run scripts/seed_products.py first to create a catalogue.
"""

from __future__ import annotations

import argparse
import asyncio
import random
import sys
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import select, update

from app.db import get_session_factory
from app.models.device import Device
from app.models.inventory_transaction import InventoryTransaction
from app.models.product import Product
from app.models.stock_balance import StockBalance
from app.models.store import Store


def _uid() -> str:
    return str(uuid.uuid4())


async def simulate(events: int, days: int, batch_size: int) -> None:
    factory = get_session_factory()
    async with factory() as session:
        devices = list((await session.execute(select(Device).where(Device.is_active))).scalars())
        products = list(
            (await session.execute(select(Product).where(Product.is_active).limit(2_000))).scalars()
        )
        stores = list((await session.execute(select(Store).where(Store.is_active))).scalars())
        if not devices or not products or not stores:
            print("No active devices/products/stores found — run seed_products.py first.")
            return

        rng = random.Random(20241213)
        now = datetime.now(UTC)
        started = time.perf_counter()
        written = 0
        skipped = 0

        for batch_start in range(0, events, batch_size):
            rows: list[dict] = []
            for _ in range(batch_start, min(batch_start + batch_size, events)):
                product = rng.choice(products)
                store = rng.choice(stores)
                device = rng.choice(devices)
                is_sale = rng.random() < 0.7
                qty = rng.randint(1, 5) * (-1 if is_sale else 1)
                occurred = now - timedelta(
                    seconds=rng.randint(0, days * 24 * 60 * 60),
                )

                if is_sale:
                    result = await session.execute(
                        update(StockBalance)
                        .where(
                            StockBalance.store_id == store.id,
                            StockBalance.product_id == product.id,
                            StockBalance.stock_bucket == "AVAILABLE",
                            StockBalance.quantity >= abs(qty),
                        )
                        .values(
                            quantity=StockBalance.quantity + qty,
                            updated_at=now,
                        )
                    )
                    if result.rowcount == 0:
                        skipped += 1
                        continue
                else:
                    result = await session.execute(
                        update(StockBalance)
                        .where(
                            StockBalance.store_id == store.id,
                            StockBalance.product_id == product.id,
                            StockBalance.stock_bucket == "AVAILABLE",
                        )
                        .values(
                            quantity=StockBalance.quantity + qty,
                            updated_at=now,
                        )
                    )
                    if result.rowcount == 0:
                        skipped += 1
                        continue

                rows.append(
                    {
                        "transaction_id": _uid(),
                        "store_id": store.id,
                        "product_id": product.id,
                        "movement_type": "SALE" if is_sale else "RECEIPT",
                        "stock_bucket": "AVAILABLE",
                        "quantity_delta": qty,
                        "occurred_at": occurred,
                        "recorded_at": now,
                        "user_id": device.registered_by_user_id or 1,
                        "device_id": device.id,
                        "client_sequence": written + len(rows) + 1,
                        "sync_status": "ACCEPTED",
                        "server_accepted_at": now,
                    }
                )

            if rows:
                await session.execute(
                    InventoryTransaction.__table__.insert(),
                    rows,
                )
            await session.commit()
            written += len(rows)
            print(f"  … {written:,}/{events:,} events", end="\r", flush=True)

        elapsed = time.perf_counter() - started
        print(
            f"\nWrote {written:,} transactions ({skipped:,} skipped — no stock) "
            f"in {elapsed:.2f}s ({written / elapsed:,.0f} events/s)."
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--events", type=int, default=500, help="transactions to write")
    parser.add_argument("--days", type=int, default=7, help="spread timestamps over N days")
    parser.add_argument("--batch", type=int, default=200, help="rows per commit")
    args = parser.parse_args()

    asyncio.run(simulate(args.events, args.days, args.batch))


if __name__ == "__main__":
    main()
