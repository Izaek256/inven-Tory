"""
Low-stock rule parity tests (Part 1 of web dashboard overhaul).

Runs the shared JSON test vectors from tests/shared/low_stock_vectors.json
against the Python helper functions to prove they cannot drift from the
desktop Rust implementation or the web TypeScript helper.

Rule:
  effective_threshold = product.low_stock_threshold ?? DEFAULT_LOW_STOCK_THRESHOLD (5)
  status:
    qty <= 0        → out_of_stock
    qty < threshold → low_stock
    otherwise       → in_stock
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.api.v1.dashboard import _effective_threshold, _stock_status

VECTORS_PATH = (
    Path(__file__).parent.parent.parent.parent / "tests" / "shared" / "low_stock_vectors.json"
)
DEFAULT_THRESHOLD = 5


@pytest.fixture(scope="module")
def vectors():
    with VECTORS_PATH.open() as f:
        return json.load(f)


def test_vectors_file_exists():
    assert VECTORS_PATH.exists(), f"Shared vectors file missing at {VECTORS_PATH}"


def test_default_threshold_matches(vectors):
    assert vectors["default_threshold"] == DEFAULT_THRESHOLD


@pytest.mark.parametrize(
    "case",
    [c for c in json.loads(VECTORS_PATH.read_text())["cases"] if c["qty"] is not None],
    ids=lambda c: c["id"],
)
def test_stock_status(case):
    effective = _effective_threshold(case["product_threshold"])
    assert effective == case["expected_effective_threshold"], (
        f"effective_threshold mismatch for {case['id']}: got {effective}, "
        f"expected {case['expected_effective_threshold']}"
    )
    status = _stock_status(case["qty"], effective)
    assert status == case["expected_status"], (
        f"stock_status mismatch for {case['id']}: got {status!r}, "
        f"expected {case['expected_status']!r}"
    )


def test_untracked_case(vectors):
    """Untracked products (no stock_balance row) should not appear at all — the
    dashboard query only returns rows where a StockBalance row exists."""
    untracked = next(c for c in vectors["cases"] if c["id"] == "untracked")
    assert untracked["qty"] is None, "Untracked means no balance row (qty=None)"
    assert untracked["expected_status"] == "untracked"


def test_multi_store_low_at_main_fine_at_depot(vectors):
    """Products can be low at one store and fine at another — the rule is per (store, product)."""
    scenario = next(
        s for s in vectors["multi_store_scenarios"] if s["id"] == "low-at-main-fine-at-depot"
    )
    threshold = _effective_threshold(scenario["product_threshold"])
    for store in scenario["stores"]:
        status = _stock_status(store["qty"], threshold)
        expected_entries = {e["store_id"]: e["status"] for e in scenario["expected_entries"]}
        if store["store_id"] in expected_entries:
            assert status == expected_entries[store["store_id"]], (
                f"Store {store['store_id']}: got {status!r}, "
                f"expected {expected_entries[store['store_id']]!r}"
            )
        else:
            assert (
                status == "in_stock"
            ), f"Store {store['store_id']} should be in_stock, got {status!r}"


def test_multi_store_out_at_main_low_at_depot(vectors):
    scenario = next(
        s for s in vectors["multi_store_scenarios"] if s["id"] == "out-at-main-low-at-depot"
    )
    threshold = _effective_threshold(scenario["product_threshold"])
    expected = {e["store_id"]: e["status"] for e in scenario["expected_entries"]}
    for store in scenario["stores"]:
        status = _stock_status(store["qty"], threshold)
        assert (
            status == expected[store["store_id"]]
        ), f"Store {store['store_id']}: got {status!r}, expected {expected[store['store_id']]!r}"
