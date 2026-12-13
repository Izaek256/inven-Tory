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

/**
 * Product-level status for the Products view.
 *
 * Rule:
 * - Store scope selected: that store's status for the product.
 * - All stores: Out if total quantity across all stores is <= 0;
 *   otherwise Low if ANY tracked store is low or out; otherwise In stock.
 *
 * A store is "tracked" if the quantities map has an entry for it (qty may be 0).
 */
export function productLevelStatus(
  quantities: Record<string, number>,
  productThreshold: number | null | undefined,
  storeScope: string | null,
): StockStatus {
  const threshold = effectiveThreshold(productThreshold);

  // Single store scope: use that store's status
  if (storeScope) {
    const qty = quantities[storeScope] ?? 0;
    return stockStatus(qty, threshold);
  }

  // All stores: aggregate across all tracked stores
  const storeIds = Object.keys(quantities);
  if (storeIds.length === 0) {
    // No tracked stores — treat as out of stock
    return 'out_of_stock';
  }

  const totalQty = storeIds.reduce((sum, sid) => sum + (quantities[sid] ?? 0), 0);

  // Out if total is 0 or negative
  if (totalQty <= 0) return 'out_of_stock';

  // Low if ANY tracked store is low or out
  for (const sid of storeIds) {
    const qty = quantities[sid] ?? 0;
    if (stockStatus(qty, threshold) !== 'in_stock') return 'low_stock';
  }

  return 'in_stock';
}
