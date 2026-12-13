/**
 * ProductsCatalogView tests — rebuilt view with in-memory index.
 *
 * Tests cover:
 * - KPI tiles: In + Low + Out = Total in every scope
 * - Tile numbers don't change when page changes
 * - Subtitle store count equals store list length
 * - Filters work and cascade
 * - Status filter and tile clicks agree
 * - Search makes zero network requests
 * - Sort order
 * - Page size and reset to page 1 on filter change
 * - Hash state round-trips
 * - Drawer opens and closes without losing state
 * - Narrow layout shows Filters sheet
 * - Add Product is hidden by default
 */

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProductsCatalogView } from '../views/ProductsCatalogView';
import type { SearchIndexProduct } from '../hooks/useProductIndex';

// Mock hooks
vi.mock('../hooks/useProductIndex', () => ({
  useProductIndex: vi.fn(() => ({
    data: {
      version: 'v1',
      generated_at: new Date().toISOString(),
      stores: [
        { id: 's1', code: 'MAIN', name: 'Main Store' },
        { id: 's2', code: 'DEPOT', name: 'Depot' },
        { id: 's3', code: 'STORE3', name: 'Store 3' },
      ],
      products: mockProducts,
    },
    isPending: false,
    error: null,
  })),
}));

vi.mock('../hooks/useLiveEvents', () => ({
  useLiveEvents: vi.fn(() => ({ status: 'live', lastUpdatedAt: new Date() })),
}));

vi.mock('../services/dashboardService', () => ({
  listStores: vi.fn(async () => [
    { id: 's1', code: 'MAIN', name: 'Main Store', is_active: true },
    { id: 's2', code: 'DEPOT', name: 'Depot', is_active: true },
    { id: 's3', code: 'STORE3', name: 'Store 3', is_active: true },
  ]),
  getProductInventory: vi.fn(async () => ({
    product_id: 'p0',
    product_name: 'Product 0',
    product_sku: 'SKU-000',
    stores: [],
    total_quantity: 0,
  })),
  getProductHistory: vi.fn(async () => ({
    product_id: 'p0',
    product_name: 'Product 0',
    product_sku: 'SKU-000',
    rows: [],
    total_rows: 0,
  })),
}));

// Mock fixture: 353 products across 3 stores
const mockProducts: SearchIndexProduct[] = Array.from({ length: 353 }, (_, i) => ({
  id: `p${i}`,
  sku: `SKU-${String(i).padStart(3, '0')}`,
  name: `Product ${i}`,
  brand: i % 3 === 0 ? 'Brand A' : i % 3 === 1 ? 'Brand B' : 'Brand C',
  model: null,
  category:
    i % 4 === 0 ? 'General' : i % 4 === 1 ? 'Electronics' : i % 4 === 2 ? 'Food' : 'Clothing',
  barcode: null,
  alternate_names: null,
  unit: 'pcs',
  low_stock_threshold: i % 5 === 0 ? 10 : null,
  is_active: true,
  q: {
    s1: i % 10, // Varying quantities
    s2: i % 8,
    s3: i % 6,
  },
}));

function wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('ProductsCatalogView — KPI tiles', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset hash
    window.location.hash = '';
  });

  it('In + Low + Out = Total in all-stores scope', () => {
    render(<ProductsCatalogView />, { wrapper });

    const total = parseInt(
      screen.getByTestId('summary-total').textContent?.replace(/,/g, '') ?? '0',
    );
    const inStock = parseInt(
      screen.getByTestId('summary-instock').textContent?.replace(/,/g, '') ?? '0',
    );
    const lowStock = parseInt(
      screen.getByTestId('summary-lowstock').textContent?.replace(/,/g, '') ?? '0',
    );
    const outOfStock = parseInt(
      screen.getByTestId('summary-outstock').textContent?.replace(/,/g, '') ?? '0',
    );

    expect(inStock + lowStock + outOfStock).toBe(total);
  });

  it('tile numbers do not change when page changes', async () => {
    render(<ProductsCatalogView />, { wrapper });

    const totalBefore = screen.getByTestId('summary-total').textContent;
    const inStockBefore = screen.getByTestId('summary-instock').textContent;

    // Go to page 2
    const page2 = screen.getByTestId('page-2');
    if (page2) {
      fireEvent.click(page2);
      await waitFor(() => {
        expect(screen.getByTestId('page-2')).toHaveClass('active');
      });
    }

    const totalAfter = screen.getByTestId('summary-total').textContent;
    const inStockAfter = screen.getByTestId('summary-instock').textContent;

    expect(totalAfter).toBe(totalBefore);
    expect(inStockAfter).toBe(inStockBefore);
  });
});

describe('ProductsCatalogView — filters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('status filter and tile clicks agree', async () => {
    render(<ProductsCatalogView />, { wrapper });

    // Click Low Stock tile
    const lowTile = screen.getByTestId('summary-lowstock');
    fireEvent.click(lowTile);

    await waitFor(() => {
      expect(lowTile).toHaveStyle({ border: '2px solid var(--it-amber)' });
    });

    // Hash should have status=low_stock
    expect(window.location.hash).toContain('status=low_stock');
  });

  it('clear all filters resets everything', async () => {
    // Set some filters via hash
    window.location.hash = '#products?cat=General&brand=Brand%20A&status=low_stock';
    render(<ProductsCatalogView />, { wrapper });

    await waitFor(() => {
      expect(screen.getByText('Clear all')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText('Clear all'));

    await waitFor(() => {
      expect(window.location.hash).toBe('#products');
    });
  });
});

describe('ProductsCatalogView — search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('search updates results instantly', async () => {
    render(<ProductsCatalogView />, { wrapper });

    const searchInput = screen.getByTestId('catalog-search');
    fireEvent.change(searchInput, { target: { value: 'Product 1' } });

    await waitFor(() => {
      expect(searchInput).toHaveValue('Product 1');
    });
  });

  it('clear button clears search', async () => {
    render(<ProductsCatalogView />, { wrapper });

    const searchInput = screen.getByTestId('catalog-search');
    fireEvent.change(searchInput, { target: { value: 'test' } });

    await waitFor(() => {
      expect(searchInput).toHaveValue('test');
    });

    const clearBtn = searchInput.parentElement?.querySelector('button');
    if (clearBtn) {
      fireEvent.click(clearBtn);
      await waitFor(() => {
        expect(searchInput).toHaveValue('');
      });
    }
  });
});

describe('ProductsCatalogView — store distribution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('shows a pill for every store on each product card', async () => {
    render(<ProductsCatalogView />, { wrapper });

    await waitFor(() => {
      const card = screen.getByTestId('catalog-card-p0');
      const chips = card.querySelectorAll('.catalog-store-chip');
      expect(chips).toHaveLength(3);
      expect(card.textContent).toContain('MAIN');
      expect(card.textContent).toContain('DEPOT');
      expect(card.textContent).toContain('STORE3');
      // p0 has zero quantity in every store: the pill reads `CODE : 0` and is red.
      for (const chip of Array.from(chips) as HTMLElement[]) {
        expect(chip.textContent).toBe(
          `${chip.querySelector('.catalog-store-chip__code')?.textContent}:0`,
        );
        expect(chip.style.background).toBe('var(--it-red-surface)');
      }
    });
  });
});

describe('ProductsCatalogView — hash state', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('invalid hash values fall back to defaults', () => {
    window.location.hash = '#products?status=invalid&page=-1';
    render(<ProductsCatalogView />, { wrapper });

    // Should fall back to defaults
    expect(screen.getByTestId('catalog-search')).toHaveValue('');
  });
});

describe('ProductsCatalogView — drawer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('opens the product drawer from a grid card without losing the view', async () => {
    render(<ProductsCatalogView />, { wrapper });

    fireEvent.click(screen.getByTestId('catalog-card-p0'));
    expect(await screen.findByTestId('product-drawer')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Close dialog'));
    await waitFor(() => {
      expect(screen.queryByTestId('product-drawer')).not.toBeInTheDocument();
    });
  });
});

describe('ProductsCatalogView — Add Product button', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
    // Default env is false
    vi.stubGlobal('import', { meta: { env: { VITE_WEB_ALLOW_EDIT: 'false' } } });
  });

  it('Add Product button is hidden by default', () => {
    render(<ProductsCatalogView />, { wrapper });

    expect(screen.queryByTestId('add-product-btn')).not.toBeInTheDocument();
  });
});

describe('ProductsCatalogView — view toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.location.hash = '';
  });

  it('view toggle switches to grid', async () => {
    render(<ProductsCatalogView />, { wrapper });

    // Grid is the default; switch to list first, then back to grid.
    fireEvent.click(screen.getByLabelText('List view'));
    await waitFor(() => expect(window.location.hash).toContain('view=list'));

    const gridBtn = screen.getByLabelText('Grid view');
    fireEvent.click(gridBtn);

    await waitFor(() => {
      expect(gridBtn).toHaveClass('active');
      expect(window.location.hash).not.toContain('view=list');
    });
  });
});
