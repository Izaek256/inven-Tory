/**
 * Dashboard KPI detail modal.
 *
 * One responsive dialog shared by all six KPI tiles. Content is driven by the
 * live React Query data passed in, so an open modal updates when the underlying
 * queries refetch (live events / polling).
 */
import React, { useMemo } from 'react';
import { Modal, Button, EmptyState } from '@invenTory/ui';
import { useProductIndex } from '../hooks/useProductIndex';
import { productLevelStatus } from '../utils/stockStatus';
import type { DashboardMetrics } from '../types/dashboard';

export type KpiKey = 'total' | 'stock' | 'low' | 'out' | 'sold' | 'sync';

export interface KpiModalStore {
  id: string;
  code: string;
  name: string;
  last_sync_at?: string | null;
}

interface Props {
  tile: KpiKey | null;
  onClose: () => void;
  metrics: DashboardMetrics;
  stores: KpiModalStore[];
  scopeStoreId: string | null;
  categoryDist: Array<{ category: string; count: number }>;
  mostSold: Array<{
    product_id: string;
    product_name: string;
    category: string;
    units_sold: number;
  }>;
  unitsSold: number | null;
  onOpenProducts: (status?: 'low_stock' | 'out_of_stock') => void;
}

const TITLES: Record<KpiKey, string> = {
  total: 'Total products',
  stock: 'Stock units on hand',
  low: 'Low-stock products',
  out: 'Out-of-stock products',
  sold: 'Units sold',
  sync: 'Store sync health',
};

function ageLabel(iso: string | null | undefined): string {
  if (!iso) return 'Never synced';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'Unknown';
  const mins = Math.floor((Date.now() - then) / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function syncStatus(iso: string | null | undefined): { label: string; cls: string } {
  if (!iso) return { label: 'Stale', cls: 'stale' };
  const mins = (Date.now() - new Date(iso).getTime()) / 60000;
  if (mins < 30) return { label: 'Healthy', cls: 'healthy' };
  if (mins < 120) return { label: 'Delayed', cls: 'delayed' };
  return { label: 'Stale', cls: 'stale' };
}

function Bars({
  data,
  color = 'var(--it-blue)',
}: {
  data: Array<{ label: string; value: number }>;
  color?: string;
}): React.ReactElement {
  const max = Math.max(1, ...data.map((d) => d.value));
  if (data.length === 0) return <p className="kpi-modal__empty">No data available.</p>;
  return (
    <div className="kpi-bars">
      {data.map((d) => (
        <div className="kpi-bar-row" key={d.label}>
          <span className="kpi-bar-label" title={d.label}>
            {d.label}
          </span>
          <span className="kpi-bar-track">
            <span
              className="kpi-bar-fill"
              style={{ width: `${(d.value / max) * 100}%`, background: color }}
            />
          </span>
          <span className="kpi-bar-value">{d.value.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

export function DashboardKpiModal({
  tile,
  onClose,
  metrics,
  stores,
  scopeStoreId,
  categoryDist,
  mostSold,
  unitsSold,
  onOpenProducts,
}: Props): React.ReactElement | null {
  const { data: index } = useProductIndex();

  const indexProducts = useMemo(() => {
    const all = index?.products ?? [];
    return scopeStoreId
      ? all.filter((p) => Object.prototype.hasOwnProperty.call(p.q, scopeStoreId))
      : all;
  }, [index, scopeStoreId]);

  const byStore = useMemo(
    () =>
      stores.map((s) => ({
        label: s.code || s.name,
        value: indexProducts.reduce((sum, p) => sum + (p.q[s.id] ?? 0), 0),
      })),
    [stores, indexProducts],
  );

  const productsByStore = useMemo(
    () =>
      stores.map((s) => ({
        label: s.code || s.name,
        value: indexProducts.filter((p) => Object.prototype.hasOwnProperty.call(p.q, s.id)).length,
      })),
    [stores, indexProducts],
  );

  const lowGroups = useMemo(() => {
    const out = new Map<
      string,
      {
        product_name: string;
        total: number;
        chips: Array<{ label: string; qty: number; threshold: number }>;
      }
    >();
    for (const row of metrics.low_stock) {
      const sid = row.store_id ?? scopeStoreId ?? 'all';
      const store = stores.find((s) => s.id === sid);
      const existing = out.get(row.product_id) ?? {
        product_name: row.product_name,
        total: 0,
        chips: [],
      };
      existing.total += row.quantity;
      existing.chips.push({
        label: store?.code || store?.name || row.store_name || 'Store',
        qty: row.quantity,
        threshold: row.threshold,
      });
      out.set(row.product_id, existing);
    }
    return [...out.entries()];
  }, [metrics.low_stock, stores, scopeStoreId]);

  const outByCategory = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of indexProducts) {
      if (productLevelStatus(p.q, p.low_stock_threshold, scopeStoreId) === 'out_of_stock') {
        counts.set(p.category, (counts.get(p.category) ?? 0) + 1);
      }
    }
    return [...counts.entries()].map(([label, value]) => ({ label, value }));
  }, [indexProducts, scopeStoreId]);

  const outByStore = useMemo(
    () =>
      stores.map((s) => ({
        label: s.code || s.name,
        value: indexProducts.filter(
          (p) =>
            Object.prototype.hasOwnProperty.call(p.q, s.id) &&
            productLevelStatus(p.q, p.low_stock_threshold, s.id) === 'out_of_stock',
        ).length,
      })),
    [stores, indexProducts],
  );

  const totalCategories = categoryDist.length;
  const donutTotal = categoryDist.reduce((sum, c) => sum + c.count, 0) || 1;
  const topCategories = [...categoryDist].sort((a, b) => b.count - a.count).slice(0, 7);
  const otherCount = categoryDist
    .slice()
    .sort((a, b) => b.count - a.count)
    .slice(7)
    .reduce((sum, c) => sum + c.count, 0);

  if (!tile) return null;

  const footer =
    tile === 'low' ? (
      <Button variant="primary" onClick={() => onOpenProducts('low_stock')}>
        Open in Products
      </Button>
    ) : tile === 'out' ? (
      <Button variant="primary" onClick={() => onOpenProducts('out_of_stock')}>
        Open in Products
      </Button>
    ) : tile === 'total' ? (
      <Button variant="primary" onClick={() => onOpenProducts()}>
        Open Products
      </Button>
    ) : undefined;

  return (
    <Modal isOpen onClose={onClose} title={TITLES[tile]} size="xl" footer={footer}>
      <div className="kpi-modal" data-testid={`kpi-modal-${tile}`}>
        {tile === 'total' && (
          <>
            <p className="kpi-modal__lead">
              {metrics.total_products.toLocaleString()} products across{' '}
              {scopeStoreId
                ? (stores.find((s) => s.id === scopeStoreId)?.name ?? 'this store')
                : `${stores.length} stores`}{' '}
              and {totalCategories} categories.
            </p>
            <div className="kpi-modal__split">
              <section>
                <h3>By category</h3>
                <div className="kpi-donut-legend">
                  {topCategories.map((c) => (
                    <div key={c.category} className="kpi-legend-row">
                      <span>{c.category}</span>
                      <span>
                        {c.count.toLocaleString()} · {((c.count / donutTotal) * 100).toFixed(1)}%
                      </span>
                    </div>
                  ))}
                  {otherCount > 0 && (
                    <div className="kpi-legend-row">
                      <span>Other</span>
                      <span>
                        {otherCount.toLocaleString()} ·{' '}
                        {((otherCount / donutTotal) * 100).toFixed(1)}%
                      </span>
                    </div>
                  )}
                </div>
              </section>
              <section>
                <h3>By store</h3>
                <Bars data={productsByStore} color="var(--it-green)" />
              </section>
            </div>
          </>
        )}

        {tile === 'stock' && (
          <>
            <p className="kpi-modal__lead">
              {metrics.total_stock_units.toLocaleString()} units on hand in the current scope.
            </p>
            <h3>Units by store</h3>
            <Bars data={byStore} color="var(--it-blue)" />
          </>
        )}

        {tile === 'low' && (
          <>
            <p className="kpi-modal__lead">
              {metrics.distinct_low_stock_products.toLocaleString()} products are low in at least
              one store. Threshold defaults to 5 when a product has none set.
            </p>
            {lowGroups.length === 0 ? (
              <EmptyState heading="All good" body="No products are below their threshold." />
            ) : (
              <div className="kpi-low-list">
                {lowGroups.slice(0, 100).map(([productId, group]) => (
                  <div className="kpi-low-row" key={productId}>
                    <span className="kpi-low-row__name">{group.product_name}</span>
                    <span className="kpi-low-row__chips">
                      {group.chips.map((chip, i) => (
                        <span className="catalog-store-chip" key={`${chip.label}-${i}`}>
                          {chip.label} {chip.qty}/{chip.threshold}
                        </span>
                      ))}
                    </span>
                    <span className="kpi-low-row__total">{group.total.toLocaleString()}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tile === 'out' && (
          <>
            <p className="kpi-modal__lead">
              {metrics.distinct_out_of_stock_products.toLocaleString()} products have nothing on
              hand in the current scope.
            </p>
            <div className="kpi-modal__split">
              <section>
                <h3>By category</h3>
                <Bars data={outByCategory} color="var(--it-red)" />
              </section>
              <section>
                <h3>By store</h3>
                <Bars data={outByStore} color="var(--it-red)" />
              </section>
            </div>
          </>
        )}

        {tile === 'sold' && (
          <>
            <p className="kpi-modal__lead">
              {unitsSold === null || unitsSold === undefined
                ? '— units sold for the selected range (sales data unavailable).'
                : `${unitsSold.toLocaleString()} units sold in the selected range.`}
            </p>
            <h3>Top products</h3>
            {mostSold.length === 0 ? (
              <EmptyState heading="No sales data" body="Sales will appear here." />
            ) : (
              <div className="kpi-sold-list">
                {mostSold.map((p, i) => (
                  <div className="kpi-sold-row" key={p.product_id}>
                    <span className="kpi-sold-rank">{i + 1}</span>
                    <span className="kpi-sold-name">{p.product_name}</span>
                    <span className="kpi-sold-cat">{p.category}</span>
                    <span className="kpi-sold-units">{p.units_sold.toLocaleString()}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tile === 'sync' && (
          <>
            <p className="kpi-modal__lead">
              Healthy under 30 min · delayed under 2 h · stale after that.
              {scopeStoreId ? ' Showing the selected store.' : ''}
            </p>
            <div className="kpi-sync-table-wrap">
              <table className="dash-table kpi-sync-table">
                <thead>
                  <tr>
                    <th>Store</th>
                    <th>Last sync</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {stores
                    .filter((s) => !scopeStoreId || s.id === scopeStoreId)
                    .map((s) => {
                      const status = syncStatus(s.last_sync_at);
                      return (
                        <tr key={s.id}>
                          <td>
                            <strong>{s.code}</strong> {s.name}
                          </td>
                          <td className="web-cell-mono">{ageLabel(s.last_sync_at)}</td>
                          <td>
                            <span className={`sync-pill sync-pill--${status.cls}`}>
                              {status.label}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
              {stores.length === 0 && (
                <EmptyState heading="No stores" body="No accessible stores were found." />
              )}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
