"""tenants, hashed setup codes and users.tenant_id

Revision ID: 0010_tenants
Revises: 0009_add_trgm_indexes
Create Date: 2026-12-14

Existing production users are assigned to a default "legacy" tenant so no row
is left without a tenant. The migration is reversible.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0010_tenants"
down_revision = "0009_add_trgm_indexes"
branch_labels = None
depends_on = None

LEGACY_TENANT_ID = "00000000-0000-0000-0000-000000000001"


def upgrade() -> None:
    op.create_table(
        "tenants",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("slug", sa.String(length=100), nullable=True, unique=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )

    op.create_table(
        "setup_codes",
        sa.Column("id", sa.String(length=36), primary_key=True),
        sa.Column(
            "tenant_id",
            sa.String(length=36),
            sa.ForeignKey("tenants.id"),
            nullable=False,
        ),
        sa.Column("code_hash", sa.String(length=64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("used_by_user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=True),
        sa.Column("note", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_setup_codes_code_hash", "setup_codes", ["code_hash"], unique=True)
    op.create_index("ix_setup_codes_tenant_id", "setup_codes", ["tenant_id"])

    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("tenant_id", sa.String(length=36), nullable=True))
        batch.create_foreign_key("fk_users_tenant_id", "tenants", ["tenant_id"], ["id"])
        batch.create_index("ix_users_tenant_id", ["tenant_id"])

    op.execute(
        sa.text(
            "INSERT INTO tenants (id, name, slug, is_active, created_at, updated_at) "
            "VALUES (:id, 'Legacy', 'legacy', :active, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
        ).bindparams(id=LEGACY_TENANT_ID, active=True)
    )
    op.execute(
        sa.text("UPDATE users SET tenant_id = :id WHERE tenant_id IS NULL").bindparams(
            id=LEGACY_TENANT_ID
        )
    )


def downgrade() -> None:
    with op.batch_alter_table("users") as batch:
        batch.drop_index("ix_users_tenant_id")
        batch.drop_constraint("fk_users_tenant_id", type_="foreignkey")
        batch.drop_column("tenant_id")

    op.drop_index("ix_setup_codes_tenant_id", table_name="setup_codes")
    op.drop_index("ix_setup_codes_code_hash", table_name="setup_codes")
    op.drop_table("setup_codes")
    op.drop_table("tenants")
