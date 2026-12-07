"""Add optional customer name to sale/issue transactions.

The name is written on every SALE row of a receipt, next to the existing
``reference_number``. Existing rows keep NULL and older readers ignore the
column.

Revision ID: 0009_add_customer_name
Revises: 0008_add_query_indexes
Create Date: 2026-12-07 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0009_add_customer_name"
down_revision: str | None = "0008_add_query_indexes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "inventory_transactions",
        sa.Column("customer_name", sa.String(length=255), nullable=True),
    )


def downgrade() -> None:
    with op.batch_alter_table("inventory_transactions") as batch_op:
        batch_op.drop_column("customer_name")
