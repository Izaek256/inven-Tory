/**
 * Low-stock rule parity — web helper vs shared JSON vectors.
 *
 * These vectors are identical to the ones tested in services/api/tests/test_low_stock_parity.py
 * and the Rust test in apps/desktop/src-tauri/src/tests/low_stock_parity.rs.
 * All three must agree.
 */
import { describe, it, expect } from 'vitest';
import {
  effectiveThreshold,
  stockStatus,
  productLevelStatus,
  DEFAULT_LOW_STOCK_THRESHOLD,
} from '../utils/stockStatus';

const DEFAULT = DEFAULT_LOW_STOCK_THRESHOLD; // 5

const CASES = [
  {
    id: 'null-threshold-qty-0',
    productThreshold: null,
    qty: 0,
    expectedStatus: 'out_of_stock',
    expectedThreshold: DEFAULT,
  },
  {
    id: 'null-threshold-qty-1',
    productThreshold: null,
    qty: 1,
    expectedStatus: 'low_stock',
    expectedThreshold: DEFAULT,
  },
  {
    id: 'null-threshold-qty-4',
    productThreshold: null,
    qty: 4,
    expectedStatus: 'low_stock',
    expectedThreshold: DEFAULT,
  },
  {
    id: 'null-threshold-qty-5',
    productThreshold: null,
    qty: 5,
    expectedStatus: 'in_stock',
    expectedThreshold: DEFAULT,
  },
  {
    id: 'null-threshold-qty-6',
    productThreshold: null,
    qty: 6,
    expectedStatus: 'in_stock',
    expectedThreshold: DEFAULT,
  },
  {
    id: 'threshold-10-qty-8',
    productThreshold: 10,
    qty: 8,
    expectedStatus: 'low_stock',
    expectedThreshold: 10,
  },
  {
    id: 'threshold-10-qty-10',
    productThreshold: 10,
    qty: 10,
    expectedStatus: 'in_stock',
    expectedThreshold: 10,
  },
  {
    id: 'threshold-10-qty-0',
    productThreshold: 10,
    qty: 0,
    expectedStatus: 'out_of_stock',
    expectedThreshold: 10,
  },
  {
    id: 'threshold-1-qty-1',
    productThreshold: 1,
    qty: 1,
    expectedStatus: 'in_stock',
    expectedThreshold: 1,
  },
  {
    id: 'threshold-1-qty-0',
    productThreshold: 1,
    qty: 0,
    expectedStatus: 'out_of_stock',
    expectedThreshold: 1,
  },
];

describe('stockStatus — shared parity vectors', () => {
  for (const c of CASES) {
    it(c.id, () => {
      const eff = effectiveThreshold(c.productThreshold);
      expect(eff).toBe(c.expectedThreshold);
      const status = stockStatus(c.qty, eff);
      expect(status).toBe(c.expectedStatus);
    });
  }
});

describe('multi-store scenarios', () => {
  it('low at MAIN (qty=3), fine at DEPOT (qty=10) — only MAIN is low', () => {
    const threshold = effectiveThreshold(null); // default 5
    expect(stockStatus(3, threshold)).toBe('low_stock');
    expect(stockStatus(10, threshold)).toBe('in_stock');
  });

  it('out at MAIN (qty=0), low at DEPOT (qty=2)', () => {
    const threshold = effectiveThreshold(null);
    expect(stockStatus(0, threshold)).toBe('out_of_stock');
    expect(stockStatus(2, threshold)).toBe('low_stock');
  });
});

describe('productLevelStatus — Products view aggregation', () => {
  it('single store scope returns that store status', () => {
    const quantities = { 'store-1': 10, 'store-2': 0 };
    expect(productLevelStatus(quantities, null, 'store-1')).toBe('in_stock');
    expect(productLevelStatus(quantities, null, 'store-2')).toBe('out_of_stock');
  });

  it('all stores: out if total <= 0', () => {
    const quantities = { 'store-1': 0, 'store-2': 0 };
    expect(productLevelStatus(quantities, null, null)).toBe('out_of_stock');
  });

  it('all stores: low if ANY tracked store is low or out', () => {
    const quantities = { 'store-1': 10, 'store-2': 3 }; // 3 < default 5
    expect(productLevelStatus(quantities, null, null)).toBe('low_stock');
  });

  it('all stores: in stock only if all tracked stores are in stock', () => {
    const quantities = { 'store-1': 10, 'store-2': 8 };
    expect(productLevelStatus(quantities, null, null)).toBe('in_stock');
  });

  it('all stores: respects per-product threshold', () => {
    const quantities = { 'store-1': 10, 'store-2': 8 };
    expect(productLevelStatus(quantities, 15, null)).toBe('low_stock'); // both < 15
  });

  it('all stores: no tracked stores = out of stock', () => {
    expect(productLevelStatus({}, null, null)).toBe('out_of_stock');
  });

  it('all stores: tracked store with qty 0 counts as tracked', () => {
    const quantities = { 'store-1': 0, 'store-2': 10 };
    expect(productLevelStatus(quantities, null, null)).toBe('low_stock'); // store-1 is out
  });
});
