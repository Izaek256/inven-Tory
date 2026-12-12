/**
 * Client-side in-memory product search engine.
 *
 * Mirrors the desktop GlobalSearchModal filtering:
 * - Case-insensitive
 * - Every whitespace-separated token must match somewhere (AND)
 * - A token matches as a SUBSTRING of name, SKU, brand, model, category,
 *   barcode, alternate_names, and normalised SKU (strip spaces/dashes/case)
 * - Typo tolerance: edit distance 1 for 4+ char tokens, 2 for 8+ char tokens
 * - Ranking: exact SKU/barcode > SKU-prefix > name word-prefix > substring
 *
 * Target: < 16 ms per keystroke at 10,000 products.
 */

import type { SearchIndexProduct } from '../hooks/useProductIndex';
import {
  effectiveThreshold,
  stockStatus,
  productLevelStatus,
  type StockStatus,
} from './stockStatus';

/** Pre-computed lowercase haystack per product — built once, searched cheaply. */
export interface ProductHaystack {
  id: string;
  skuLower: string;
  skuNorm: string; // lowercase, alphanumeric only
  nameLower: string;
  brandLower: string;
  modelLower: string;
  categoryLower: string;
  barcodeLower: string;
  altNamesLower: string;
  product: SearchIndexProduct;
}

export function buildHaystack(products: SearchIndexProduct[]): ProductHaystack[] {
  return products.map((p) => {
    const skuLower = p.sku.toLowerCase();
    const skuNorm = skuLower.replace(/[^a-z0-9]/g, '');
    return {
      id: p.id,
      skuLower,
      skuNorm,
      nameLower: p.name.toLowerCase(),
      brandLower: (p.brand ?? '').toLowerCase(),
      modelLower: (p.model ?? '').toLowerCase(),
      categoryLower: p.category.toLowerCase(),
      barcodeLower: (p.barcode ?? '').toLowerCase(),
      altNamesLower: (p.alternate_names ?? '').toLowerCase(),
      product: p,
    };
  });
}

/** Simple edit-distance (Levenshtein) for typo tolerance — only used as fallback. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[b.length];
}

function maxEditDistance(tokenLen: number): number {
  if (tokenLen >= 8) return 2;
  if (tokenLen >= 4) return 1;
  return 0;
}

/** Score a haystack row for a single token (higher = better match). */
function scoreToken(h: ProductHaystack, token: string): number {
  const tokenNorm = token.replace(/[^a-z0-9]/g, '');

  // Exact SKU or barcode match
  if (h.skuLower === token || h.barcodeLower === token) return 100;
  // Exact normalised SKU match
  if (tokenNorm && h.skuNorm === tokenNorm) return 95;
  // SKU prefix
  if (h.skuLower.startsWith(token) || (tokenNorm && h.skuNorm.startsWith(tokenNorm))) return 50;
  // Name word prefix
  if (h.nameLower.startsWith(token) || h.nameLower.includes(` ${token}`)) return 20;
  // Substring in any field
  if (
    h.nameLower.includes(token) ||
    h.skuLower.includes(token) ||
    (tokenNorm && h.skuNorm.includes(tokenNorm)) ||
    h.brandLower.includes(token) ||
    h.modelLower.includes(token) ||
    h.categoryLower.includes(token) ||
    h.barcodeLower.includes(token) ||
    h.altNamesLower.includes(token)
  )
    return 1;
  return 0;
}

/** Returns true if the token matches the haystack row (substring or typo). */
function tokenMatches(h: ProductHaystack, token: string): boolean {
  if (scoreToken(h, token) > 0) return true;

  // Typo fallback
  const maxDist = maxEditDistance(token.length);
  if (maxDist === 0) return false;

  // Check edit distance against each searchable word
  const fields = [
    h.nameLower,
    h.skuLower,
    h.brandLower,
    h.modelLower,
    h.categoryLower,
    h.barcodeLower,
  ];
  for (const field of fields) {
    const words = field.split(/\s+/);
    for (const word of words) {
      if (Math.abs(word.length - token.length) > maxDist) continue;
      if (editDistance(word, token) <= maxDist) return true;
    }
  }
  return false;
}

export interface SearchResult {
  product: SearchIndexProduct;
  score: number;
  storeQty: Record<string, number>;
  total: number;
}

/** Run the in-memory search and return ranked results. */
export function searchProducts(
  haystack: ProductHaystack[],
  query: string,
  storeIds: string[],
  cap = 50,
): SearchResult[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length === 0) return [];

  const results: SearchResult[] = [];

  for (const h of haystack) {
    // All tokens must match
    if (!tokens.every((t) => tokenMatches(h, t))) continue;

    // Combined score (sum of per-token scores)
    const score = tokens.reduce((s, t) => s + scoreToken(h, t), 0);

    // Quantities
    const storeQty: Record<string, number> = {};
    let total = 0;
    for (const sid of storeIds) {
      const qty = h.product.q[sid] ?? 0;
      storeQty[sid] = qty;
      total += qty;
    }

    results.push({ product: h.product, score, storeQty, total });
  }

  // Sort: score desc, then name asc
  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.product.name.localeCompare(b.product.name);
  });

  return results.slice(0, cap);
}

/** Classify a product's status in a given store. */
export function productStatus(product: SearchIndexProduct, storeId: string): StockStatus {
  const qty = product.q[storeId] ?? 0;
  return stockStatus(qty, effectiveThreshold(product.low_stock_threshold));
}

/** Classify a product's status at the product level (for Products view). */
export function productLevelStatusSearch(
  product: SearchIndexProduct,
  storeScope: string | null,
): StockStatus {
  return productLevelStatus(product.q, product.low_stock_threshold, storeScope);
}
