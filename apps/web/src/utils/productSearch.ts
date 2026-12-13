/**
 * Client-side in-memory product search engine.
 *
 * Mirrors the desktop GlobalSearchModal filtering:
 * - Case-insensitive
 * - Every whitespace-separated token must match somewhere (AND)
 * - A token matches as a SUBSTRING of name, SKU, brand, model, category,
 *   barcode, alternate_names, and normalised SKU (strip spaces/dashes/case)
 * - Typo tolerance fallback only when the substring pass finds nothing:
 *   edit distance 1 for 4+ char tokens, 2 for 8+ char tokens
 * - Ranking: exact SKU/barcode > SKU-prefix > name word-prefix > substring
 *
 * Target: < 16 ms per keystroke at 10,000 products for the 50-row global
 * search. The Products view uses filterProducts(), which skips ranking and
 * sorting because it filters the whole catalogue for client-side paging.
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
    return {
      id: p.id,
      skuLower,
      skuNorm: skuLower.replace(/[^a-z0-9]/g, ''),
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

function tokenise(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/** Score a haystack row for a single token (higher = better; 0 = no match). */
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

/** Cheap substring-only test: no typo pass, no scoring. */
function tokenSubstringMatches(h: ProductHaystack, token: string, tokenNorm: string): boolean {
  return (
    h.nameLower.includes(token) ||
    h.skuLower.includes(token) ||
    (tokenNorm.length > 0 && h.skuNorm.includes(tokenNorm)) ||
    h.brandLower.includes(token) ||
    h.modelLower.includes(token) ||
    h.categoryLower.includes(token) ||
    h.barcodeLower.includes(token) ||
    h.altNamesLower.includes(token)
  );
}

/** Typo fallback for a single token. */
function tokenTypoMatches(h: ProductHaystack, token: string): boolean {
  const maxDist = maxEditDistance(token.length);
  if (maxDist === 0) return false;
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

/** Returns true if the token matches the haystack row (substring or typo). */
function tokenMatches(h: ProductHaystack, token: string): boolean {
  if (scoreToken(h, token) > 0) return true;
  return tokenTypoMatches(h, token);
}

export interface SearchResult {
  product: SearchIndexProduct;
  score: number;
  storeQty: Record<string, number>;
  total: number;
}

function buildResult(h: ProductHaystack, score: number, storeIds: string[]): SearchResult {
  const storeQty: Record<string, number> = {};
  let total = 0;
  for (const sid of storeIds) {
    const qty = h.product.q[sid] ?? 0;
    storeQty[sid] = qty;
    total += qty;
  }
  return { product: h.product, score, storeQty, total };
}

/**
 * Run the in-memory ranked search and return the top `cap` results.
 *
 * Two passes keep typing fast: the substring pass handles almost every real
 * query; the typo pass only runs when that returns nothing.
 */
export function searchProducts(
  haystack: ProductHaystack[],
  query: string,
  storeIds: string[],
  cap = 50,
): SearchResult[] {
  const tokens = tokenise(query);
  if (tokens.length === 0) return [];

  // Pass 1 — substring only. Collect lightweight {haystack, score} pairs.
  let matched: Array<{ h: ProductHaystack; score: number }> = [];
  for (const h of haystack) {
    let score = 0;
    let ok = true;
    for (let i = 0; i < tokens.length; i++) {
      const s = scoreToken(h, tokens[i]);
      if (s === 0) {
        ok = false;
        break;
      }
      score += s;
    }
    if (ok) matched.push({ h, score });
  }

  // Pass 2 — typo fallback when nothing matched by substring.
  if (matched.length === 0) {
    matched = [];
    for (const h of haystack) {
      let ok = true;
      for (let i = 0; i < tokens.length; i++) {
        if (!tokenMatches(h, tokens[i])) {
          ok = false;
          break;
        }
      }
      if (ok) matched.push({ h, score: 0 });
    }
  }

  if (matched.length === 0) return [];

  // Bucket by score so we never sort 10k rows just to return 50.
  const buckets = new Map<number, ProductHaystack[]>();
  for (const m of matched) {
    const bucket = buckets.get(m.score);
    if (bucket) bucket.push(m.h);
    else buckets.set(m.score, [m.h]);
  }

  const scores = [...buckets.keys()].sort((a, b) => b - a);
  const selected: ProductHaystack[] = [];
  for (const score of scores) {
    const bucket = buckets.get(score)!;
    // The catalogue arrives name-sorted; only sort small buckets to keep
    // deterministic alphabetical tie-breaks without paying for huge sorts.
    if (bucket.length <= 200) {
      bucket.sort((a, b) => a.product.name.localeCompare(b.product.name));
    }
    for (const h of bucket) {
      selected.push(h);
      if (selected.length >= cap) break;
    }
    if (selected.length >= cap) break;
  }

  return selected.map((h) => buildResult(h, 0, storeIds));
}

/**
 * Fast unranked filter for the Products view. Returns products in index order
 * (name-sorted from the server) that match every token as a substring. Falls
 * back to typo matching only when the substring pass is empty.
 */
export function filterProducts(haystack: ProductHaystack[], query: string): SearchIndexProduct[] {
  const tokens = tokenise(query);
  if (tokens.length === 0) return haystack.map((h) => h.product);

  const norms = tokens.map((t) => t.replace(/[^a-z0-9]/g, ''));
  const results: SearchIndexProduct[] = [];

  for (const h of haystack) {
    let ok = true;
    for (let i = 0; i < tokens.length; i++) {
      if (!tokenSubstringMatches(h, tokens[i], norms[i])) {
        ok = false;
        break;
      }
    }
    if (ok) results.push(h.product);
  }

  if (results.length > 0) return results;

  for (const h of haystack) {
    let ok = true;
    for (const token of tokens) {
      if (!tokenMatches(h, token)) {
        ok = false;
        break;
      }
    }
    if (ok) results.push(h.product);
  }
  return results;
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
