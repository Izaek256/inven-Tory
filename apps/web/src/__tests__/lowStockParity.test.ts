/**
 * Low-stock rule parity — web helper vs shared JSON vectors.
 *
 * These vectors are identical to the ones tested in services/api/tests/test_low_stock_parity.py
 * and the Rust test in apps/desktop/src-tauri/src/tests/low_stock_parity.rs.
 * All three must agree.
 */
import { describe, it, expect } from 'vitest';
import { effectiveThreshold, stockStatus, DEFAULT_LOW_STOCK_THRESHOLD } from '../utils/stockStatus';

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
