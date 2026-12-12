/**
 * Shared low-stock classification helpers for the web dashboard.
 *
 * These mirror the Python `_effective_threshold` and `_stock_status` helpers
 * in services/api/app/api/v1/dashboard.py and the Rust DEFAULT_LOW_STOCK_THRESHOLD
 * in apps/desktop/src-tauri/src/lib.rs.
 *
 * The shared test vectors in tests/shared/low_stock_vectors.json cover all
 * three implementations to prevent drift.
 */

/** Fallback threshold when a product has no per-product threshold set. */
export const DEFAULT_LOW_STOCK_THRESHOLD = 5;

/** Return the effective threshold for a product (uses per-product if set, else default). */
export function effectiveThreshold(productThreshold: number | null | undefined): number {
  if (productThreshold != null && productThreshold > 0) return productThreshold;
  return DEFAULT_LOW_STOCK_THRESHOLD;
}

export type StockStatus = 'out_of_stock' | 'low_stock' | 'in_stock';

/** Classify a (store, product) quantity given the effective threshold. */
export function stockStatus(qty: number, threshold: number): StockStatus {
  if (qty <= 0) return 'out_of_stock';
  if (qty < threshold) return 'low_stock';
  return 'in_stock';
}

/** Classify using the product's own threshold (or the default). */
export function productStockStatus(
  qty: number,
  productThreshold: number | null | undefined,
): StockStatus {
  return stockStatus(qty, effectiveThreshold(productThreshold));
}
