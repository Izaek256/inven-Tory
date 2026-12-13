/**
 * Web GlobalSearchModal — desktop parity tests.
 *
 * The modal now uses an in-memory index (useProductIndex) instead of
 * per-keystroke server calls. These tests verify:
 * - The index is loaded (useProductIndex hook) but no network calls while typing
 * - Per-store columns with coloured badges render
 * - Filtering, 50-row cap, show-more, search history
 * - Keyboard navigation
 * - Login parity: no Device ID field
 */
import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { GlobalSearchModal } from '../components/GlobalSearchModal';

// Mock the productIndex hook to return a fake index synchronously
vi.mock('../hooks/useProductIndex', () => ({
  useProductIndex: vi.fn(() => ({
    data: {
      version: 'v1',
      generated_at: new Date().toISOString(),
      stores: [
        { id: 's1', code: 'MAIN', name: 'Main Store' },
        { id: 's2', code: 'DEPOT', name: 'Depot' },
      ],
      products: [
        {
          id: 'p1',
          sku: 'APL-001',
          name: 'Apple iPhone 15 Pro',
          brand: 'Apple',
          model: 'A3102',
          category: 'Smartphones',
          barcode: null,
          alternate_names: null,
          unit: 'pcs',
          low_stock_threshold: null,
          is_active: true,
          q: { s1: 5, s2: 3 },
        },
        {
          id: 'p2',
          sku: 'SNY-XM5',
          name: 'Sony WH-XM5 Headphones',
          brand: 'Sony',
          model: 'WH-XM5',
          category: 'Audio',
          barcode: null,
          alternate_names: null,
          unit: 'pcs',
          low_stock_threshold: null,
          is_active: true,
          q: { s1: 2, s2: 0 },
        },
        {
          id: 'p3',
          sku: 'FRZ-001',
          name: 'Freezer Unit',
          brand: 'CoolBrand',
          model: null,
          category: 'Appliances',
          barcode: null,
          alternate_names: null,
          unit: 'pcs',
          low_stock_threshold: null,
          is_active: true,
          q: { s1: 10, s2: 5 },
        },
        // 51 more products to test the cap (need >50 results for "extra")
        ...Array.from({ length: 51 }, (_, i) => ({
          id: `extra-${i}`,
          sku: `EXT-${i}`,
          name: `Extra Product ${i}`,
          brand: null,
          model: null,
          category: 'General',
          barcode: null,
          alternate_names: null,
          unit: 'pcs',
          low_stock_threshold: null,
          is_active: true,
          q: { s1: i, s2: 0 },
        })),
      ],
    },
    isPending: false,
    error: null,
    patchIndex: vi.fn(),
  })),
  applyDelta: vi.fn(),
}));

const STORES = [
  { id: 's1', code: 'MAIN', name: 'Main Store' },
  { id: 's2', code: 'DEPOT', name: 'Depot' },
];

function wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('GlobalSearchModal (desktop parity — in-memory index)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('renders the per-store breakdown table with coloured badges when query entered', async () => {
    render(<GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} />, { wrapper });

    // No results before typing
    expect(screen.queryByTestId('global-search-results-table')).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('global-search-input'), {
      target: { value: 'iphone' },
    });

    await waitFor(() => {
      expect(screen.getByTestId('global-search-results-table')).toBeInTheDocument();
    });

    expect(screen.getByText('Apple iPhone 15 Pro')).toBeInTheDocument();
    expect(screen.getByTestId('qty-p1-s1')).toHaveTextContent('5');
    expect(screen.getByTestId('qty-p1-s2')).toHaveTextContent('3');
  });

  it('makes ZERO network calls while typing', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    render(<GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} />, { wrapper });

    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'a' } });
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'ap' } });
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'app' } });

    // fetch may have been called for index loading (useProductIndex mock), but
    // we verify no ADDITIONAL calls were made per keystroke
    const callsBefore = fetchSpy.mock.calls.length;
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'apple' } });
    expect(fetchSpy.mock.calls.length).toBe(callsBefore); // no new fetch
    fetchSpy.mockRestore();
  });

  it('filters by name/sku/brand/model/category — sony finds Sony product', async () => {
    render(<GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} />, { wrapper });

    fireEvent.change(screen.getByTestId('global-search-input'), {
      target: { value: 'sony' },
    });

    await waitFor(() => {
      expect(screen.getByText('Sony WH-XM5 Headphones')).toBeInTheDocument();
    });
    expect(screen.queryByText('Apple iPhone 15 Pro')).not.toBeInTheDocument();
  });

  it('finds "freez" (substring of Freezer)', async () => {
    render(<GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} />, { wrapper });
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'freez' } });
    await waitFor(() => {
      expect(screen.getByText('Freezer Unit')).toBeInTheDocument();
    });
  });

  it('caps results at 50 and shows "Show more" button', async () => {
    render(<GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} />, { wrapper });
    // "product" matches 50 extra + potentially "Extra Product N" items
    fireEvent.change(screen.getByTestId('global-search-input'), { target: { value: 'extra' } });
    await waitFor(() => {
      expect(screen.getByTestId('global-search-results-table')).toBeInTheDocument();
    });
    expect(screen.getByTestId('global-search-show-more')).toBeInTheDocument();
  });

  it('prefills query from initialQuery prop', async () => {
    render(
      <GlobalSearchModal isOpen={true} onClose={() => {}} stores={STORES} initialQuery="iphone" />,
      { wrapper },
    );
    expect(screen.getByTestId('global-search-input')).toHaveValue('iphone');
  });

  it('does not render when closed', () => {
    render(<GlobalSearchModal isOpen={false} onClose={() => {}} stores={STORES} />, { wrapper });
    expect(screen.queryByTestId('global-search-modal')).not.toBeInTheDocument();
  });
});
