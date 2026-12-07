import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import { searchProductsFts5, getProductsByStore } from '../services/tauriProductService';
import {
  sellStock,
  getStockBalance,
  getLocalTransactions,
} from '../services/tauriTransactionService';
import { Product } from '../types/product';
import { CreateTransactionInput } from '../types/transaction';
import { SearchResultItem } from '@invenTory/ui';
import { useActiveStore } from '../context/StoreContext';
import {
  SaleReceiptEntry,
  SaleReceiptItem,
  SaleShortcutHints,
} from '../components/SaleReceiptEntry';

// ─── Entry log (receipts saved in this session) ───────────────────────────────

interface EntryLogItem {
  id: string;
  productName: string;
  sku: string;
  quantity: number;
  referenceNumber: string | null;
  customerName: string | null;
  timestamp: string;
}

// ─── Component ────────────────────────────────────────────────────────────────

export const SaleStockView: React.FC = () => {
  const { activeStoreId } = useActiveStore();
  const [entryLog, setEntryLog] = useState<EntryLogItem[]>([]);

  // Right-panel state: all products (shown by default) + live search results
  const [allProducts, setAllProducts] = useState<SearchResultItem[]>([]);
  const [searchResults, setSearchResults] = useState<SearchResultItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');

  // Product lookup map: id → Product
  const [productMap, setProductMap] = useState<Map<string, Product>>(new Map());

  const [sessionUserId, setSessionUserId] = useState<string>('');
  const [sessionDeviceId, setSessionDeviceId] = useState<string>('');
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Monotonic sequence for in-flight backend searches: responses that come
  // back after a newer search started are stale and must be ignored.
  const searchSeqRef = useRef(0);

  // ── Session ──────────────────────────────────────────────────────────────

  useEffect(() => {
    const loadSession = async (): Promise<void> => {
      try {
        const { getSession } = await import('../services/tauriAuthService');
        const s = await getSession();
        if (s && s.user_id !== undefined && s.user_id !== null && String(s.user_id).trim() !== '') {
          setSessionUserId(String(s.user_id));
        } else if (s && s.username) {
          setSessionUserId(s.username);
        } else {
          setSessionUserId('USER-LOCAL');
        }
        if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
          const { load } = await import('@tauri-apps/plugin-store');
          const store = await load('auth.dat', { autoSave: false });
          const devId = await store.get<string>('device_id');
          setSessionDeviceId(devId || 'SINGLE-USER-DEVICE');
        } else {
          setSessionDeviceId('SINGLE-USER-DEVICE');
        }
      } catch {
        setSessionUserId('USER-LOCAL');
        setSessionDeviceId('SINGLE-USER-DEVICE');
      }
    };
    void loadSession();
  }, []);

  // ── All products (right-panel default, store-scoped) ─────────────────────

  const loadAllProducts = useCallback(async (storeIdOverride?: string): Promise<void> => {
    setSearchResults([]);
    const targetStoreId = storeIdOverride ?? activeStoreId;
    if (!targetStoreId) return;
    try {
      const products = await getProductsByStore(targetStoreId);
      const active = products.filter((p) => p.is_active);

      const items: SearchResultItem[] = active.map((p) => ({
        id: p.id,
        label: p.name,
        subtitle: p.model ?? undefined,
        detail:
          p.stock_quantity !== null && p.stock_quantity !== undefined
            ? `Qty: ${p.stock_quantity}`
            : undefined,
      }));
      setAllProducts(items);

      const pMap = new Map<string, Product>();
      active.forEach((p) => pMap.set(p.id, p));
      setProductMap(pMap);
    } catch {
      // Silently fail — FTS5 search will still work
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Initial load on mount
  useEffect(() => {
    void loadAllProducts();
  }, [loadAllProducts]);

  // Re-load products when the store changes via the global store-switch event.
  useEffect(() => {
    const handler = (e: Event): void => {
      const storeId = (e as CustomEvent<{ storeId: string }>).detail?.storeId;
      if (storeId) {
        void loadAllProducts(storeId);
      }
    };
    window.addEventListener('inven-tory:stores-updated', handler);
    return (): void => {
      window.removeEventListener('inven-tory:stores-updated', handler);
    };
  }, [loadAllProducts]);

  // Clean up the debounced search timer on unmount.
  useEffect(() => {
    return () => {
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }
      searchSeqRef.current += 1;
    };
  }, []);

  // ── Live search (instant local filter + 100 ms debounced backend FTS5) ────

  const handleProductSearch = useCallback(
    (query: string): void => {
      const seq = ++searchSeqRef.current;
      if (searchTimerRef.current) {
        clearTimeout(searchTimerRef.current);
      }

      const q = query.trim().toLowerCase();
      if (!q) {
        setSearchResults([]);
        return;
      }

      const localMatches = allProducts.filter(
        (p) =>
          p.label.toLowerCase().includes(q) ||
          (p.subtitle && p.subtitle.toLowerCase().includes(q)) ||
          (p.detail && p.detail.toLowerCase().includes(q)),
      );
      setSearchResults(localMatches);

      if (localMatches.length > 0) {
        return;
      }

      searchTimerRef.current = setTimeout(async () => {
        try {
          const results = await searchProductsFts5(query, activeStoreId);
          if (seq !== searchSeqRef.current) return;
          const scopedIds = new Set(allProducts.map((p) => p.id));
          const scoped = results.filter((p) => p.is_active && scopedIds.has(p.id));
          setSearchResults(
            scoped.map((p) => ({
              id: p.id,
              label: p.name,
              subtitle: p.model ?? undefined,
              detail:
                p.stock_quantity !== null && p.stock_quantity !== undefined
                  ? `Qty: ${p.stock_quantity}`
                  : undefined,
            })),
          );

          setProductMap((prev) => {
            const next = new Map(prev);
            scoped.forEach((p) => next.set(p.id, p));
            return next;
          });
        } catch {
          // If backend fails, localMatches is already rendered
        }
      }, 100);
    },
    [allProducts, activeStoreId],
  );

  const handleSearchQueryChange = useCallback(
    (query: string): void => {
      setSearchQuery(query);
      handleProductSearch(query);
    },
    [handleProductSearch],
  );

  // ── Product resolution (name / SKU / barcode — same store catalogue) ──────

  const resolveProduct = useCallback(
    (query: string): SearchResultItem | null => {
      const q = query.trim().toLowerCase();
      if (!q) return null;
      for (const product of productMap.values()) {
        if (
          product.name.toLowerCase() === q ||
          product.sku.toLowerCase() === q ||
          (product.barcode && product.barcode.toLowerCase() === q)
        ) {
          return {
            id: product.id,
            label: product.name,
            subtitle: product.model ?? undefined,
          };
        }
      }
      return null;
    },
    [productMap],
  );

  // ── Receipt validation + save ─────────────────────────────────────────────

  const handleValidateReceipt = useCallback(
    async (receiptNumber: string): Promise<string | null> => {
      try {
        const transactions = await getLocalTransactions();
        const key = receiptNumber.trim().toLowerCase();
        const duplicate = transactions.find(
          (tx) =>
            tx.store_id === activeStoreId &&
            tx.movement_type === 'SALE' &&
            (tx.reference_number ?? '').trim().toLowerCase() === key,
        );
        return duplicate
          ? `Receipt No. "${receiptNumber.trim()}" already exists in this store.`
          : null;
      } catch {
        // If local lookup is unavailable, let the authoritative write path run.
        return null;
      }
    },
    [activeStoreId],
  );

  const handleSaveReceipt = useCallback(
    async (payload: {
      receiptNumber: string;
      customerName: string | null;
      items: SaleReceiptItem[];
    }): Promise<{ ok: boolean; error?: string }> => {
      const { receiptNumber, customerName, items } = payload;
      if (!activeStoreId) {
        return { ok: false, error: 'Please select a store from the header.' };
      }
      if (items.length === 0) {
        return { ok: false, error: 'Add at least one item before saving the receipt.' };
      }

      // Pre-flight the same strict-mode negative-stock rule sell_stock applies,
      // aggregated per product, so one bad row cannot leave a half-saved receipt.
      const totals = new Map<string, number>();
      for (const item of items) {
        totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity);
      }
      for (const [productId, quantity] of totals) {
        try {
          const balance = await getStockBalance(activeStoreId, productId);
          if (quantity > balance.quantity) {
            const name = items.find((i) => i.productId === productId)?.productName ?? productId;
            return {
              ok: false,
              error: `Insufficient stock for ${name}. Available quantity: ${balance.quantity}. Cannot sell ${quantity} units.`,
            };
          }
        } catch {
          // Let sellStock be the authoritative check if the read fails.
        }
      }

      const timestamp = new Date().toLocaleTimeString();
      const savedEntries: EntryLogItem[] = [];

      for (const item of items) {
        const input: CreateTransactionInput = {
          store_id: activeStoreId,
          product_id: item.productId,
          movement_type: 'SALE',
          quantity: item.quantity,
          reference_number: receiptNumber,
          customer_name: customerName ?? undefined,
          user_id: sessionUserId,
          device_id: sessionDeviceId,
        };

        try {
          await sellStock(input);
        } catch (err) {
          return {
            ok: false,
            error: String(err instanceof Error ? err.message : err),
          };
        }

        const product = productMap.get(item.productId);
        savedEntries.push({
          id: `${item.productId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          productName: item.productName,
          sku: product?.sku ?? '',
          quantity: item.quantity,
          referenceNumber: receiptNumber,
          customerName,
          timestamp,
        });
      }

      // Refresh the panel's stock labels from the database after the receipt
      // lands, so repeated products and multiple rows stay accurate.
      void loadAllProducts();

      if (savedEntries.length > 0) {
        setEntryLog((prev) => [...savedEntries, ...prev]);
      }
      return { ok: true };
    },
    [activeStoreId, productMap, sessionUserId, sessionDeviceId, loadAllProducts],
  );

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div
      className="sale-stock-view"
      data-testid="sale-stock-view"
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}
    >
      {/* Header */}
      <div className="view-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <ArrowUpCircle size={24} color="var(--it-green)" />
          <div>
            <h2 className="view-title">Sale / Issue Stock</h2>
            <p className="view-subtitle">
              Record outgoing inventory to customers, waste, or internal consumption
            </p>
          </div>
        </div>
      </div>

      {!activeStoreId ? (
        <div
          style={{
            backgroundColor: 'var(--it-card)',
            border: '1px solid var(--it-border)',
            borderRadius: 'var(--it-r-lg)',
            padding: '48px 24px',
            textAlign: 'center',
          }}
        >
          <h3 style={{ marginBottom: '8px' }}>No store selected</h3>
          <p style={{ color: 'var(--it-text-secondary)', marginBottom: '16px' }}>
            Select a store from the header to record stock movements.
          </p>
        </div>
      ) : (
        <>
          <SaleReceiptEntry
            key={activeStoreId}
            allItems={allProducts}
            suggestions={searchResults}
            searchQuery={searchQuery}
            onSearchQueryChange={handleSearchQueryChange}
            resolveProduct={resolveProduct}
            validateReceipt={handleValidateReceipt}
            onSave={handleSaveReceipt}
          />

          {/* ── Session entry log ──────────────────────────────────────── */}
          {entryLog.length > 0 && (
            <div style={{ marginTop: '16px', maxHeight: '30%', flexShrink: 0, overflowY: 'auto' }}>
              <h3
                style={{
                  marginBottom: '12px',
                  fontSize: '16px',
                  fontWeight: 600,
                  color: 'var(--it-text-primary)',
                }}
              >
                Entry Log
              </h3>
              <div
                style={{
                  border: '1px solid var(--it-border)',
                  borderRadius: 'var(--it-r-md)',
                  overflow: 'hidden',
                }}
              >
                <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                  <thead>
                    <tr
                      style={{
                        backgroundColor: 'var(--it-surface)',
                        borderBottom: '1px solid var(--it-border)',
                      }}
                    >
                      {['Product', 'SKU', 'Qty', 'Receipt No.', 'Customer', 'Time'].map((h) => (
                        <th
                          key={h}
                          style={{
                            padding: '8px 12px',
                            textAlign: 'left',
                            fontSize: '11px',
                            fontWeight: 600,
                            textTransform: 'uppercase',
                            letterSpacing: 'var(--it-tracking-label)',
                            color: 'var(--it-text-secondary)',
                          }}
                        >
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {entryLog.map((item) => (
                      <tr key={item.id} style={{ borderBottom: '1px solid var(--it-border)' }}>
                        <td style={{ padding: '8px 12px', fontWeight: 500 }}>{item.productName}</td>
                        <td
                          style={{
                            padding: '8px 12px',
                            fontFamily: 'var(--it-font-mono)',
                            fontSize: '12px',
                          }}
                        >
                          {item.sku}
                        </td>
                        <td
                          style={{
                            padding: '8px 12px',
                            fontFamily: 'var(--it-font-mono)',
                            textAlign: 'right',
                          }}
                        >
                          {item.quantity}
                        </td>
                        <td style={{ padding: '8px 12px' }}>{item.referenceNumber ?? '—'}</td>
                        <td style={{ padding: '8px 12px' }}>{item.customerName ?? '—'}</td>
                        <td
                          style={{
                            padding: '8px 12px',
                            color: 'var(--it-text-secondary)',
                            fontSize: '12px',
                          }}
                        >
                          {item.timestamp}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <SaleShortcutHints />
        </>
      )}
    </div>
  );
};
