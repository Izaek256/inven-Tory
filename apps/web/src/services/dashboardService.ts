/**
 * Dashboard API service — wraps the Issue 16 endpoints + Phase 4 analytics.
 *
 * All caching is handled by React Query (staleTime 10 s).
 * The manual in-flight / cache layer has been removed — it caused double
 * caching (up to 60 s stale data) and incorrectly cached POST responses.
 */

import { api } from './apiClient';
import type {
  DashboardMetrics,
  ProductHistoryResponse,
  ProductInventoryResponse,
  ProductSearchResponse,
  StoreInventoryResponse,
  StockTrendResponse,
  CategoryDistributionResponse,
  StockStatusByCategoryResponse,
  KPIDeltasResponse,
  MostSoldExtendedResponse,
  RecentActivityResponse,
  OperationsSummaryResponse,
} from '../types/dashboard';

export async function searchProductsServer(
  query: string = '',
  page = 1,
  pageSize = 50,
): Promise<ProductSearchResponse> {
  const safePage = Math.max(1, Math.floor(page));
  const safeSize = Math.min(1000, Math.max(1, Math.floor(pageSize)));
  const offset = (safePage - 1) * safeSize;
  const params = new URLSearchParams({
    q: query,
    limit: String(safeSize),
    offset: String(offset),
  });
  return api.get<ProductSearchResponse>(`/products/search?${params.toString()}`);
}

export async function searchProducts(
  query: string = '',
  limit = 100,
  scope: 'all-stores' | '' = '',
  offset = 0,
): Promise<ProductSearchResponse> {
  const params = new URLSearchParams({ q: query, limit: String(limit), offset: String(offset) });
  if (scope) params.set('scope', scope);
  return api.get<ProductSearchResponse>(`/products/search?${params.toString()}`);
}

/** Dashboard analytics for the KPI tile grid (Phase 3, Task B). */
export async function getDashboardMetrics(storeId?: string | null): Promise<DashboardMetrics> {
  const qs = storeId ? `?store_id=${encodeURIComponent(storeId)}` : '';
  return api.get<DashboardMetrics>(`/dashboard/metrics${qs}`);
}

/** Stock trend time series (Phase 4, Task C). */
export async function getStockTrend(
  startDate?: string,
  endDate?: string,
  storeId?: string | null,
): Promise<StockTrendResponse> {
  const params = new URLSearchParams();
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);
  if (storeId) params.set('store_id', storeId);
  return api.get<StockTrendResponse>(`/dashboard/stock-trend?${params.toString()}`);
}

/** Category distribution for donut chart (Phase 4, Task D). */
export async function getCategoryDistribution(
  storeId?: string | null,
): Promise<CategoryDistributionResponse> {
  const qs = storeId ? `?store_id=${encodeURIComponent(storeId)}` : '';
  return api.get<CategoryDistributionResponse>(`/dashboard/category-distribution${qs}`);
}

/** Stock status by category for stacked bar chart (Phase 4, Task E). */
export async function getStockStatusByCategory(): Promise<StockStatusByCategoryResponse> {
  return api.get<StockStatusByCategoryResponse>('/dashboard/stock-status-by-category');
}

/** KPI period-over-period deltas (Phase 4, Task B). */
export async function getKPIDeltas(
  startDate?: string,
  endDate?: string,
  storeId?: string | null,
): Promise<KPIDeltasResponse> {
  const params = new URLSearchParams();
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);
  if (storeId) params.set('store_id', storeId);
  return api.get<KPIDeltasResponse>(`/dashboard/kpi-deltas?${params.toString()}`);
}

/** Most-sold products with trends (Phase 4, Task F). */
export async function getMostSoldExtended(
  startDate?: string,
  endDate?: string,
  limit = 10,
  storeId?: string | null,
): Promise<MostSoldExtendedResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);
  if (storeId) params.set('store_id', storeId);
  return api.get<MostSoldExtendedResponse>(`/dashboard/most-sold-extended?${params.toString()}`);
}

/** Recent activity feed (Phase 4, Task H). */
export async function getRecentActivity(
  limit = 20,
  storeId?: string | null,
): Promise<RecentActivityResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (storeId) params.set('store_id', storeId);
  return api.get<RecentActivityResponse>(`/dashboard/recent-activity?${params.toString()}`);
}

/**
 * Stock-moving operation counts for the selected period, grouped by movement
 * type — feeds the Transactions / Returns / Damage & Quarantine KPI tiles.
 */
export async function getOperationsSummary(
  startDate?: string,
  endDate?: string,
  storeId?: string | null,
): Promise<OperationsSummaryResponse> {
  const params = new URLSearchParams();
  if (startDate) params.set('start_date', startDate);
  if (endDate) params.set('end_date', endDate);
  if (storeId) params.set('store_id', storeId);
  const qs = params.toString();
  return api.get<OperationsSummaryResponse>(`/dashboard/operations-summary${qs ? `?${qs}` : ''}`);
}

export async function getProductInventory(productId: string): Promise<ProductInventoryResponse> {
  return api.get<ProductInventoryResponse>(`/products/${productId}/inventory`);
}

export async function getProductHistory(
  productId: string,
  storeId?: string,
  limit = 100,
): Promise<ProductHistoryResponse> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (storeId) params.set('store_id', storeId);
  return api.get<ProductHistoryResponse>(`/products/${productId}/history?${params.toString()}`);
}

export async function getStoreInventory(storeId: string): Promise<StoreInventoryResponse> {
  return api.get<StoreInventoryResponse>(`/stores/${storeId}/inventory`);
}

export async function getStoresInventoryBulk(
  storeIds: string[],
): Promise<StoreInventoryResponse[]> {
  if (storeIds.length === 0) return [];
  const idsParam = storeIds.map(encodeURIComponent).join(',');
  return api.get<StoreInventoryResponse[]>(`/stores/inventory/bulk?ids=${idsParam}`);
}

export interface StoreListItem {
  id: string;
  code: string;
  name: string;
  address?: string | null;
  is_active: boolean;
  is_placeholder?: boolean;
  /** Most recent accepted sync for this store (null when never synced). */
  last_sync_at?: string | null;
}

/**
 * True when the server row is an auto-provisioned sync placeholder rather than a
 * store the user actually registered.
 *
 * These are NOT dropped: a placeholder carries real stock balances and
 * transactions, so hiding it made desktop-managed stores (and their inventory)
 * vanish from the dashboard entirely. The server's healing path normally renames
 * them, but while a store is still unhealed its data must stay visible — callers
 * use `is_placeholder` to badge it as awaiting its real name.
 */
export function isStorePlaceholder(store: StoreListItem): boolean {
  return store.is_placeholder ?? store.name.startsWith('Auto Store (');
}

/**
 * Name-only variant for rows that arrive from endpoints which do not carry the
 * `is_placeholder` flag (e.g. the per-store inventory snapshots).
 */
export function isUnregisteredStoreName(name: string): boolean {
  return name.startsWith('Auto Store (');
}

/**
 * List stores for the dashboard.
 *
 * Always asks the server for placeholders too, then decides visibility here so
 * the rule lives in one place: a store is listed when it is a real store, or
 * when it is a placeholder that already holds data — hiding the latter made
 * desktop-managed stores and their inventory disappear from the dashboard.
 * Inactive stores stay in the list so the dashboard can count them.
 * `includePlaceholders` skips the client-side pass for callers wanting the raw
 * server list.
 */
export async function listStores(includePlaceholders = false): Promise<StoreListItem[]> {
  const stores = await api.get<StoreListItem[]>('/stores?include_placeholders=true');
  if (includePlaceholders) return stores;

  return stores.filter((s) => !isStorePlaceholder(s) || s.is_active !== false);
}

export async function login(
  username: string,
  password: string,
  deviceId: string,
): Promise<{ access_token: string; role: string }> {
  return api.post<{ access_token: string; role: string }>('/auth/login', {
    username,
    password,
    device_id: deviceId,
  });
}

export async function fetchMe(): Promise<{
  id: number;
  username: string;
  email: string;
  full_name: string | null;
  role: string;
  assigned_store_id: string | null;
}> {
  return api.get('/auth/me');
}
