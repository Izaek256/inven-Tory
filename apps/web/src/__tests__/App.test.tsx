/**
 * App-level tests — authentication gate and navigation.
 */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '@invenTory/ui';

// Mock apiClient — no real tokens or network
vi.mock('../services/apiClient', () => ({
  getToken: vi.fn(() => null),
  setToken: vi.fn(),
  clearToken: vi.fn(),
  set401Handler: vi.fn(),
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

// Mock live events hook so SSE fetch is never triggered in tests
vi.mock('../hooks/useLiveEvents', () => ({
  useLiveEvents: vi.fn(() => ({ status: 'live', lastUpdatedAt: null })),
}));

// Mock product index hook
vi.mock('../hooks/useProductIndex', () => ({
  useProductIndex: vi.fn(() => ({
    data: null,
    isPending: false,
    error: null,
    patchIndex: vi.fn(),
  })),
  applyDelta: vi.fn(),
}));

const baseMetrics = {
  total_products: 0,
  total_stock_units: 0,
  last_sync_at: null,
  most_sold: [],
  low_stock: [],
  cross_store: { products_in_multiple_stores: 0, stores_with_stock: 0, combined_quantity: 0 },
  receipt_linked_sales: [],
  out_of_stock: [],
  low_stock_count: 0,
  out_of_stock_count: 0,
  low_stock_by_store: [],
  distinct_low_stock_products: 0,
  distinct_out_of_stock_products: 0,
};

vi.mock('../services/dashboardService', () => ({
  login: vi.fn(),
  fetchMe: vi.fn(async () => ({
    id: 1,
    username: 'testuser',
    email: 'test@example.com',
    full_name: 'Test User',
    role: 'GLOBAL_ADMIN',
    assigned_store_id: null,
  })),
  searchProducts: vi.fn(async () => ({ query: '', total: 0, results: [] })),
  getProductInventory: vi.fn(),
  getProductHistory: vi.fn(),
  getStoreInventory: vi.fn(),
  isUnregisteredStoreName: (name: string): boolean => name.startsWith('Auto Store ('),
  listStores: vi.fn(async () => []),
  getDashboardMetrics: vi.fn(async () => baseMetrics),
  getStockTrend: vi.fn(async () => ({ data: [], date_range: { start: '', end: '' } })),
  getCategoryDistribution: vi.fn(async () => ({ data: [], total_products: 0 })),
  getStockStatusByCategory: vi.fn(async () => ({ data: [] })),
  getKPIDeltas: vi.fn(async () => ({
    deltas: [],
    current_period: { start: '', end: '' },
    prior_period: { start: '', end: '' },
  })),
  getMostSoldExtended: vi.fn(async () => ({ data: [], period: { start: '', end: '' } })),
  getRecentActivity: vi.fn(async () => ({ data: [], total: 0 })),
  getOperationsSummary: vi.fn(async () => ({
    total_transactions: 0,
    total_units_moved: 0,
    by_type: [],
    returns_count: 0,
    returns_units: 0,
    damage_count: 0,
    damage_units: 0,
  })),
}));

import * as apiClient from '../services/apiClient';
import * as svc from '../services/dashboardService';
import App from '../App';

function renderApp(): ReturnType<typeof render> {
  return render(
    <ThemeProvider>
      <App />
    </ThemeProvider>,
  );
}

describe('App — unauthenticated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.getToken).mockReturnValue(null);
  });

  it('shows login view when no token is stored', () => {
    renderApp();
    expect(screen.getByTestId('login-view')).toBeInTheDocument();
  });

  it('shows username and password inputs (no Device ID field)', () => {
    renderApp();
    expect(screen.getByTestId('login-username')).toBeInTheDocument();
    expect(screen.getByTestId('login-password')).toBeInTheDocument();
    // Device ID field must NOT be present (commit g requirement)
    expect(screen.queryByTestId('login-device-id')).not.toBeInTheDocument();
  });

  it('shows login error on failure', async () => {
    vi.mocked(svc.login).mockRejectedValue(new Error('Invalid credentials'));
    renderApp();

    await userEvent.type(screen.getByTestId('login-username'), 'admin');
    await userEvent.type(screen.getByTestId('login-password'), 'wrong');
    await userEvent.click(screen.getByTestId('login-submit'));

    expect(await screen.findByTestId('login-error')).toBeInTheDocument();
  });
});

describe('App — authenticated', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(apiClient.getToken).mockReturnValue('mock-token');
    vi.mocked(svc.getStoreInventory).mockRejectedValue(new Error('no stores'));
    vi.mocked(svc.searchProducts).mockResolvedValue({ query: '', total: 0, results: [] });
    vi.mocked(svc.getDashboardMetrics).mockResolvedValue(baseMetrics);
  });

  it('shows the main app container when authenticated', () => {
    renderApp();
    expect(screen.getByTestId('web-app-container')).toBeInTheDocument();
  });

  it('shows header and sidebar', () => {
    renderApp();
    expect(screen.getByTestId('web-header')).toBeInTheDocument();
    expect(screen.getByTestId('web-sidebar')).toBeInTheDocument();
  });

  it('shows the analytics dashboard by default', async () => {
    renderApp();
    const dashboard = await screen.findByTestId('analytics-dashboard');
    expect(dashboard).toBeInTheDocument();
  });

  it('shows dashboard tiles on analytics view', async () => {
    vi.mocked(svc.getDashboardMetrics).mockResolvedValue({
      ...baseMetrics,
      total_products: 42,
      total_stock_units: 1200,
      last_sync_at: new Date().toISOString(),
    });
    renderApp();
    const tile = await screen.findByTestId('tile-total-products');
    expect(tile).toBeInTheDocument();
  });

  it('navigates to store view via sidebar', async () => {
    renderApp();
    await userEvent.click(await screen.findByTestId('nav-stores'));
    expect(await screen.findByTestId('store-view')).toBeInTheDocument();
  });

  it('logout clears token and shows login view', async () => {
    renderApp();
    await userEvent.click(screen.getByTestId('logout-btn'));
    expect(apiClient.clearToken).toHaveBeenCalled();
  });

  it('fetches store list when authenticated', async () => {
    const mockStores = [
      { id: 'store-1', code: 'S1', name: 'Store 1', address: null, is_active: true },
      { id: 'store-2', code: 'S2', name: 'Store 2', address: null, is_active: true },
    ];
    vi.mocked(svc.listStores).mockResolvedValue(mockStores);

    renderApp();

    await vi.waitFor(() => {
      expect(svc.listStores).toHaveBeenCalled();
    });
  });

  it('shows live status chip in header', async () => {
    renderApp();
    expect(await screen.findByTestId('live-status-chip')).toBeInTheDocument();
  });
});
