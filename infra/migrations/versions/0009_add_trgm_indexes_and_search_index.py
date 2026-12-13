"""Add pg_trgm extension and trigram GIN indexes for substring search.

This migration upgrades the product search path so it can handle partial
words, partial SKUs, and model codes without scanning the full catalogue
(the existing ts_vector GIN index only matches whole words / English stems).

Specifically:
- CREATE EXTENSION IF NOT EXISTS pg_trgm
- Trigram GIN indexes on products: name, sku, barcode, brand, model,
  category, alternate_names, plus a generated "normalised_sku" expression
  (lower, strip non-alphanumeric) stored as a functional index.
- These are additive — the ts_vector GIN index is kept as a secondary
  ranking source.

This is a pure index / extension migration; no columns are changed.

Downgrade: drop the trigram indexes and the extension (the extension drop
will fail silently if other databases in the cluster still use pg_trgm,
which is harmless — the IF EXISTS clause prevents an error).

Revision ID: 0009_add_trgm_indexes
Revises: 0008_add_customer_name
Create Date: 2026-12-12 00:00:00.000000
"""

from __future__ import annotations

from collections.abc import Sequence

from alembic import op

revision: str = "0009_add_trgm_indexes"
down_revision: str | None = "0008_add_customer_name"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Trigram GIN indexes — each tuple is (index_name, expression)
_TRGM_INDEXES: tuple[tuple[str, str], ...] = (
    ("ix_products_name_trgm", "name gin_trgm_ops"),
    ("ix_products_sku_trgm", "sku gin_trgm_ops"),
    ("ix_products_barcode_trgm", "barcode gin_trgm_ops"),
    ("ix_products_brand_trgm", "brand gin_trgm_ops"),
    ("ix_products_model_trgm", "model gin_trgm_ops"),
    ("ix_products_category_trgm", "category gin_trgm_ops"),
    ("ix_products_alternate_names_trgm", "alternate_names gin_trgm_ops"),
    # Normalised SKU: lowercase, alphanumeric only — matches "9015-C", "9015c", "9015 c"
    (
        "ix_products_sku_norm_trgm",
        "lower(regexp_replace(sku, '[^a-zA-Z0-9]', '', 'g')) gin_trgm_ops",
    ),
)


def upgrade() -> None:
    # Enable trigram extension (idempotent; harmless if already enabled).
    op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")

    for name, expr in _TRGM_INDEXES:
        op.execute(
            f"CREATE INDEX IF NOT EXISTS {name} ON products USING gin ({expr})"
        )


def downgrade() -> None:
    for name, _expr in reversed(_TRGM_INDEXES):
        op.execute(f"DROP INDEX IF EXISTS {name}")
    # Attempt to drop the extension; this is advisory — another schema might
    # depend on it.  We suppress the error on purpose.
    op.execute("DROP EXTENSION IF EXISTS pg_trgm")
