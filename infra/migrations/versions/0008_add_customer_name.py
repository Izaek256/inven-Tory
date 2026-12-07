"""Add optional customer name to inventory transactions.

Sale / Issue receipts may carry the customer name written on the paper
receipt. The column is nullable so existing rows keep loading, and older
clients that never send the field continue to work.

Revision ID: 0008_add_customer_name
Revises: 0007_fts_and_composite_indexes
Create Date: 2026-12-07 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0008_add_customer_name"
down_revision: str | None = "0007_fts_and_composite_indexes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "inventory_transactions",
        sa.Column("customer_name", sa.String(length=255), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("inventory_transactions", "customer_name")
