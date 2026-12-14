"""Migration 0010 up/down on a realistic existing-users table (SQLite copy)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, text

MIGRATION = (
    Path(__file__).resolve().parents[3] / "infra" / "migrations" / "versions" / "0010_tenants.py"
)


def _load_migration():
    spec = importlib.util.spec_from_file_location("migration_0010", MIGRATION)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def test_0010_assigns_legacy_tenant_and_downgrades(tmp_path) -> None:
    db_path = tmp_path / "legacy.db"
    engine = create_engine(f"sqlite:///{db_path}")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE users ("
                "id INTEGER PRIMARY KEY, username VARCHAR(100), tenant_id VARCHAR(36))"
            )
        )
        conn.execute(text("INSERT INTO users (username) VALUES ('alice'), ('bob')"))

    migration = _load_migration()
    with engine.connect() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            migration.upgrade()
        conn.commit()

    with engine.connect() as conn:
        inspector = inspect(conn)
        assert {"tenants", "setup_codes", "users"} <= set(inspector.get_table_names())
        rows = conn.execute(text("SELECT username, tenant_id FROM users ORDER BY id")).all()
        assert [r.tenant_id for r in rows] == [
            migration.LEGACY_TENANT_ID,
            migration.LEGACY_TENANT_ID,
        ]
        legacy = conn.execute(
            text("SELECT name, slug FROM tenants WHERE id = :id"),
            {"id": migration.LEGACY_TENANT_ID},
        ).one()
        assert legacy == ("Legacy", "legacy")

    with engine.connect() as conn:
        with Operations.context(MigrationContext.configure(conn)):
            migration.downgrade()
        conn.commit()

    with engine.connect() as conn:
        inspector = inspect(conn)
        assert "tenants" not in inspector.get_table_names()
        assert "setup_codes" not in inspector.get_table_names()
        assert [c["name"] for c in inspector.get_columns("users")] == ["id", "username"]
