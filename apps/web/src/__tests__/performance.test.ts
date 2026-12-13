/**
 * Performance test for Products view with 10,000 products.
 *
 * Measures:
 * - Keystroke (search) time
 * - Filter change time
 * - Sort time
 *
 * Target: < 50 ms for each operation.
 */

/* eslint-disable no-console -- benchmark output is the point of this file */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildHaystack, searchProducts } from '../utils/productSearch';
import { productLevelStatus } from '../utils/stockStatus';
import type { SearchIndexProduct } from '../hooks/useProductIndex';

// Generate 10,000 products
function generateProducts(count: number): SearchIndexProduct[] {
  const categories = [
    'General',
    'Electronics',
    'Food',
    'Clothing',
    'Tools',
    'Toys',
    'Books',
    'Health',
  ];
  const brands = ['Brand A', 'Brand B', 'Brand C', 'Brand D', 'Brand E'];
  const stores = ['s1', 's2', 's3', 's4', 's5'];

  return Array.from({ length: count }, (_, i) => ({
    id: `p${i}`,
    sku: `SKU-${String(i).padStart(5, '0')}`,
    name: `Product ${i}`,
    brand: brands[i % brands.length],
    model: i % 10 === 0 ? `M${i}` : null,
    category: categories[i % categories.length],
    barcode: i % 100 === 0 ? `BAR${i}` : null,
    alternate_names: i % 50 === 0 ? `Alt ${i}` : null,
    unit: 'pcs',
    low_stock_threshold: i % 20 === 0 ? 10 : null,
    is_active: true,
    q: Object.fromEntries(stores.map((sid) => [sid, (i * (stores.indexOf(sid) + 1)) % 100])),
  }));
}

describe('ProductsCatalogView — performance with 10,000 products', () => {
  let products: SearchIndexProduct[];
  let haystack: ReturnType<typeof buildHaystack>;
  let storeIds: string[];

  beforeEach(() => {
    products = generateProducts(10_000);
    haystack = buildHaystack(products);
    storeIds = ['s1', 's2', 's3', 's4', 's5'];
  });

  it('keystroke search < 25 ms (50-row global search)', () => {
    // Budget is one frame on a dev machine (well under 16 ms); 25 ms leaves room
    // for slow shared CI runners. Warm up first, then take the best of 5.
    searchProducts(haystack, 'Product 1', storeIds, 50);
    let elapsed = Number.POSITIVE_INFINITY;
    let found = 0;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      found = searchProducts(haystack, 'Product 1', storeIds, 50).length;
      elapsed = Math.min(elapsed, performance.now() - start);
    }

    console.log(`Search with 10,000 products: ${elapsed.toFixed(2)} ms, found ${found} results`);
    expect(elapsed).toBeLessThan(25);
  });

  it('filter by category < 50 ms', () => {
    let elapsed = Number.POSITIVE_INFINITY;
    let filtered: typeof products = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      filtered = products.filter((p) => p.category === 'Electronics');
      elapsed = Math.min(elapsed, performance.now() - start);
    }

    console.log(
      `Category filter with 10,000 products: ${elapsed.toFixed(2)} ms, found ${filtered.length} results`,
    );
    expect(elapsed).toBeLessThan(50);
  });

  it('sort by name < 50 ms', () => {
    // Best of 3 so a busy CI machine does not fail on a scheduling hiccup.
    let elapsed = Number.POSITIVE_INFINITY;
    let sorted: typeof products = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      sorted = [...products].sort((a, b) => a.name.localeCompare(b.name));
      elapsed = Math.min(elapsed, performance.now() - start);
    }
    expect(sorted.length).toBe(10_000);

    console.log(`Sort by name with 10,000 products: ${elapsed.toFixed(2)} ms`);
    expect(elapsed).toBeLessThan(50);
  });

  it('compute KPIs < 50 ms', () => {
    let elapsed = Number.POSITIVE_INFINITY;
    let total = 0;
    let inStock = 0;
    let lowStock = 0;
    let outOfStock = 0;

    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      total = 0;
      inStock = 0;
      lowStock = 0;
      outOfStock = 0;
      for (const p of products) {
        total++;
        const status = productLevelStatus(p.q, p.low_stock_threshold, null);
        if (status === 'in_stock') inStock++;
        else if (status === 'low_stock') lowStock++;
        else outOfStock++;
      }
      elapsed = Math.min(elapsed, performance.now() - start);
    }

    console.log(`KPI computation with 10,000 products: ${elapsed.toFixed(2)} ms`);
    console.log(`Total: ${total}, In: ${inStock}, Low: ${lowStock}, Out: ${outOfStock}`);
    expect(elapsed).toBeLessThan(50);
    expect(inStock + lowStock + outOfStock).toBe(total);
  });

  it('haystack build < 100 ms', () => {
    const start = performance.now();
    const freshHaystack = buildHaystack(products);
    const elapsed = performance.now() - start;

    console.log(`Haystack build with 10,000 products: ${elapsed.toFixed(2)} ms`);
    expect(elapsed).toBeLessThan(100);
    expect(freshHaystack.length).toBe(10_000);
  });
});
