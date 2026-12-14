"""Migration 0010 + 0011 up/down against a realistic legacy schema (SQLite)."""

from __future__ import annotations

import importlib.util
from pathlib import Path

from alembic.migration import MigrationContext
from alembic.operations import Operations
from sqlalchemy import create_engine, inspect, text

VERSIONS = Path(__file__).resolve().parents[3] / "infra" / "migrations" / "versions"

TABLES = [
    "stores",
    "products",
    "devices",
    "stock_balances",
    "day_books",
    "transfers",
    "audit_events",
]


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, VERSIONS / filename)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _run(conn, module, method: str) -> None:
    with Operations.context(MigrationContext.configure(conn)):
        getattr(module, method)()


def test_0011_tenant_scoping_up_and_down(tmp_path) -> None:
    engine = create_engine(f"sqlite:///{tmp_path / 'legacy.db'}")
    with engine.begin() as conn:
        conn.execute(
            text(
                "CREATE TABLE users (id INTEGER PRIMARY KEY, username VARCHAR(100), "
                "tenant_id VARCHAR(36))"
            )
        )
        conn.execute(text("INSERT INTO users (username) VALUES ('alice')"))
        for table in TABLES:
            conn.execute(
                text(f"CREATE TABLE {table} (id VARCHAR(36) PRIMARY KEY, name VARCHAR(50))")
            )
            conn.execute(text(f"INSERT INTO {table} (id, name) VALUES ('{table}-1', 'x')"))
        for table in ("inventory_transactions", "sync_receipts"):
            conn.execute(
                text(
                    f"CREATE TABLE {table} (transaction_id VARCHAR(36) PRIMARY KEY, "
                    f"name VARCHAR(50))"
                )
            )
            conn.execute(
                text(f"INSERT INTO {table} (transaction_id, name) VALUES ('{table}-1', 'x')")
            )

    m10 = _load("migration_0010", "0010_tenants.py")
    m11 = _load("migration_0011", "0011_tenant_scoping.py")
    legacy = m10.LEGACY_TENANT_ID

    with engine.connect() as conn:
        _run(conn, m10, "upgrade")
        _run(conn, m11, "upgrade")
        conn.commit()

    with engine.connect() as conn:
        for table in [*TABLES, "inventory_transactions", "sync_receipts"]:
            cols = {c["name"] for c in inspect(conn).get_columns(table)}
            assert "tenant_id" in cols, table
            value = conn.execute(text(f"SELECT tenant_id FROM {table}")).scalar_one()
            assert value == legacy, table
        op_cols = {c["name"] for c in inspect(conn).get_columns("inventory_transactions")}
        assert "operator_ref" in op_cols
        assert conn.execute(text("SELECT tenant_id FROM users")).scalar_one() == legacy

    with engine.connect() as conn:
        _run(conn, m11, "downgrade")
        _run(conn, m10, "downgrade")
        conn.commit()

    with engine.connect() as conn:
        for table in [*TABLES, "inventory_transactions", "sync_receipts", "users"]:
            cols = {c["name"] for c in inspect(conn).get_columns(table)}
            assert "tenant_id" not in cols, table
        assert "operator_ref" not in {
            c["name"] for c in inspect(conn).get_columns("inventory_transactions")
        }
        assert "tenants" not in inspect(conn).get_table_names()
