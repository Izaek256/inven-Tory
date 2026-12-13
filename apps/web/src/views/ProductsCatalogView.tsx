/**
 * Products view — read-only global catalogue with per-store distribution.
 *
 * - Uses the in-memory product index for instant search/filter/sort.
 * - KPI tiles are computed from the whole filtered slice (status filter
 *   ignored), so In + Low + Out === Total and paging never changes them.
 * - Filter options cascade with counts from the whole catalogue.
 * - All view state lives in the URL hash (refresh/back/forward safe).
 * - Grid is the default view and follows the CONTAINER width.
 * - Add Product is removed unless VITE_WEB_ALLOW_EDIT=true.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, EmptyState, Modal, SearchInput, Skeleton } from '@invenTory/ui';
import {
  Eye,
  Package,
  SlidersHorizontal,
  List,
  LayoutGrid,
  Plus,
  Store as StoreIcon,
  X,
  Filter,
  AlertTriangle,
} from 'lucide-react';
import { listStores, type StoreListItem } from '../services/dashboardService';
import { InventoryPanel } from '../components/InventoryPanel';
import { useProductIndex, type SearchIndexProduct } from '../hooks/useProductIndex';
import { useLiveEvents } from '../hooks/useLiveEvents';
import { buildHaystack, filterProducts } from '../utils/productSearch';
import { productLevelStatus, effectiveThreshold, type StockStatus } from '../utils/stockStatus';
import { useProductsHashState, type ProductsHashState } from '../utils/urlHashState';

const PAGE_SIZE_OPTIONS = [25, 50, 100, 'all'] as const;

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
}

interface ProductsCatalogViewProps {
  /** Shared header/toolbar query. */
  topSearch?: string;
  onSearchChange?: (query: string) => void;
}

function statusLabel(status: StockStatus): string {
  return status === 'in_stock' ? 'In stock' : status === 'low_stock' ? 'Low' : 'Out';
}

function statusColors(status: StockStatus): { bg: string; color: string } {
  if (status === 'in_stock')
    return { bg: 'var(--it-green-surface)', color: 'var(--it-green-text)' };
  if (status === 'low_stock')
    return { bg: 'var(--it-amber-surface)', color: 'var(--it-amber-text)' };
  return { bg: 'var(--it-red-surface)', color: 'var(--it-red-text)' };
}

/** Deterministic store accent so pills stay distinguishable as stores grow. */
const STORE_ACCENTS = [
  '#0f766e',
  '#1d4ed8',
  '#b45309',
  '#be123c',
  '#6d28d9',
  '#047857',
  '#c2410c',
  '#0369a1',
];

function storeAccent(storeId: string): string {
  let hash = 0;
  for (let i = 0; i < storeId.length; i++) hash = (hash * 31 + storeId.charCodeAt(i)) | 0;
  return STORE_ACCENTS[Math.abs(hash) % STORE_ACCENTS.length];
}

function Highlight({ text, query }: { text: string; query: string }): React.ReactElement {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return <>{text}</>;
  const lower = text.toLowerCase();
  let best = -1;
  let bestLen = 0;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (best === -1 || idx < best)) {
      best = idx;
      bestLen = token.length;
    }
  }
  if (best < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, best)}
      <mark className="prod-highlight">{text.slice(best, best + bestLen)}</mark>
      {text.slice(best + bestLen)}
    </>
  );
}

function computeKPIs(products: SearchIndexProduct[], storeScope: string | null): KPIData {
  let inStock = 0;
  let lowStock = 0;
  let outOfStock = 0;
  for (const p of products) {
    const status = productLevelStatus(p.q, p.low_stock_threshold, storeScope);
    if (status === 'in_stock') inStock++;
    else if (status === 'low_stock') lowStock++;
    else outOfStock++;
  }
  return { total: products.length, inStock, lowStock, outOfStock };
}

function countBy(
  products: SearchIndexProduct[],
  get: (p: SearchIndexProduct) => string | null,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of products) {
    const key = get(p);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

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
      case 'category':
        av = a.category;
        bv = b.category;
        break;
      case 'total':
        av = Object.values(a.q).reduce((sum, qty) => sum + qty, 0);
        bv = Object.values(b.q).reduce((sum, qty) => sum + qty, 0);
        break;
      case 'status': {
        const order: Record<StockStatus, number> = { out_of_stock: 0, low_stock: 1, in_stock: 2 };
        av = order[productLevelStatus(a.q, a.low_stock_threshold, storeScope)];
        bv = order[productLevelStatus(b.q, b.low_stock_threshold, storeScope)];
        break;
      }
      case 'name':
        av = a.name;
        bv = b.name;
        break;
      default:
        if (sortField.startsWith('store_')) {
          const sid = sortField.slice(6);
          av = a.q[sid] ?? 0;
          bv = b.q[sid] ?? 0;
        } else {
          av = a.name;
          bv = b.name;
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

function gridColumns(width: number): number {
  if (width >= 1040) return 5;
  if (width >= 900) return 4;
  if (width >= 720) return 3;
  return 2;
}

export function ProductsCatalogView({
  topSearch,
  onSearchChange,
}: ProductsCatalogViewProps): React.ReactElement {
  const { data: index, isPending: indexLoading, error: indexError, refetch } = useProductIndex();
  const { status: liveStatus, lastUpdatedAt } = useLiveEvents();
  const { data: stores = [] } = useQuery({
    queryKey: ['listStores'],
    queryFn: () => listStores(),
  });

  const [hashState, updateHashState] = useProductsHashState();
  const [selectedProduct, setSelectedProduct] = useState<SearchIndexProduct | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [containerWidth, setContainerWidth] = useState(0);
  const [visibleAll, setVisibleAll] = useState(200);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastTriggerRef = useRef<HTMLElement | null>(null);

  const query = topSearch !== undefined ? topSearch : hashState.q;

  // Keep the hash in sync with the header field when it drives the view.
  useEffect(() => {
    if (topSearch !== undefined && topSearch !== hashState.q) {
      updateHashState({ q: topSearch, page: 1 });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topSearch]);

  const setQuery = useCallback(
    (value: string) => {
      updateHashState({ q: value, page: 1 });
      onSearchChange?.(value);
    },
    [updateHashState, onSearchChange],
  );

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setContainerWidth(entry.contentRect.width);
    });
    observer.observe(container);
    setContainerWidth(container.getBoundingClientRect().width);
    return (): void => observer.disconnect();
  }, []);

  const isPhone = containerWidth > 0 && containerWidth < 520;
  const isNarrow = containerWidth > 0 && containerWidth < 640;

  const storeScope = hashState.store === 'all' ? null : hashState.store;
  const haystack = useMemo(() => (index ? buildHaystack(index.products) : []), [index]);
  const allStores = stores as StoreListItem[];

  const storeName = useCallback(
    (sid: string) => allStores.find((s) => s.id === sid)?.name ?? sid,
    [allStores],
  );

  const storeTracked = useCallback(
    (p: SearchIndexProduct, sid: string) => Object.prototype.hasOwnProperty.call(p.q, sid),
    [],
  );

  // --- Filter pipeline -----------------------------------------------------
  const scopedProducts = useMemo(() => {
    let products = index?.products ?? [];
    if (query.trim()) products = filterProducts(haystack, query);
    if (storeScope) products = products.filter((p) => storeTracked(p, storeScope));
    return products;
  }, [index, haystack, query, storeScope, storeTracked]);

  const categoryBase = useMemo(
    () =>
      hashState.brand === 'all'
        ? scopedProducts
        : scopedProducts.filter((p) => p.brand === hashState.brand),
    [scopedProducts, hashState.brand],
  );
  const brandBase = useMemo(
    () =>
      hashState.cat === 'all'
        ? scopedProducts
        : scopedProducts.filter((p) => p.category === hashState.cat),
    [scopedProducts, hashState.cat],
  );

  const baseProducts = useMemo(
    () =>
      scopedProducts.filter(
        (p) =>
          (hashState.cat === 'all' || p.category === hashState.cat) &&
          (hashState.brand === 'all' || p.brand === hashState.brand),
      ),
    [scopedProducts, hashState.cat, hashState.brand],
  );

  const displayProducts = useMemo(
    () =>
      hashState.status === 'all'
        ? baseProducts
        : baseProducts.filter(
            (p) => productLevelStatus(p.q, p.low_stock_threshold, storeScope) === hashState.status,
          ),
    [baseProducts, hashState.status, storeScope],
  );

  const kpi = useMemo(() => computeKPIs(baseProducts, storeScope), [baseProducts, storeScope]);

  const categoryOptions: FilterOption[] = useMemo(() => {
    const counts = countBy(categoryBase, (p) => p.category);
    return [
      { value: 'all', label: 'All Categories', count: categoryBase.length },
      ...[...counts.entries()]
        .map(([value, count]) => ({ value, label: value, count }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [categoryBase]);

  const brandOptions: FilterOption[] = useMemo(() => {
    const counts = countBy(brandBase, (p) => p.brand);
    return [
      { value: 'all', label: 'All Brands', count: brandBase.length },
      ...[...counts.entries()]
        .map(([value, count]) => ({ value, label: value, count }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [brandBase]);

  const storeOptions: FilterOption[] = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of baseProducts) {
      for (const sid of Object.keys(p.q)) counts.set(sid, (counts.get(sid) ?? 0) + 1);
    }
    return [
      { value: 'all', label: 'All Stores', count: baseProducts.length },
      ...allStores
        .map((s) => ({ value: s.id, label: s.name, count: counts.get(s.id) ?? 0 }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    ];
  }, [baseProducts, allStores]);

  // --- Sort + paging -------------------------------------------------------
  const [sortField, sortDir] = useMemo(() => {
    const [field, dir] = hashState.sort.split(':');
    return [field || 'name', (dir === 'desc' ? 'desc' : 'asc') as 'asc' | 'desc'];
  }, [hashState.sort]);

  const sortedProducts = useMemo(
    () => sortProducts(displayProducts, sortField, sortDir, storeScope),
    [displayProducts, sortField, sortDir, storeScope],
  );

  const pageSize = hashState.size === 'all' ? sortedProducts.length : hashState.size;
  const totalPages = Math.max(1, Math.ceil(sortedProducts.length / (pageSize || 1)));
  const safePage = Math.min(hashState.page, totalPages);
  const startIdx = (safePage - 1) * (hashState.size === 'all' ? 0 : pageSize);
  const pageEnd =
    hashState.size === 'all'
      ? Math.min(sortedProducts.length, visibleAll)
      : Math.min(startIdx + pageSize, sortedProducts.length);
  const pageProducts =
    hashState.size === 'all'
      ? sortedProducts.slice(0, visibleAll)
      : sortedProducts.slice(startIdx, pageEnd);

  useEffect(() => {
    setVisibleAll(200);
  }, [query, hashState.status, hashState.store, hashState.cat, hashState.brand, hashState.sort]);

  const handleSort = useCallback(
    (field: string) => {
      const nextDir = sortField === field && sortDir === 'asc' ? 'desc' : 'asc';
      updateHashState({ sort: `${field}:${nextDir}`, page: 1 });
    },
    [sortField, sortDir, updateHashState],
  );

  const handleStatusClick = useCallback(
    (status: ProductsHashState['status']) => {
      updateHashState({ status: hashState.status === status ? 'all' : status, page: 1 });
    },
    [hashState.status, updateHashState],
  );

  const handleClearFilters = useCallback(() => {
    updateHashState({ q: '', status: 'all', store: 'all', cat: 'all', brand: 'all', page: 1 });
    onSearchChange?.('');
  }, [updateHashState, onSearchChange]);

  const activeFilterCount = [
    query.trim().length > 0,
    hashState.status !== 'all',
    hashState.store !== 'all',
    hashState.cat !== 'all',
    hashState.brand !== 'all',
  ].filter(Boolean).length;

  const allowEdit = import.meta.env.VITE_WEB_ALLOW_EDIT === 'true';

  const openProduct = (product: SearchIndexProduct, trigger?: HTMLElement | null): void => {
    lastTriggerRef.current = trigger ?? (document.activeElement as HTMLElement | null);
    setSelectedProduct(product);
  };

  const closeProduct = (): void => {
    setSelectedProduct(null);
    requestAnimationFrame(() => lastTriggerRef.current?.focus());
  };

  const subtitle = `Global catalogue with per-store stock distribution across ${allStores.length} store${allStores.length === 1 ? '' : 's'}`;

  // --- Loading / error -----------------------------------------------------
  if (indexLoading && !index) {
    return (
      <div className="web-catalog-view" ref={containerRef} data-testid="products-catalog-view">
        <div className="prod-header">
          <div className="prod-header__left">
            <span className="prod-header__icon">
              <Package size={20} aria-hidden="true" />
            </span>
            <div>
              <h2 className="prod-header__title">Products</h2>
              <p className="prod-header__subtitle">Loading catalogue…</p>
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
        <EmptyState
          variant="error"
          heading="Failed to load catalogue"
          body={indexError instanceof Error ? indexError.message : 'Unknown error'}
          action={<Button onClick={() => void refetch()}>Retry</Button>}
          data-testid="catalog-error"
        />
      </div>
    );
  }

  const percent = (n: number): string =>
    kpi.total > 0 ? `${((n / kpi.total) * 100).toFixed(1)}% of total` : '0% of total';

  const kpiTiles: Array<{
    key: ProductsHashState['status'];
    testId: string;
    label: string;
    value: number;
    accent: string;
    icon: React.ReactNode;
  }> = [
    {
      key: 'all',
      testId: 'summary-total',
      label: 'Total Products',
      value: kpi.total,
      accent: 'var(--it-green)',
      icon: <Package size={18} color="#fff" />,
    },
    {
      key: 'in_stock',
      testId: 'summary-instock',
      label: 'In Stock',
      value: kpi.inStock,
      accent: 'var(--it-blue)',
      icon: <StoreIcon size={18} color="#fff" />,
    },
    {
      key: 'low_stock',
      testId: 'summary-lowstock',
      label: 'Low Stock',
      value: kpi.lowStock,
      accent: 'var(--it-amber)',
      icon: <SlidersHorizontal size={18} color="#fff" />,
    },
    {
      key: 'out_of_stock',
      testId: 'summary-outstock',
      label: 'Out of Stock',
      value: kpi.outOfStock,
      accent: 'var(--it-red)',
      icon: <AlertTriangle size={18} color="#fff" />,
    },
  ];

  const storeChips = (p: SearchIndexProduct): React.ReactNode => {
    const scopeStores = storeScope ? allStores.filter((s) => s.id === storeScope) : allStores;
    // Every store gets a pill (0 and red when it has no balance) and the strip
    // scrolls horizontally, so adding stores never makes a card taller.
    return scopeStores.map((s) => {
      const tracked = storeTracked(p, s.id);
      const qty = p.q[s.id] ?? 0;
      const status = productLevelStatus(p.q, p.low_stock_threshold, s.id);
      const { bg, color } = statusColors(status);
      return (
        <span
          key={s.id}
          className="catalog-store-chip"
          data-testid={`store-chip-${s.id}`}
          style={{ background: bg, color, borderLeftColor: storeAccent(s.id) }}
          aria-label={`${s.code}: ${qty} ${p.unit}${tracked ? '' : ' (not stocked)'}`}
          title={
            tracked
              ? `${s.name}: ${qty} ${p.unit} · threshold ${effectiveThreshold(p.low_stock_threshold)}`
              : `${s.name}: not stocked here`
          }
        >
          <span className="catalog-store-chip__code">{s.code}</span>
          <span className="catalog-store-chip__sep" aria-hidden="true">
            :
          </span>
          <span className="catalog-store-chip__qty">{qty}</span>
        </span>
      );
    });
  };

  const renderCards = (items: SearchIndexProduct[]): React.ReactElement => (
    <div
      className="web-product-cards catalog-grid"
      data-testid="catalog-cards"
      style={{
        gridTemplateColumns: `repeat(${gridColumns(containerWidth || 1200)}, minmax(0, 1fr))`,
      }}
    >
      {items.map((p) => {
        const totalQty = Object.values(p.q).reduce((sum, qty) => sum + qty, 0);
        return (
          <div
            className={`web-product-card catalog-card ${isPhone ? 'catalog-card--phone' : ''}`}
            key={p.id}
            data-testid={`catalog-card-${p.id}`}
            onClick={(e) => openProduct(p, e.currentTarget)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openProduct(p, e.currentTarget);
              }
            }}
            role="button"
            tabIndex={0}
          >
            <div className="catalog-card__top">
              <span className="web-cell-product__name catalog-card__name" title={p.name}>
                <Highlight text={p.name} query={query} />
              </span>
              <span className="web-cell-mono catalog-card__total" title={`${totalQty} units`}>
                {totalQty.toLocaleString()}
              </span>
            </div>
            <div className="catalog-card__meta web-cell-mono">
              <span title={p.sku}>
                <Highlight text={p.sku} query={query} />
              </span>
              {p.model ? ` · ${p.model}` : ''} · <Highlight text={p.category} query={query} />
            </div>
            <div className="catalog-card__chips">{storeChips(p)}</div>
            {!isPhone && (
              <div className="prod-card__foot">
                <span className="catalog-card__view">
                  <Eye size={14} aria-hidden="true" /> View
                </span>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="web-catalog-view" ref={containerRef} data-testid="products-catalog-view">
      {/* Header */}
      <div className="prod-header">
        <div className="prod-header__left">
          <span className="prod-header__icon">
            <Package size={20} aria-hidden="true" />
          </span>
          <div>
            <h2 className="prod-header__title">Products</h2>
            <p className="prod-header__subtitle">
              {subtitle}
              {liveStatus === 'live' && lastUpdatedAt && (
                <span className="prod-live-chip" data-testid="products-live-chip">
                  Live · updated{' '}
                  {Math.max(0, Math.floor((Date.now() - new Date(lastUpdatedAt).getTime()) / 1000))}
                  s ago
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

      {/* KPI tiles — computed from the whole filtered slice */}
      <div className="prod-summary" data-testid="prod-summary-tiles">
        {kpiTiles.map((tile) => {
          const active = hashState.status === tile.key;
          return (
            <div
              key={tile.testId}
              className={`summary-tile ${active ? 'summary-tile--active' : ''}`}
              data-testid={tile.testId}
              onClick={() => handleStatusClick(tile.key)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleStatusClick(tile.key);
                }
              }}
              role="button"
              tabIndex={0}
              aria-pressed={active}
              style={active ? { border: `2px solid ${tile.accent}` } : undefined}
            >
              <div className="summary-tile__head">
                <span className="summary-tile__icon" style={{ background: tile.accent }}>
                  {tile.icon}
                </span>
                <span className="summary-tile__label">{tile.label}</span>
              </div>
              <span className="summary-tile__value">{tile.value.toLocaleString()}</span>
              <span className="summary-tile__meta">
                {tile.key === 'all' ? 'of catalogue' : percent(tile.value)}
              </span>
              <div className="summary-tile__bar">
                <div
                  className="summary-tile__bar-fill"
                  style={{
                    width: `${kpi.total > 0 ? (tile.value / kpi.total) * 100 : 0}%`,
                    background: tile.accent,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Filters */}
      <div className="prod-filters" data-testid="prod-filters">
        <div className="prod-search-wrap">
          <SearchInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setQuery('');
            }}
            placeholder="Search products, SKU, brand, model or category…"
            aria-label="Search products"
            data-testid="catalog-search"
          />
          {query && (
            <button
              type="button"
              className="prod-search-clear"
              onClick={() => setQuery('')}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {!isNarrow &&
          [
            {
              testId: 'filter-category',
              label: 'Category',
              value: hashState.cat,
              options: categoryOptions,
              onChange: (v: string) => updateHashState({ cat: v, page: 1 }),
            },
            {
              testId: 'filter-brand',
              label: 'Brand',
              value: hashState.brand,
              options: brandOptions,
              onChange: (v: string) => updateHashState({ brand: v, page: 1 }),
            },
            {
              testId: 'filter-store',
              label: 'Store',
              value: hashState.store,
              options: storeOptions,
              onChange: (v: string) => updateHashState({ store: v, page: 1 }),
            },
          ].map((f) => (
            <select
              key={f.testId}
              className="prod-select"
              aria-label={f.label}
              value={f.value}
              onChange={(e) => f.onChange(e.target.value)}
              data-testid={f.testId}
            >
              {f.options.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label} ({opt.count})
                </option>
              ))}
            </select>
          ))}

        {isNarrow && (
          <button
            className="header-icon-btn"
            onClick={() => setFiltersOpen(true)}
            aria-label="Filters"
            style={{ position: 'relative' }}
            data-testid="filters-button"
          >
            <Filter size={16} />
            {activeFilterCount > 0 && (
              <span className="catalog-filter-badge">{activeFilterCount}</span>
            )}
          </button>
        )}

        {isNarrow && (
          <select
            className="prod-select"
            aria-label="Sort"
            value={hashState.sort}
            onChange={(e) => updateHashState({ sort: e.target.value, page: 1 })}
            data-testid="sort-select"
          >
            <option value="name:asc">Name A–Z</option>
            <option value="name:desc">Name Z–A</option>
            <option value="category:asc">Category</option>
            <option value="total:desc">Total stock</option>
            <option value="status:asc">Status</option>
          </select>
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

      {/* Active filters + result count */}
      <div className="prod-active-filters" data-testid="active-filters">
        <span className="prod-result-count">
          Showing {sortedProducts.length === 0 ? 0 : startIdx + 1}–
          {hashState.size === 'all' ? pageEnd : Math.min(pageEnd, sortedProducts.length)} of{' '}
          {sortedProducts.length} products
        </span>
        {query && (
          <button className="filter-chip" onClick={() => setQuery('')}>
            Search: {query} <X size={12} />
          </button>
        )}
        {hashState.status !== 'all' && (
          <button
            className="filter-chip"
            onClick={() => updateHashState({ status: 'all', page: 1 })}
          >
            Status: {hashState.status.replace('_', ' ')} <X size={12} />
          </button>
        )}
        {hashState.cat !== 'all' && (
          <button className="filter-chip" onClick={() => updateHashState({ cat: 'all', page: 1 })}>
            Category: {hashState.cat} <X size={12} />
          </button>
        )}
        {hashState.brand !== 'all' && (
          <button
            className="filter-chip"
            onClick={() => updateHashState({ brand: 'all', page: 1 })}
          >
            Brand: {hashState.brand} <X size={12} />
          </button>
        )}
        {hashState.store !== 'all' && (
          <button
            className="filter-chip"
            onClick={() => updateHashState({ store: 'all', page: 1 })}
          >
            Store: {storeName(hashState.store)} <X size={12} />
          </button>
        )}
        {activeFilterCount > 0 && (
          <button className="prod-clear-all" onClick={handleClearFilters}>
            Clear all
          </button>
        )}
      </div>

      {/* Grid / list */}
      {sortedProducts.length === 0 ? (
        <EmptyState
          heading="No products found"
          body="No products match the current search and filters."
          action={<Button onClick={handleClearFilters}>Clear filters</Button>}
          data-testid="catalog-empty"
        />
      ) : (
        <>
          {hashState.view === 'grid' || isNarrow ? (
            renderCards(pageProducts)
          ) : (
            <div className="catalog-table-wrap">
              <table className="dash-table catalog-table" data-testid="catalog-table">
                <thead>
                  <tr>
                    {[
                      { field: 'name', label: 'Product' },
                      { field: 'category', label: 'Category' },
                    ].map((h) => (
                      <th
                        key={h.field}
                        onClick={() => handleSort(h.field)}
                        aria-sort={
                          sortField === h.field
                            ? sortDir === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : 'none'
                        }
                        className="catalog-th"
                      >
                        {h.label}
                        {sortField === h.field && (sortDir === 'asc' ? ' ↑' : ' ↓')}
                      </th>
                    ))}
                    {(storeScope ? allStores.filter((s) => s.id === storeScope) : allStores).map(
                      (s) => (
                        <th
                          key={s.id}
                          onClick={() => handleSort(`store_${s.id}`)}
                          aria-sort={
                            sortField === `store_${s.id}`
                              ? sortDir === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : 'none'
                          }
                          className="catalog-th"
                        >
                          {s.code}
                          {sortField === `store_${s.id}` && (sortDir === 'asc' ? ' ↑' : ' ↓')}
                        </th>
                      ),
                    )}
                    <th
                      onClick={() => handleSort('total')}
                      aria-sort={
                        sortField === 'total'
                          ? sortDir === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none'
                      }
                      className="catalog-th"
                    >
                      Total
                      {sortField === 'total' && (sortDir === 'asc' ? ' ↑' : ' ↓')}
                    </th>
                    <th
                      onClick={() => handleSort('status')}
                      aria-sort={
                        sortField === 'status'
                          ? sortDir === 'asc'
                            ? 'ascending'
                            : 'descending'
                          : 'none'
                      }
                      className="catalog-th"
                    >
                      Status
                      {sortField === 'status' && (sortDir === 'asc' ? ' ↑' : ' ↓')}
                    </th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {pageProducts.map((p) => {
                    const status = productLevelStatus(p.q, p.low_stock_threshold, storeScope);
                    const totalQty = Object.values(p.q).reduce((sum, qty) => sum + qty, 0);
                    const colors = statusColors(status);
                    return (
                      <tr
                        key={p.id}
                        data-testid={`catalog-row-${p.id}`}
                        onClick={(e) => openProduct(p, e.currentTarget)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            openProduct(p, e.currentTarget);
                          }
                        }}
                        role="button"
                        tabIndex={0}
                        style={{ cursor: 'pointer' }}
                      >
                        <td className="catalog-first-col">
                          <span className="web-cell-product">
                            <span className="web-cell-product__name">
                              <Highlight text={p.name} query={query} />
                            </span>
                            <span className="web-cell-mono catalog-row__sub">
                              <Highlight text={p.sku} query={query} />
                              {p.model ? ` · ${p.model}` : ''}
                            </span>
                          </span>
                        </td>
                        <td>{p.category}</td>
                        {(storeScope
                          ? allStores.filter((s) => s.id === storeScope)
                          : allStores
                        ).map((s) => {
                          const tracked = storeTracked(p, s.id);
                          const qty = p.q[s.id] ?? 0;
                          const cellStatus = productLevelStatus(p.q, p.low_stock_threshold, s.id);
                          return (
                            <td
                              key={s.id}
                              className="web-cell-mono"
                              style={{
                                color: !tracked
                                  ? 'var(--it-text-disabled)'
                                  : cellStatus === 'out_of_stock'
                                    ? 'var(--it-red-text)'
                                    : cellStatus === 'low_stock'
                                      ? 'var(--it-amber-text)'
                                      : undefined,
                              }}
                              title={tracked ? `${qty} ${p.unit}` : 'Not stocked here'}
                            >
                              {tracked ? qty.toLocaleString() : '–'}
                            </td>
                          );
                        })}
                        <td className="web-cell-mono" style={{ fontWeight: 700 }}>
                          {totalQty.toLocaleString()}
                        </td>
                        <td>
                          <span
                            className="catalog-status-pill"
                            style={{ background: colors.bg, color: colors.color }}
                          >
                            {statusLabel(status)}
                          </span>
                        </td>
                        <td className="catalog-actions">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={(e) => {
                              e.stopPropagation();
                              openProduct(p, e.currentTarget);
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
            <div className="prod-pagination__info" data-testid="pagination-info">
              <label className="prod-page-size">
                Show
                <select
                  value={String(hashState.size)}
                  onChange={(e) =>
                    updateHashState({
                      size:
                        e.target.value === 'all'
                          ? 'all'
                          : (Number(e.target.value) as 25 | 50 | 100),
                      page: 1,
                    })
                  }
                  aria-label="Page size"
                  data-testid="page-size-select"
                >
                  {PAGE_SIZE_OPTIONS.map((s) => (
                    <option key={String(s)} value={String(s)}>
                      {s === 'all' ? 'All' : s}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {hashState.size === 'all' && pageEnd < sortedProducts.length && (
              <Button variant="ghost" onClick={() => setVisibleAll((n) => n + 200)}>
                Show more ({sortedProducts.length - pageEnd} remaining)
              </Button>
            )}
            {hashState.size !== 'all' && (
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
                  <>
                    <span className="prod-pagination__ellipsis">…</span>
                    <button
                      className={`prod-page-btn ${totalPages === safePage ? 'active' : ''}`}
                      onClick={() => updateHashState({ page: totalPages })}
                      data-testid={`page-${totalPages}`}
                      type="button"
                    >
                      {totalPages}
                    </button>
                  </>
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
            )}
          </div>
        </>
      )}

      {/* Product detail drawer / bottom sheet */}
      {selectedProduct && (
        <div className="prod-drawer-backdrop" onClick={closeProduct}>
          <div
            className={`prod-drawer ${isNarrow ? 'prod-drawer--sheet' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={selectedProduct.name}
            data-testid="product-drawer"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === 'Escape') closeProduct();
            }}
          >
            <div className="prod-drawer__header">
              <h3>{selectedProduct.name}</h3>
              <button
                className="prod-drawer__close"
                onClick={closeProduct}
                aria-label="Close dialog"
              >
                <X size={20} />
              </button>
            </div>
            <div className="prod-drawer__body">
              <InventoryPanel
                productId={selectedProduct.id}
                productName={selectedProduct.name}
                onBack={closeProduct}
              />
            </div>
          </div>
        </div>
      )}

      {/* Narrow-screen filters sheet */}
      <Modal isOpen={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters" size="sm">
        <div className="prod-filter-sheet">
          {[
            {
              label: 'Category',
              value: hashState.cat,
              options: categoryOptions,
              onChange: (v: string) => updateHashState({ cat: v, page: 1 }),
            },
            {
              label: 'Brand',
              value: hashState.brand,
              options: brandOptions,
              onChange: (v: string) => updateHashState({ brand: v, page: 1 }),
            },
            {
              label: 'Store',
              value: hashState.store,
              options: storeOptions,
              onChange: (v: string) => updateHashState({ store: v, page: 1 }),
            },
          ].map((f) => (
            <label key={f.label} className="prod-filter-sheet__field">
              <span>{f.label}</span>
              <select
                className="prod-select"
                value={f.value}
                onChange={(e) => f.onChange(e.target.value)}
              >
                {f.options.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label} ({opt.count})
                  </option>
                ))}
              </select>
            </label>
          ))}
          <div className="prod-filter-sheet__actions">
            <Button onClick={handleClearFilters} style={{ flex: 1 }}>
              Clear all
            </Button>
            <Button variant="primary" onClick={() => setFiltersOpen(false)} style={{ flex: 1 }}>
              Apply
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
