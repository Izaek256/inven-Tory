"""tenant_id on all tenant-owned tables + operator attribution

Revision ID: 0011_tenant_scoping
Revises: 0010_tenants
Create Date: 2026-12-14

All existing rows are assigned to the legacy tenant created by 0010.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0011_tenant_scoping"
down_revision = "0010_tenants"
branch_labels = None
depends_on = None

LEGACY_TENANT_ID = "00000000-0000-0000-0000-000000000001"

TABLES = [
    "stores",
    "products",
    "devices",
    "inventory_transactions",
    "stock_balances",
    "sync_receipts",
    "day_books",
    "transfers",
    "audit_events",
]


def upgrade() -> None:
    for table in TABLES:
        with op.batch_alter_table(table) as batch:
            batch.add_column(sa.Column("tenant_id", sa.String(length=36), nullable=True))
            batch.create_index(f"ix_{table}_tenant_id", ["tenant_id"])
            batch.create_foreign_key(
                f"fk_{table}_tenant_id", "tenants", ["tenant_id"], ["id"]
            )
        op.execute(
            sa.text(f"UPDATE {table} SET tenant_id = :id WHERE tenant_id IS NULL").bindparams(
                id=LEGACY_TENANT_ID
            )
        )

    with op.batch_alter_table("inventory_transactions") as batch:
        batch.add_column(sa.Column("operator_ref", sa.String(length=100), nullable=True))


def downgrade() -> None:
    with op.batch_alter_table("inventory_transactions") as batch:
        batch.drop_column("operator_ref")

    for table in reversed(TABLES):
        with op.batch_alter_table(table) as batch:
            batch.drop_constraint(f"fk_{table}_tenant_id", type_="foreignkey")
            batch.drop_index(f"ix_{table}_tenant_id")
            batch.drop_column("tenant_id")
