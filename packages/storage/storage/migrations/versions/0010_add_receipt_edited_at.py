"""Add local-only receipt edit marker and receipt listing indexes.

``edited_at`` is set on every remaining SALE row of a receipt when a saved
receipt is edited from the Recent receipts sidebar. It is deliberately absent
from the sync payload, so it never leaves the device.
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0010_add_receipt_edited_at"
down_revision: str | None = "0009_add_customer_name"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "inventory_transactions",
        sa.Column("edited_at", sa.DateTime(), nullable=True),
    )
    op.create_index(
        "ix_inv_tx_store_occurred",
        "inventory_transactions",
        ["store_id", "occurred_at"],
    )
    op.create_index(
        "ix_inv_tx_store_ref_occurred",
        "inventory_transactions",
        ["store_id", "reference_number", "occurred_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_inv_tx_store_ref_occurred", table_name="inventory_transactions")
    op.drop_index("ix_inv_tx_store_occurred", table_name="inventory_transactions")
    with op.batch_alter_table("inventory_transactions") as batch_op:
        batch_op.drop_column("edited_at")
