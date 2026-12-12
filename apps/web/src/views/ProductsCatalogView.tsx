/**
 * Products view — rebuilt for speed, accuracy, and responsiveness.
 *
 * Data model:
 * - Uses in-memory product index (useProductIndex) for instant search/filter/sort
 * - KPI tiles computed from whole catalogue slice, not current page
 * - Store columns from real store list, not page rows
 * - All filters work with cascading counts
 * - URL hash state for shareable links
 * - Live events integration with cell flash
 * - Drawer for product details (doesn't lose scroll/filters)
 * - Responsive using container queries
 * - Add Product button hidden by default (VITE_WEB_ALLOW_EDIT=false)
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, EmptyState, Skeleton } from '@invenTory/ui';
import {
  Eye,
  Package,
  Search,
  SlidersHorizontal,
  List,
  LayoutGrid,
  Plus,
  Store as StoreIcon,
  X,
  Filter,
} from 'lucide-react';
import { listStores, type StoreListItem } from '../services/dashboardService';
import { InventoryPanel } from '../components/InventoryPanel';
import { useProductIndex, type SearchIndexProduct } from '../hooks/useProductIndex';
import { useLiveEvents } from '../hooks/useLiveEvents';
import { buildHaystack, searchProducts } from '../utils/productSearch';
import { productLevelStatus, type StockStatus } from '../utils/stockStatus';
import { useProductsHashState } from '../utils/urlHashState';

const DEFAULT_PAGE_SIZE = 50;
const PAGE_SIZE_OPTIONS = [25, 50, 100, 'all'] as const;

type PageSizeOption = (typeof PAGE_SIZE_OPTIONS)[number];

interface FilterOption {
  value: string;
  label: string;
  count: number;
}

interface KPIData {
  total: number;
  inStock: number;
  lowStock: number;
  outOfStock: number;
  lowStockByStore: string; // compact breakdown for all-stores scope
}

/** Compute KPIs from the filtered product set (whole catalogue slice). */
function computeKPIs(products: SearchIndexProduct[], storeScope: string | null): KPIData {
  let total = 0;
  let inStock = 0;
  let lowStock = 0;
  let outOfStock = 0;
  const lowByStoreMap = new Map<string, number>();

  for (const p of products) {
    total++;
    const status = productLevelStatus(p.q, p.low_stock_threshold, storeScope);
    if (status === 'in_stock') inStock++;
    else if (status === 'low_stock') {
      lowStock++;
      // Track low stores for breakdown (all-stores scope only)
      if (!storeScope) {
        for (const [sid, qty] of Object.entries(p.q)) {
          const threshold = p.low_stock_threshold ?? 5;
          if (qty < threshold && qty > 0) {
            lowByStoreMap.set(sid, (lowByStoreMap.get(sid) ?? 0) + 1);
          }
        }
      }
    } else outOfStock++;
  }

  // Build compact breakdown (store name: count, truncated)
  let lowStockByStore = '';
  if (!storeScope && lowByStoreMap.size > 0) {
    const entries = [...lowByStoreMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([sid, count]) => `${sid} ${count}`)
      .join(' · ');
    lowStockByStore = entries;
  }

  return { total, inStock, lowStock, outOfStock, lowStockByStore };
}

/** Extract unique categories with counts from filtered products. */
function getCategoryOptions(products: SearchIndexProduct[]): FilterOption[] {
  const counts = new Map<string, number>();
  for (const p of products) {
    counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
  }
  return [
    { value: 'all', label: 'All Categories', count: products.length },
    ...[...counts.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** Extract unique brands with counts from filtered products. */
function getBrandOptions(products: SearchIndexProduct[]): FilterOption[] {
  const counts = new Map<string, number>();
  for (const p of products) {
    if (p.brand) {
      counts.set(p.brand, (counts.get(p.brand) ?? 0) + 1);
    }
  }
  return [
    { value: 'all', label: 'All Brands', count: products.length },
    ...[...counts.entries()]
      .map(([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** Extract store options from store list. */
function getStoreOptions(stores: StoreListItem[], products: SearchIndexProduct[]): FilterOption[] {
  const counts = new Map<string, number>();
  for (const p of products) {
    for (const sid of Object.keys(p.q)) {
      counts.set(sid, (counts.get(sid) ?? 0) + 1);
    }
  }
  return [
    { value: 'all', label: 'All Stores', count: products.length },
    ...stores
      .map((s) => ({
        value: s.id,
        label: s.name,
        count: counts.get(s.id) ?? 0,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ];
}

/** Sort products by field and direction. */
function sortProducts(
  products: SearchIndexProduct[],
  sortField: string,
  sortDir: 'asc' | 'desc',
  storeScope: string | null,
): SearchIndexProduct[] {
  const sorted = [...products];
  sorted.sort((a, b) => {
    let av: string | number;
    let bv: string | number;

    switch (sortField) {
      case 'name':
        av = a.name;
        bv = b.name;
        break;
      case 'category':
        av = a.category;
        bv = b.category;
        break;
      case 'total':
        av = Object.values(a.q).reduce((sum, qty) => sum + qty, 0);
        bv = Object.values(b.q).reduce((sum, qty) => sum + qty, 0);
        break;
      case 'status': {
        const statusOrder: Record<StockStatus, number> = {
          out_of_stock: 0,
          low_stock: 1,
          in_stock: 2,
        };
        av = statusOrder[productLevelStatus(a.q, a.low_stock_threshold, storeScope)];
        bv = statusOrder[productLevelStatus(b.q, b.low_stock_threshold, storeScope)];
        break;
      }
      default: {
        // Store-specific sort
        if (sortField.startsWith('store_')) {
          const sid = sortField.slice(6);
          av = a.q[sid] ?? 0;
          bv = b.q[sid] ?? 0;
        } else {
          av = a.name;
          bv = b.name;
        }
        break;
      }
    }

    if (typeof av === 'number' && typeof bv === 'number') {
      return sortDir === 'asc' ? av - bv : bv - av;
    }
    const cmp = String(av).localeCompare(String(bv));
    return sortDir === 'asc' ? cmp : -cmp;
  });
  return sorted;
}

/** Paginate products. */
function paginateProducts(
  products: SearchIndexProduct[],
  page: number,
  pageSize: PageSizeOption,
): SearchIndexProduct[] {
  if (pageSize === 'all') return products;
  const start = (page - 1) * pageSize;
  return products.slice(start, start + pageSize);
}

export function ProductsCatalogView({ topSearch }: { topSearch?: string }): React.ReactElement {
  // Data fetching
  const { data: index, isPending: indexLoading, error: indexError } = useProductIndex();
  const { status: liveStatus, lastUpdatedAt } = useLiveEvents();
  const { data: stores = [] } = useQuery({
    queryKey: ['listStores'],
    queryFn: () => listStores(),
  });

  // URL hash state
  const [hashState, updateHashState] = useProductsHashState();

  // Local state for UI-only things (drawer, filters sheet, etc.)
  const [selectedProduct, setSelectedProduct] = useState<SearchIndexProduct | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);

  // Sync topSearch into hash state on mount
  useEffect(() => {
    if (topSearch !== undefined && hashState.q !== topSearch) {
      updateHashState({ q: topSearch });
    }
  }, [topSearch, hashState.q, updateHashState]);

  // Container query using ResizeObserver
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        setContainerWidth(entry.contentRect.width);
      }
    });
    observer.observe(container);
    return (): void => observer.disconnect();
  }, []);

  // Responsive breakpoints
  const isNarrow = containerWidth < 640;

  // Parse sort
  const [sortField, sortDir] = useMemo(() => {
    const [field, dir] = hashState.sort.split(':');
    return [field || 'name', (dir === 'desc' ? 'desc' : 'asc') as 'asc' | 'desc'];
  }, [hashState.sort]);

  // Apply filters to the whole catalogue
  const filteredProducts = useMemo(() => {
    if (!index) return [];

    let products = [...index.products];

    // Text search (in-memory)
    if (hashState.q) {
      const haystack = buildHaystack(products);
      const results = searchProducts(
        haystack,
        hashState.q,
        Object.keys(index.stores),
        products.length,
      );
      products = results.map((r) => r.product);
    }

    // Store scope
    const storeScope = hashState.store === 'all' ? null : hashState.store;

    // Category filter
    if (hashState.cat !== 'all') {
      products = products.filter((p) => p.category === hashState.cat);
    }

    // Brand filter
    if (hashState.brand !== 'all') {
      products = products.filter((p) => p.brand === hashState.brand);
    }

    // Status filter
    if (hashState.status !== 'all') {
      products = products.filter((p) => {
        const status = productLevelStatus(p.q, p.low_stock_threshold, storeScope);
        return status === hashState.status;
      });
    }

    return products;
  }, [index, hashState.q, hashState.store, hashState.cat, hashState.brand, hashState.status]);

  // Sort
  const sortedProducts = useMemo(() => {
    const storeScope = hashState.store === 'all' ? null : hashState.store;
    return sortProducts(filteredProducts, sortField, sortDir, storeScope);
  }, [filteredProducts, sortField, sortDir, hashState.store]);

  // Paginate
  const paginatedProducts = useMemo(() => {
    return paginateProducts(sortedProducts, hashState.page, DEFAULT_PAGE_SIZE);
  }, [sortedProducts, hashState.page]);

  // KPIs (from whole filtered set, not paginated)
  const kpi = useMemo(() => {
    const storeScope = hashState.store === 'all' ? null : hashState.store;
    return computeKPIs(filteredProducts, storeScope);
  }, [filteredProducts, hashState.store]);

  // Filter options (cascading counts)
  const categoryOptions = useMemo(() => getCategoryOptions(filteredProducts), [filteredProducts]);
  const brandOptions = useMemo(() => getBrandOptions(filteredProducts), [filteredProducts]);
  const storeOptions = useMemo(
    () => getStoreOptions(stores, filteredProducts),
    [stores, filteredProducts],
  );

  // Pagination
  const totalPages = Math.max(1, Math.ceil(sortedProducts.length / DEFAULT_PAGE_SIZE));
  const safePage = Math.min(hashState.page, totalPages);
  const startIdx = (safePage - 1) * DEFAULT_PAGE_SIZE;
  const endIdx = Math.min(startIdx + DEFAULT_PAGE_SIZE, sortedProducts.length);

  // Handlers
  const handleSort = useCallback(
    (field: string) => {
      const newDir = sortField === field && sortDir === 'asc' ? 'desc' : 'asc';
      updateHashState({ sort: `${field}:${newDir}`, page: 1 });
    },
    [sortField, sortDir, updateHashState],
  );

  const handleStatusClick = useCallback(
    (status: 'all' | 'in_stock' | 'low_stock' | 'out_of_stock') => {
      updateHashState({ status: status === hashState.status ? 'all' : status, page: 1 });
    },
    [hashState.status, updateHashState],
  );

  const handleClearFilters = useCallback(() => {
    updateHashState({
      q: '',
      status: 'all',
      store: 'all',
      cat: 'all',
      brand: 'all',
      page: 1,
    });
  }, [updateHashState]);

  const activeFilterCount = [
    hashState.q,
    hashState.status !== 'all',
    hashState.store !== 'all',
    hashState.cat !== 'all',
    hashState.brand !== 'all',
  ].filter(Boolean).length;

  // Determine if we should show the Add Product button
  const allowEdit = import.meta.env.VITE_WEB_ALLOW_EDIT === 'true';

  // Store scope for status computation
  const storeScope = hashState.store === 'all' ? null : hashState.store;

  // Loading and error states
  if (indexLoading && !index) {
    return (
      <div className="web-catalog-view" ref={containerRef} data-testid="products-catalog-view">
        <div className="prod-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              style={{
                width: 36,
                height: 36,
                borderRadius: 0,
                background: 'var(--it-amber-surface)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--it-amber-text)',
              }}
            >
              <Package size={20} aria-hidden="true" />
            </span>
            <div>
              <h2 className="prod-header__title">Products</h2>
              <p className="prod-header__subtitle">Loading catalogue...</p>
            </div>
          </div>
        </div>
        <div className="prod-summary" data-testid="prod-summary-tiles">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="summary-tile">
              <Skeleton height={120} />
            </div>
          ))}
        </div>
        <div className="web-skeleton-list" data-testid="catalog-skeleton">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} height={80} />
          ))}
        </div>
      </div>
    );
  }

  if (indexError) {
    return (
      <div className="web-catalog-view" ref={containerRef} data-testid="products-catalog-view">
        <div className="prod-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              style={{
                width: 36,
                height: 36,
                borderRadius: 0,
                background: 'var(--it-amber-surface)',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--it-amber-text)',
              }}
            >
              <Package size={20} aria-hidden="true" />
            </span>
            <div>
              <h2 className="prod-header__title">Products</h2>
              <p className="prod-header__subtitle">Failed to load catalogue</p>
            </div>
          </div>
        </div>
        <EmptyState
          variant="error"
          heading="Failed to load catalogue"
          body={indexError instanceof Error ? indexError.message : 'Unknown error'}
          action={<Button onClick={() => window.location.reload()}>Retry</Button>}
          data-testid="catalog-error"
        />
      </div>
    );
  }

  return (
    <div className="web-catalog-view" ref={containerRef} data-testid="products-catalog-view">
      {/* Header */}
      <div className="prod-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              width: 36,
              height: 36,
              borderRadius: 0,
              background: 'var(--it-amber-surface)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--it-amber-text)',
            }}
          >
            <Package size={20} aria-hidden="true" />
          </span>
          <div>
            <h2 className="prod-header__title">Products</h2>
            <p className="prod-header__subtitle">
              Global catalogue with per-store stock distribution across {stores.length} store
              {stores.length === 1 ? '' : 's'}
              {liveStatus === 'live' && lastUpdatedAt && (
                <span style={{ marginLeft: 8, color: 'var(--it-green)', fontSize: 12 }}>
                  Live · updated{' '}
                  {Math.floor((Date.now() - new Date(lastUpdatedAt).getTime()) / 1000)}s ago
                </span>
              )}
            </p>
          </div>
        </div>
        {allowEdit && (
          <button className="prod-add-btn" data-testid="add-product-btn" onClick={(): void => {}}>
            <Plus size={16} aria-hidden="true" /> Add Product
          </button>
        )}
      </div>

      {/* KPI Tiles */}
      <div className="prod-summary" data-testid="prod-summary-tiles">
        <div
          className="summary-tile"
          data-testid="summary-total"
          onClick={() => handleStatusClick('all')}
          onKeyDown={(e) => e.key === 'Enter' && handleStatusClick('all')}
          role="button"
          tabIndex={0}
          style={{ cursor: 'pointer', outline: 'none' }}
        >
          <div className="summary-tile__head">
            <span className="summary-tile__icon" style={{ background: 'var(--it-green)' }}>
              <Package size={18} color="#fff" />
            </span>
            <span className="summary-tile__label">Total Products</span>
          </div>
          <span className="summary-tile__value">{kpi.total.toLocaleString()}</span>
          <span className="summary-tile__meta">
            {kpi.total === index?.products.length
              ? 'of catalogue'
              : `of ${index?.products.length.toLocaleString()} in catalogue`}
          </span>
          <div className="summary-tile__bar">
            <div
              className="summary-tile__bar-fill"
              style={{ width: '100%', background: 'var(--it-green)' }}
            />
          </div>
        </div>
        <div
          className="summary-tile"
          data-testid="summary-instock"
          onClick={() => handleStatusClick('in_stock')}
          onKeyDown={(e) => e.key === 'Enter' && handleStatusClick('in_stock')}
          role="button"
          tabIndex={0}
          style={{
            cursor: 'pointer',
            outline: 'none',
            border: hashState.status === 'in_stock' ? '2px solid var(--it-blue)' : undefined,
          }}
        >
          <div className="summary-tile__head">
            <span className="summary-tile__icon" style={{ background: 'var(--it-blue)' }}>
              <StoreIcon size={18} color="#fff" />
            </span>
            <span className="summary-tile__label">In Stock</span>
          </div>
          <span className="summary-tile__value">{kpi.inStock.toLocaleString()}</span>
          <span className="summary-tile__meta">
            {((kpi.inStock / kpi.total) * 100).toFixed(1)}% of total
          </span>
          <div className="summary-tile__bar">
            <div
              className="summary-tile__bar-fill"
              style={{ width: `${(kpi.inStock / kpi.total) * 100}%`, background: 'var(--it-blue)' }}
            />
          </div>
        </div>
        <div
          className="summary-tile"
          data-testid="summary-lowstock"
          onClick={() => handleStatusClick('low_stock')}
          onKeyDown={(e) => e.key === 'Enter' && handleStatusClick('low_stock')}
          role="button"
          tabIndex={0}
          style={{
            cursor: 'pointer',
            outline: 'none',
            border: hashState.status === 'low_stock' ? '2px solid var(--it-amber)' : undefined,
          }}
        >
          <div className="summary-tile__head">
            <span className="summary-tile__icon" style={{ background: 'var(--it-amber)' }}>
              <SlidersHorizontal size={18} color="#fff" />
            </span>
            <span className="summary-tile__label">Low Stock</span>
          </div>
          <span className="summary-tile__value">{kpi.lowStock.toLocaleString()}</span>
          <span className="summary-tile__meta">
            {((kpi.lowStock / kpi.total) * 100).toFixed(1)}% of total
          </span>
          {kpi.lowStockByStore && (
            <span
              className="summary-tile__meta"
              style={{ fontSize: 10, color: 'var(--it-text-tertiary)' }}
              title={kpi.lowStockByStore}
            >
              {kpi.lowStockByStore}
            </span>
          )}
          <div className="summary-tile__bar">
            <div
              className="summary-tile__bar-fill"
              style={{
                width: `${(kpi.lowStock / kpi.total) * 100}%`,
                background: 'var(--it-amber)',
              }}
            />
          </div>
        </div>
        <div
          className="summary-tile"
          data-testid="summary-outstock"
          onClick={() => handleStatusClick('out_of_stock')}
          onKeyDown={(e) => e.key === 'Enter' && handleStatusClick('out_of_stock')}
          role="button"
          tabIndex={0}
          style={{
            cursor: 'pointer',
            outline: 'none',
            border: hashState.status === 'out_of_stock' ? '2px solid var(--it-red)' : undefined,
          }}
        >
          <div className="summary-tile__head">
            <span className="summary-tile__icon" style={{ background: 'var(--it-red)' }}>
              <Package size={18} color="#fff" />
            </span>
            <span className="summary-tile__label">Out of Stock</span>
          </div>
          <span className="summary-tile__value">{kpi.outOfStock.toLocaleString()}</span>
          <span className="summary-tile__meta">
            {((kpi.outOfStock / kpi.total) * 100).toFixed(1)}% of total
          </span>
          <div className="summary-tile__bar">
            <div
              className="summary-tile__bar-fill"
              style={{
                width: `${(kpi.outOfStock / kpi.total) * 100}%`,
                background: 'var(--it-red)',
              }}
            />
          </div>
        </div>
      </div>

      {/* Filters */}
      <div className="prod-filters" data-testid="prod-filters">
        <div className="prod-filters__search">
          <Search size={16} aria-hidden="true" />
          <input
            value={hashState.q}
            onChange={(e) => updateHashState({ q: e.target.value, page: 1 })}
            placeholder="Search products..."
            data-testid="catalog-search"
            aria-label="Search products"
          />
          {hashState.q && (
            <button
              onClick={() => updateHashState({ q: '', page: 1 })}
              aria-label="Clear search"
              style={{
                background: 'none',
                border: 'none',
                cursor: 'pointer',
                color: 'var(--it-text-secondary)',
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>

        {!isNarrow && (
          <>
            <select
              className="prod-select"
              value={hashState.cat}
              onChange={(e) => updateHashState({ cat: e.target.value, page: 1 })}
              data-testid="filter-category"
            >
              {categoryOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.count})
                </option>
              ))}
            </select>
            <select
              className="prod-select"
              value={hashState.brand}
              onChange={(e) => updateHashState({ brand: e.target.value, page: 1 })}
              data-testid="filter-brand"
            >
              {brandOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.count})
                </option>
              ))}
            </select>
            <select
              className="prod-select"
              value={hashState.store}
              onChange={(e) => updateHashState({ store: e.target.value, page: 1 })}
              data-testid="filter-store"
            >
              {storeOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.count})
                </option>
              ))}
            </select>
          </>
        )}

        {isNarrow && (
          <button
            className="header-icon-btn"
            onClick={() => setFiltersOpen(true)}
            aria-label="Filters"
            style={{ position: 'relative' }}
          >
            <Filter size={16} />
            {activeFilterCount > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  width: 16,
                  height: 16,
                  borderRadius: 999,
                  background: 'var(--it-red)',
                  color: '#fff',
                  fontSize: 10,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {activeFilterCount}
              </span>
            )}
          </button>
        )}

        <div className="prod-toggle" data-testid="view-toggle">
          <button
            className={hashState.view === 'list' ? 'active' : ''}
            onClick={() => updateHashState({ view: 'list' })}
            aria-label="List view"
            type="button"
          >
            <List size={16} />
          </button>
          <button
            className={hashState.view === 'grid' ? 'active' : ''}
            onClick={() => updateHashState({ view: 'grid' })}
            aria-label="Grid view"
            type="button"
          >
            <LayoutGrid size={16} />
          </button>
        </div>
      </div>

      {/* Active filters */}
      {activeFilterCount > 0 && (
        <div
          style={{
            display: 'flex',
            gap: 8,
            alignItems: 'center',
            marginBottom: 14,
            flexWrap: 'wrap',
          }}
        >
          <span style={{ fontSize: 13, color: 'var(--it-text-secondary)' }}>
            Showing {sortedProducts.length} of {index?.products.length ?? 0} products
          </span>
          {hashState.status !== 'all' && (
            <span
              className="filter-chip"
              onClick={() => updateHashState({ status: 'all', page: 1 })}
            >
              Status: {hashState.status} <X size={12} />
            </span>
          )}
          {hashState.cat !== 'all' && (
            <span className="filter-chip" onClick={() => updateHashState({ cat: 'all', page: 1 })}>
              Category: {hashState.cat} <X size={12} />
            </span>
          )}
          {hashState.brand !== 'all' && (
            <span
              className="filter-chip"
              onClick={() => updateHashState({ brand: 'all', page: 1 })}
            >
              Brand: {hashState.brand} <X size={12} />
            </span>
          )}
          {hashState.store !== 'all' && (
            <span
              className="filter-chip"
              onClick={() => updateHashState({ store: 'all', page: 1 })}
            >
              Store: {hashState.store} <X size={12} />
            </span>
          )}
          <button
            onClick={handleClearFilters}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--it-blue)',
              fontSize: 13,
              cursor: 'pointer',
            }}
          >
            Clear all
          </button>
        </div>
      )}

      {/* Table/Grid */}
      {sortedProducts.length === 0 ? (
        <EmptyState
          heading="No products found"
          body="No products match the search criteria."
          action={<Button onClick={handleClearFilters}>Clear filters</Button>}
          data-testid="catalog-empty"
        />
      ) : (
        <>
          {isNarrow || hashState.view === 'grid' ? (
            <div
              className="web-product-cards"
              data-testid="catalog-cards"
              style={
                hashState.view === 'grid' && !isNarrow
                  ? {
                      gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))',
                      display: 'grid',
                      gap: 12,
                    }
                  : undefined
              }
            >
              {paginatedProducts.map((p) => {
                const totalQty = Object.values(p.q).reduce((sum, qty) => sum + qty, 0);
                return (
                  <div
                    className="web-product-card"
                    key={p.id}
                    data-testid={`catalog-card-${p.id}`}
                    onClick={() => setSelectedProduct(p)}
                    onKeyDown={(e) => e.key === 'Enter' && setSelectedProduct(p)}
                    role="button"
                    tabIndex={0}
                    style={{
                      border: '1px solid var(--it-border)',
                      borderRadius: 0,
                      background: 'var(--it-card)',
                      padding: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      cursor: 'pointer',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span style={{ display: 'flex', flexDirection: 'column' }}>
                        <span className="web-cell-product__name" style={{ fontWeight: 600 }}>
                          {p.name}
                        </span>
                        <span
                          className="web-cell-mono"
                          style={{ fontSize: 11, color: 'var(--it-text-secondary)' }}
                        >
                          {p.sku}
                          {p.model ? ` · ${p.model}` : ''} · {p.category}
                        </span>
                      </span>
                      <span className="web-cell-mono" style={{ fontWeight: 700 }}>
                        {totalQty.toLocaleString()}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {stores.slice(0, 3).map((s) => {
                        const qty = p.q[s.id] ?? 0;
                        const isTracked = Object.prototype.hasOwnProperty.call(p.q, s.id);
                        if (!isTracked) return null;
                        const qtyStatus = productLevelStatus(p.q, p.low_stock_threshold, s.id);
                        const color =
                          qtyStatus === 'out_of_stock'
                            ? 'var(--it-red)'
                            : qtyStatus === 'low_stock'
                              ? 'var(--it-amber)'
                              : 'var(--it-green)';
                        return (
                          <span
                            key={s.id}
                            style={{
                              fontSize: 10,
                              padding: '2px 6px',
                              background: qty === 0 ? 'var(--it-border)' : color,
                              color: qty === 0 ? 'var(--it-text-secondary)' : '#fff',
                              borderRadius: 4,
                            }}
                          >
                            {s.code}: {qty}
                          </span>
                        );
                      })}
                    </div>
                    <div className="prod-card__foot">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedProduct(p);
                        }}
                        data-testid={`view-product-card-${p.id}`}
                      >
                        <Eye size={14} aria-hidden="true" /> View
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                border: '1px solid var(--it-border)',
                borderRadius: 'var(--it-r-lg)',
                background: 'var(--it-card)',
                overflow: 'hidden',
              }}
            >
              <table
                className="dash-table catalog-table"
                data-testid="catalog-table"
                style={{ width: '100%' }}
              >
                <thead>
                  <tr>
                    <th onClick={() => handleSort('name')} style={{ cursor: 'pointer' }}>
                      Product {sortField === 'name' && (sortDir === 'asc' ? '↑' : '↓')}
                    </th>
                    <th onClick={() => handleSort('category')} style={{ cursor: 'pointer' }}>
                      Category {sortField === 'category' && (sortDir === 'asc' ? '↑' : '↓')}
                    </th>
                    {!storeScope &&
                      stores.map((s) => (
                        <th
                          key={s.id}
                          onClick={() => handleSort(`store_${s.id}`)}
                          style={{ cursor: 'pointer', minWidth: 80 }}
                        >
                          {s.code}{' '}
                          {sortField === `store_${s.id}` && (sortDir === 'asc' ? '↑' : '↓')}
                        </th>
                      ))}
                    {storeScope && (
                      <th onClick={() => handleSort('total')} style={{ cursor: 'pointer' }}>
                        Stock {sortField === 'total' && (sortDir === 'asc' ? '↑' : '↓')}
                      </th>
                    )}
                    <th onClick={() => handleSort('status')} style={{ cursor: 'pointer' }}>
                      Status {sortField === 'status' && (sortDir === 'asc' ? '↑' : '↓')}
                    </th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {paginatedProducts.map((p) => {
                    const status = productLevelStatus(p.q, p.low_stock_threshold, storeScope);
                    const totalQty = Object.values(p.q).reduce((sum, qty) => sum + qty, 0);
                    return (
                      <tr
                        key={p.id}
                        data-testid={`catalog-row-${p.id}`}
                        onClick={() => setSelectedProduct(p)}
                        onKeyDown={(e) => e.key === 'Enter' && setSelectedProduct(p)}
                        role="button"
                        tabIndex={0}
                        style={{ cursor: 'pointer' }}
                      >
                        <td>
                          <span
                            className="web-cell-product"
                            style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                          >
                            <span className="web-cell-product__name" style={{ fontWeight: 600 }}>
                              {p.name}
                            </span>
                            <span
                              className="web-cell-mono"
                              style={{ fontSize: 11, color: 'var(--it-text-secondary)' }}
                            >
                              {p.sku}
                              {p.model ? ` · ${p.model}` : ''}
                            </span>
                          </span>
                        </td>
                        <td>{p.category}</td>
                        {!storeScope &&
                          stores.map((s) => {
                            const qty = p.q[s.id] ?? 0;
                            const isTracked = Object.prototype.hasOwnProperty.call(p.q, s.id);
                            const qtyStatus = productLevelStatus(p.q, p.low_stock_threshold, s.id);
                            const color =
                              qtyStatus === 'out_of_stock'
                                ? 'var(--it-red)'
                                : qtyStatus === 'low_stock'
                                  ? 'var(--it-amber)'
                                  : 'var(--it-green)';
                            return (
                              <td
                                key={s.id}
                                className="web-cell-mono"
                                style={{ color: isTracked ? color : 'var(--it-text-tertiary)' }}
                              >
                                {isTracked ? qty.toLocaleString() : '—'}
                              </td>
                            );
                          })}
                        {storeScope && (
                          <td className="web-cell-mono" style={{ fontWeight: 700 }}>
                            {totalQty.toLocaleString()}
                          </td>
                        )}
                        <td>
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 4,
                              fontSize: 11,
                              fontWeight: 600,
                              background:
                                status === 'in_stock'
                                  ? 'var(--it-green-surface)'
                                  : status === 'low_stock'
                                    ? 'var(--it-amber-surface)'
                                    : 'var(--it-red-surface)',
                              color:
                                status === 'in_stock'
                                  ? 'var(--it-green-text)'
                                  : status === 'low_stock'
                                    ? 'var(--it-amber-text)'
                                    : 'var(--it-red-text)',
                            }}
                          >
                            {status === 'in_stock'
                              ? 'In stock'
                              : status === 'low_stock'
                                ? 'Low'
                                : 'Out'}
                          </span>
                        </td>
                        <td className="catalog-actions">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              setSelectedProduct(p);
                            }}
                            data-testid={`view-product-${p.id}`}
                          >
                            <Eye size={14} aria-hidden="true" />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination */}
          <div className="prod-pagination" data-testid="prod-pagination">
            <span className="prod-pagination__info" data-testid="pagination-info">
              Showing {sortedProducts.length === 0 ? 0 : startIdx + 1}–{endIdx} of{' '}
              {sortedProducts.length} products
            </span>
            <div className="prod-pagination__pages">
              <button
                className="prod-page-btn"
                disabled={safePage <= 1}
                onClick={() => updateHashState({ page: safePage - 1 })}
                data-testid="page-prev"
                type="button"
              >
                ‹
              </button>
              {Array.from({ length: Math.min(totalPages, 7) }, (_, i) => i + 1).map((n) => (
                <button
                  key={n}
                  className={`prod-page-btn ${n === safePage ? 'active' : ''}`}
                  onClick={() => updateHashState({ page: n })}
                  data-testid={`page-${n}`}
                  type="button"
                >
                  {n}
                </button>
              ))}
              {totalPages > 7 && (
                <span style={{ padding: '0 4px', color: 'var(--it-text-secondary)' }}>…</span>
              )}
              {totalPages > 7 && (
                <button
                  className={`prod-page-btn ${totalPages === safePage ? 'active' : ''}`}
                  onClick={() => updateHashState({ page: totalPages })}
                  data-testid={`page-${totalPages}`}
                  type="button"
                >
                  {totalPages}
                </button>
              )}
              <button
                className="prod-page-btn"
                disabled={safePage >= totalPages}
                onClick={() => updateHashState({ page: safePage + 1 })}
                data-testid="page-next"
                type="button"
              >
                ›
              </button>
            </div>
          </div>
        </>
      )}

      {/* Drawer for product details */}
      {selectedProduct && (
        <div
          style={{
            position: 'fixed',
            top: 0,
            right: 0,
            bottom: 0,
            width: isNarrow ? '100%' : 500,
            background: 'var(--it-card)',
            borderLeft: '1px solid var(--it-border)',
            zIndex: 1000,
            display: 'flex',
            flexDirection: 'column',
          }}
          data-testid="product-drawer"
        >
          <div
            style={{
              padding: 16,
              borderBottom: '1px solid var(--it-border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>{selectedProduct.name}</h3>
            <button
              onClick={() => setSelectedProduct(null)}
              aria-label="Close"
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 8 }}
            >
              <X size={20} />
            </button>
          </div>
          <div style={{ flex: 1, overflow: 'auto', padding: 16 }}>
            <InventoryPanel
              productId={selectedProduct.id}
              productName={selectedProduct.name}
              onBack={() => setSelectedProduct(null)}
            />
          </div>
        </div>
      )}

      {/* Filters sheet for narrow screens */}
      {filtersOpen && (
        <div
          style={{
            position: 'fixed',
            bottom: 0,
            left: 0,
            right: 0,
            background: 'var(--it-card)',
            borderTop: '1px solid var(--it-border)',
            padding: 16,
            zIndex: 1000,
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
          data-testid="filters-sheet"
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Filters</h3>
            <button
              onClick={() => setFiltersOpen(false)}
              aria-label="Close"
              style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 8 }}
            >
              <X size={20} />
            </button>
          </div>
          <select
            className="prod-select"
            value={hashState.cat}
            onChange={(e) => updateHashState({ cat: e.target.value, page: 1 })}
            style={{ width: '100%' }}
          >
            {categoryOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
          <select
            className="prod-select"
            value={hashState.brand}
            onChange={(e) => updateHashState({ brand: e.target.value, page: 1 })}
            style={{ width: '100%' }}
          >
            {brandOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
          <select
            className="prod-select"
            value={hashState.store}
            onChange={(e) => updateHashState({ store: e.target.value, page: 1 })}
            style={{ width: '100%' }}
          >
            {storeOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label} ({opt.count})
              </option>
            ))}
          </select>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button onClick={handleClearFilters} style={{ flex: 1 }}>
              Clear all
            </Button>
            <Button variant="primary" onClick={() => setFiltersOpen(false)} style={{ flex: 1 }}>
              Apply
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
