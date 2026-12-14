"""platform admins, token versions and revocable setup codes

Revision ID: 0012_platform_admin
Revises: 0011_tenant_scoping
Create Date: 2026-12-14
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0012_platform_admin"
down_revision = "0011_tenant_scoping"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("users") as batch:
        batch.add_column(
            sa.Column("token_version", sa.Integer(), nullable=False, server_default="0")
        )
    with op.batch_alter_table("setup_codes") as batch:
        batch.add_column(sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True))

    op.create_table(
        "platform_admins",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("username", sa.String(length=100), nullable=False),
        sa.Column("email", sa.String(length=255), nullable=False),
        sa.Column("full_name", sa.String(length=255), nullable=True),
        sa.Column("hashed_password", sa.String(length=255), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("totp_secret", sa.String(length=64), nullable=True),
        sa.Column("token_version", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_login_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("username"),
        sa.UniqueConstraint("email"),
    )
    op.create_index("ix_platform_admins_username", "platform_admins", ["username"])

    op.create_table(
        "platform_audit_log",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("actor_id", sa.Integer(), nullable=True),
        sa.Column("actor_username", sa.String(length=100), nullable=True),
        sa.Column("action", sa.String(length=100), nullable=False),
        sa.Column("target_type", sa.String(length=50), nullable=True),
        sa.Column("target_id", sa.String(length=64), nullable=True),
        sa.Column("detail", sa.String(length=1000), nullable=True),
        sa.Column("ip", sa.String(length=64), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_platform_audit_log_actor_id", "platform_audit_log", ["actor_id"])
    op.create_index("ix_platform_audit_log_action", "platform_audit_log", ["action"])
    op.create_index("ix_platform_audit_log_target_id", "platform_audit_log", ["target_id"])
    op.create_index("ix_platform_audit_log_created_at", "platform_audit_log", ["created_at"])


def downgrade() -> None:
    op.drop_index("ix_platform_audit_log_created_at", table_name="platform_audit_log")
    op.drop_index("ix_platform_audit_log_target_id", table_name="platform_audit_log")
    op.drop_index("ix_platform_audit_log_action", table_name="platform_audit_log")
    op.drop_index("ix_platform_audit_log_actor_id", table_name="platform_audit_log")
    op.drop_table("platform_audit_log")
    op.drop_index("ix_platform_admins_username", table_name="platform_admins")
    op.drop_table("platform_admins")

    with op.batch_alter_table("setup_codes") as batch:
        batch.drop_column("revoked_at")
    with op.batch_alter_table("users") as batch:
        batch.drop_column("token_version")
