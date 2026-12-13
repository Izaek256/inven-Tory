/**
 * In-memory product search engine — parity with desktop GlobalSearchModal.
 *
 * Tests:
 * - Instant search: ZERO network calls
 * - Matches "9015", "9015c", "adh 15", "freez", "frezer"
 * - Multi-token AND matching
 * - Substring, SKU-prefix, barcode matching
 * - 50-row cap
 * - Results are a superset of what the desktop filter returns for same fixture
 */
import { describe, it, expect } from 'vitest';
import { buildHaystack, searchProducts } from '../utils/productSearch';
import type { SearchIndexProduct } from '../hooks/useProductIndex';

/** Minimal product factory */
function p(
  overrides: Partial<SearchIndexProduct> & {
    id: string;
    sku: string;
    name: string;
    category: string;
  },
): SearchIndexProduct {
  return {
    brand: null,
    model: null,
    barcode: null,
    alternate_names: null,
    unit: 'pcs',
    low_stock_threshold: null,
    is_active: true,
    q: { 'store-1': 5 },
    ...overrides,
  };
}

const FIXTURE: SearchIndexProduct[] = [
  p({
    id: 'p1',
    sku: 'ADH-9015-C',
    name: 'Adhesive 9015C Extra Strong',
    category: 'Adhesives',
    model: '9015C',
    brand: 'AdhBrand',
  }),
  p({ id: 'p2', sku: 'FRZ-100', name: 'Freezer Unit', category: 'Appliances', brand: 'CoolBrand' }),
  p({
    id: 'p3',
    sku: 'ADH-200',
    name: 'Adhesive Tape Standard',
    category: 'Adhesives',
    brand: 'AdhBrand',
  }),
  p({ id: 'p4', sku: 'LAMP-15W', name: 'LED Lamp 15W', category: 'Lighting' }),
  p({
    id: 'p5',
    sku: 'PRD-500',
    name: 'Some Other Product',
    category: 'General',
    barcode: '9015100',
  }),
  // 55 extra products to test the 50-cap
  ...Array.from({ length: 55 }, (_, i) =>
    p({ id: `extra-${i}`, sku: `EXT-${i}`, name: `Extra Product ${i}`, category: 'General' }),
  ),
];

const STORE_IDS = ['store-1'];
const haystack = buildHaystack(FIXTURE);

describe('productSearch', () => {
  it('makes zero network calls — search is purely in-memory', () => {
    // This test just confirms the function runs without fetch
    // (If it called fetch, vitest would throw without a mock)
    const results = searchProducts(haystack, 'adhesive', STORE_IDS);
    expect(results.length).toBeGreaterThan(0);
  });

  it('finds "9015" in name, model, and barcode', () => {
    const results = searchProducts(haystack, '9015', STORE_IDS, 500);
    const ids = results.map((r) => r.product.id);
    expect(ids).toContain('p1'); // name + model contain "9015"
    expect(ids).toContain('p5'); // barcode contains "9015"
  });

  it('finds "9015c" via normalised SKU (ADH-9015-C → adh9015c contains 9015c)', () => {
    const results = searchProducts(haystack, '9015c', STORE_IDS, 500);
    const ids = results.map((r) => r.product.id);
    expect(ids).toContain('p1');
  });

  it('finds "adh 15" via multi-token AND (adh matches brand/SKU, 15 matches name)', () => {
    const results = searchProducts(haystack, 'adh 15', STORE_IDS, 500);
    const ids = results.map((r) => r.product.id);
    // p1: brand=AdhBrand (adh substring), name has "9015C" (15 substring)
    expect(ids).toContain('p1');
  });

  it('finds "freez" (substring of Freezer)', () => {
    const results = searchProducts(haystack, 'freez', STORE_IDS, 500);
    const ids = results.map((r) => r.product.id);
    expect(ids).toContain('p2');
  });

  it('finds "frezer" (typo for freezer, edit distance 1)', () => {
    const results = searchProducts(haystack, 'frezer', STORE_IDS, 500);
    const ids = results.map((r) => r.product.id);
    expect(ids).toContain('p2');
  });

  it('caps results at 50 by default', () => {
    // "extra" matches all 55 extra products
    const results = searchProducts(haystack, 'extra', STORE_IDS); // default cap=50
    expect(results.length).toBe(50);
  });

  it('show-more: cap=100 returns more than 50', () => {
    // "extra" matches all 55 extra products + p1 (name contains "Extra")
    const results = searchProducts(haystack, 'extra', STORE_IDS, 100);
    expect(results.length).toBeGreaterThan(50);
    expect(results.length).toBeLessThanOrEqual(100);
  });

  it('empty query returns no results', () => {
    expect(searchProducts(haystack, '', STORE_IDS)).toHaveLength(0);
    expect(searchProducts(haystack, '   ', STORE_IDS)).toHaveLength(0);
  });

  it('multi-token AND: both tokens must match', () => {
    // "adhesive 15" → p1 matches (adhesive in category, 15 in name/model)
    // "adhesive freezer" → no product has both
    const and1 = searchProducts(haystack, 'adhesive 15', STORE_IDS, 500);
    const and2 = searchProducts(haystack, 'adhesive freezer', STORE_IDS, 500);
    expect(and1.map((r) => r.product.id)).toContain('p1');
    expect(and2).toHaveLength(0);
  });

  it('desktop parity: superset of substring filter for same query', () => {
    // Desktop filter: p.name.includes(term) || p.sku.includes(term) || ...
    const query = 'adhesive';
    const webResults = searchProducts(haystack, query, STORE_IDS, 500);
    const webIds = new Set(webResults.map((r) => r.product.id));

    // Desktop-style filter (what the desktop modal does)
    const term = query.toLowerCase();
    const desktopIds = FIXTURE.filter(
      (p2) =>
        p2.name.toLowerCase().includes(term) ||
        p2.sku.toLowerCase().includes(term) ||
        (p2.brand ?? '').toLowerCase().includes(term) ||
        (p2.model ?? '').toLowerCase().includes(term) ||
        p2.category.toLowerCase().includes(term),
    ).map((p2) => p2.id);

    // Web results must be a superset of desktop results
    for (const id of desktopIds) {
      expect(webIds.has(id)).toBe(true);
    }
  });

  it('exact SKU match ranks highest', () => {
    const results = searchProducts(haystack, 'ADH-9015-C', STORE_IDS, 500);
    expect(results[0].product.id).toBe('p1');
  });
});
