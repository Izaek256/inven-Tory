import React, { useState, useEffect, useCallback, useRef } from 'react';
import { ArrowUpCircle, Check, History } from 'lucide-react';
import { searchProductsFts5, getProductsByStore } from '../services/tauriProductService';
import {
  sellStock,
  getStockBalancesForStore,
  getRecentReceipts,
  getReceiptForEdit,
  receiptNumberExists,
  updateTransaction,
  deleteTransaction,
  finalizeReceiptEdit,
  type RecentReceipt,
  type ReceiptForEdit,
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
import { RecentReceiptsSidebar } from '../components/RecentReceiptsSidebar';

// ─── Recent receipts paging ──────────────────────────────────────────────────

const RECEIPTS_PAGE_SIZE = 200;
const SIDEBAR_STORAGE_KEY = 'inven_tory_sale_receipts_sidebar_open';

// ─── Component ────────────────────────────────────────────────────────────────

export const SaleStockView: React.FC = () => {
  const { activeStoreId } = useActiveStore();
  const viewRef = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(0);

  // Recent receipts sidebar (DB-backed)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [recentReceipts, setRecentReceipts] = useState<RecentReceipt[]>([]);
  const [recentTotal, setRecentTotal] = useState(0);
  const [recentSearch, setRecentSearch] = useState('');
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentLoadingMore, setRecentLoadingMore] = useState(false);
  const [receiptsRefreshKey, setReceiptsRefreshKey] = useState(0);
  const [editReceipt, setEditReceipt] = useState<ReceiptForEdit | null>(null);
  const [receiptNotice, setReceiptNotice] = useState<string | null>(null);
  const [highlightedReceipt, setHighlightedReceipt] = useState<number>(-1);
  const [focusReceiptToken, setFocusReceiptToken] = useState(0);
  const receiptsSearchRef = useRef<HTMLInputElement | null>(null);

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
      if (!activeStoreId) return null;
      try {
        const exists = await receiptNumberExists(activeStoreId, receiptNumber.trim());
        return exists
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
      // One bulk read instead of one IPC round-trip per product.
      const totals = new Map<string, number>();
      for (const item of items) {
        totals.set(item.productId, (totals.get(item.productId) ?? 0) + item.quantity);
      }
      const balances = await getStockBalancesForStore(activeStoreId);
      if (balances.size > 0) {
        for (const [productId, quantity] of totals) {
          const available = balances.get(productId) ?? 0;
          if (quantity > available) {
            const name = items.find((i) => i.productId === productId)?.productName ?? productId;
            return {
              ok: false,
              error: `Insufficient stock for ${name}. Available quantity: ${available}. Cannot sell ${quantity} units.`,
            };
          }
        }
      }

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
      }

      // Refresh the panel's stock labels from the database after the receipt
      // lands, so repeated products and multiple rows stay accurate.
      void loadAllProducts();
      setReceiptsRefreshKey((k) => k + 1);
      return { ok: true };
    },
    [activeStoreId, sessionUserId, sessionDeviceId, loadAllProducts],
  );

  // ── Recent receipts (DB-backed sidebar) ──────────────────────────────────

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarOpen ? '1' : '0');
    } catch {
      // storage unavailable — the toggle still works for this session
    }
  }, [sidebarOpen]);

  // The receipts panel is a column only when the content area can hold it
  // (table >= 520px + two 320px panels + gutters). Otherwise it overlays.
  useEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    const update = (): void => setContentWidth(el.clientWidth);
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const receiptsWide = contentWidth >= 1280;

  // Ctrl+R (dispatched by the app-level handler) opens/focuses the receipts panel.
  useEffect(() => {
    const openReceipts = (): void => {
      setSidebarOpen(true);
      window.setTimeout(() => {
        const input = receiptsSearchRef.current;
        if (input) {
          input.focus();
          input.select();
        }
      }, 0);
    };
    window.addEventListener('inven-tory:focus-receipts', openReceipts);
    return (): void => window.removeEventListener('inven-tory:focus-receipts', openReceipts);
  }, []);

  // Keep the keyboard highlight inside the current result set.
  useEffect(() => {
    setHighlightedReceipt((index) =>
      index < recentReceipts.length ? index : recentReceipts.length > 0 ? 0 : -1,
    );
  }, [recentReceipts]);

  const closeReceipts = useCallback((): void => {
    setSidebarOpen(false);
    setFocusReceiptToken((token) => token + 1);
  }, []);

  useEffect(() => {
    if (!activeStoreId) {
      setRecentReceipts([]);
      setRecentTotal(0);
      setRecentLoading(false);
      return;
    }
    let cancelled = false;
    setRecentLoading(true);
    const timer = setTimeout(async () => {
      const page = await getRecentReceipts(activeStoreId, recentSearch, RECEIPTS_PAGE_SIZE, 0);
      if (cancelled) return;
      setRecentReceipts(page.items);
      setRecentTotal(page.total);
      setRecentLoading(false);
    }, 200);
    return (): void => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [activeStoreId, recentSearch, receiptsRefreshKey]);

  const loadMoreReceipts = useCallback(async (): Promise<void> => {
    if (!activeStoreId || recentLoadingMore) return;
    setRecentLoadingMore(true);
    try {
      const page = await getRecentReceipts(
        activeStoreId,
        recentSearch,
        RECEIPTS_PAGE_SIZE,
        recentReceipts.length,
      );
      setRecentTotal(page.total);
      setRecentReceipts((prev) => [...prev, ...page.items]);
    } finally {
      setRecentLoadingMore(false);
    }
  }, [activeStoreId, recentSearch, recentReceipts.length, recentLoadingMore]);

  const handleOpenReceipt = useCallback(
    async (receiptNumber: string): Promise<void> => {
      if (!activeStoreId) return;
      if (editReceipt && editReceipt.reference_number !== receiptNumber) {
        if (!window.confirm('Discard unsaved changes to the receipt you are editing?')) {
          return;
        }
      }
      try {
        const loaded = await getReceiptForEdit(activeStoreId, receiptNumber);
        setEditReceipt(loaded);
        setReceiptNotice(null);
        // Wide: keep the column visible. Narrow: selecting closes the drawer.
        setSidebarOpen(receiptsWide);
      } catch (err) {
        setReceiptNotice(
          `Could not open receipt ${receiptNumber}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    },
    [activeStoreId, editReceipt, receiptsWide],
  );

  const handleCloseEdit = useCallback(
    (saved?: boolean): void => {
      setEditReceipt(null);
      if (saved) {
        setReceiptsRefreshKey((k) => k + 1);
        void loadAllProducts();
      }
    },
    [loadAllProducts],
  );

  const handleUpdateReceipt = useCallback(
    async (payload: {
      receiptNumber: string;
      customerName: string | null;
      items: SaleReceiptItem[];
    }): Promise<{ ok: boolean; error?: string; message?: string }> => {
      if (!activeStoreId || !editReceipt) {
        return { ok: false, error: 'No saved receipt is loaded.' };
      }
      const original = editReceipt.lines;
      const originalById = new Map(original.map((line) => [line.transaction_id, line]));

      // Pre-flight the net stock increase per product. Deletes free stock
      // first, so only the positive difference needs to be available.
      const desired = new Map<string, number>();
      for (const item of payload.items) {
        desired.set(item.productId, (desired.get(item.productId) ?? 0) + item.quantity);
      }
      const before = new Map<string, number>();
      for (const line of original) {
        before.set(line.product_id, (before.get(line.product_id) ?? 0) + line.quantity);
      }
      let balances: Map<string, number> | null = null;
      for (const [productId, quantity] of desired) {
        const extra = quantity - (before.get(productId) ?? 0);
        if (extra <= 0) continue;
        try {
          balances ??= await getStockBalancesForStore(activeStoreId);
          if (balances.size === 0) break;
          const available = balances.get(productId) ?? 0;
          if (extra > available) {
            const name =
              payload.items.find((item) => item.productId === productId)?.productName ?? productId;
            return {
              ok: false,
              error: `Insufficient stock for ${name}. Available quantity: ${available}. Cannot sell ${extra} more units.`,
            };
          }
        } catch {
          // Let the authoritative write path reject if the read failed.
        }
      }

      const keptIds = new Set(
        payload.items.map((item) => item.transactionId).filter((id): id is string => !!id),
      );
      const deletes = new Set<string>();
      const updates: Array<{ transactionId: string; quantity: number }> = [];
      const inserts: SaleReceiptItem[] = [];

      for (const item of payload.items) {
        if (!item.transactionId) {
          inserts.push(item);
          continue;
        }
        const originalLine = originalById.get(item.transactionId);
        if (!originalLine) {
          inserts.push({ ...item, transactionId: null });
        } else if (originalLine.product_id !== item.productId) {
          // Product cannot be changed in place — replace the line.
          deletes.add(item.transactionId);
          inserts.push({ ...item, transactionId: null });
        } else if (originalLine.quantity !== item.quantity) {
          updates.push({ transactionId: item.transactionId, quantity: item.quantity });
        }
      }
      for (const line of original) {
        if (!keptIds.has(line.transaction_id)) deletes.add(line.transaction_id);
      }

      try {
        // Reuse the Day Books mutation commands exactly: they adjust stock and
        // reset the outbox event for the same transaction_id.
        for (const transactionId of deletes) {
          await deleteTransaction(transactionId);
        }
        for (const update of updates) {
          await updateTransaction({
            transaction_id: update.transactionId,
            quantity_delta: -update.quantity,
            reference_number: payload.receiptNumber,
          });
        }
        for (const item of inserts) {
          await sellStock({
            store_id: activeStoreId,
            product_id: item.productId,
            movement_type: 'SALE',
            quantity: item.quantity,
            reference_number: payload.receiptNumber,
            customer_name: payload.customerName ?? undefined,
            user_id: sessionUserId,
            device_id: sessionDeviceId,
          });
        }
        await finalizeReceiptEdit(activeStoreId, payload.receiptNumber, payload.customerName);
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const totalUnits = payload.items.reduce((sum, item) => sum + item.quantity, 0);
      const message = `Receipt ${payload.receiptNumber} updated: now ${payload.items.length} item${
        payload.items.length === 1 ? '' : 's'
      }, ${totalUnits} unit${totalUnits === 1 ? '' : 's'} (${inserts.length} added)`;
      setReceiptNotice(message);
      void loadAllProducts();
      return { ok: true, message };
    },
    [activeStoreId, editReceipt, sessionUserId, sessionDeviceId, loadAllProducts],
  );

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div
      ref={viewRef}
      className="sale-stock-view"
      data-testid="sale-stock-view"
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        minHeight: 0,
      }}
    >
      {/* Header */}
      <div
        className="view-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <ArrowUpCircle size={24} color="var(--it-green)" />
          <div>
            <h2 className="view-title">Sale / Issue Stock</h2>
            <p className="view-subtitle">
              Record outgoing inventory to customers, waste, or internal consumption
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSidebarOpen((open) => !open)}
          data-testid="toggle-recent-receipts"
          aria-pressed={sidebarOpen}
          aria-label={sidebarOpen ? 'Hide recent receipts' : 'Show recent receipts'}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '8px',
            padding: '6px 10px',
            border: `1px solid ${sidebarOpen ? 'var(--amber)' : 'var(--it-border)'}`,
            borderRadius: 'var(--it-r-sm)',
            backgroundColor: sidebarOpen ? 'var(--amber-tint)' : 'var(--it-card)',
            color: sidebarOpen ? 'var(--amber-ink)' : 'var(--it-text-secondary)',
            fontSize: '12px',
            fontWeight: 600,
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          <History size={14} aria-hidden="true" />
          <span>Recent receipts</span>
          <span
            style={{
              fontFamily: 'var(--it-font-mono)',
              fontSize: '10px',
              padding: '1px 5px',
              borderRadius: 'var(--it-r-sm)',
              border: '1px solid var(--it-border)',
              color: 'var(--it-text-secondary)',
            }}
          >
            Ctrl+R
          </span>
          <span
            style={{
              fontFamily: 'var(--it-font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontSize: '11px',
              padding: '1px 6px',
              borderRadius: '999px',
              backgroundColor: 'var(--it-card)',
              border: '1px solid var(--it-border)',
              color: 'var(--it-text-secondary)',
            }}
          >
            {recentTotal}
          </span>
        </button>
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
          {receiptNotice && (
            <div
              className="it-toast it-toast--success"
              data-testid="sale-receipt-notice"
              style={{ marginBottom: '12px' }}
            >
              <Check size={16} aria-hidden="true" />
              <span>{receiptNotice}</span>
            </div>
          )}

          <SaleReceiptEntry
            key={`${activeStoreId}:${editReceipt?.reference_number ?? 'new'}`}
            allItems={allProducts}
            suggestions={searchResults}
            searchQuery={searchQuery}
            onSearchQueryChange={handleSearchQueryChange}
            resolveProduct={resolveProduct}
            validateReceipt={handleValidateReceipt}
            onSave={editReceipt ? handleUpdateReceipt : handleSaveReceipt}
            editMode={editReceipt}
            onCloseEdit={handleCloseEdit}
            onOpenDuplicate={(receiptNumber) => void handleOpenReceipt(receiptNumber)}
            receiptsOpen={sidebarOpen}
            receiptsWide={receiptsWide}
            onCloseReceipts={closeReceipts}
            focusReceiptToken={focusReceiptToken}
            receiptsPanel={
              <RecentReceiptsSidebar
                receipts={recentReceipts}
                total={recentTotal}
                search={recentSearch}
                loading={recentLoading}
                hasMore={recentReceipts.length < recentTotal}
                loadingMore={recentLoadingMore}
                activeReference={editReceipt?.reference_number ?? null}
                highlightedIndex={highlightedReceipt}
                onHighlightedIndexChange={setHighlightedReceipt}
                searchInputRef={receiptsSearchRef}
                onSearchChange={(value) => {
                  setRecentSearch(value);
                  setHighlightedReceipt(-1);
                }}
                onSelect={(receiptNumber) => void handleOpenReceipt(receiptNumber)}
                onLoadMore={() => void loadMoreReceipts()}
              />
            }
          />

          {sidebarOpen && !receiptsWide && (
            <div
              data-testid="recent-receipts-drawer"
              style={{
                position: 'absolute',
                top: 0,
                right: 0,
                bottom: 0,
                width: 'min(360px, 92%)',
                zIndex: 30,
                display: 'flex',
                flexDirection: 'column',
                padding: '12px',
                backgroundColor: 'var(--it-card)',
                borderLeft: '1px solid var(--it-border)',
                boxShadow: 'var(--it-shadow-lg)',
              }}
            >
              <RecentReceiptsSidebar
                receipts={recentReceipts}
                total={recentTotal}
                search={recentSearch}
                loading={recentLoading}
                hasMore={recentReceipts.length < recentTotal}
                loadingMore={recentLoadingMore}
                activeReference={editReceipt?.reference_number ?? null}
                highlightedIndex={highlightedReceipt}
                onHighlightedIndexChange={setHighlightedReceipt}
                searchInputRef={receiptsSearchRef}
                onSearchChange={(value) => {
                  setRecentSearch(value);
                  setHighlightedReceipt(-1);
                }}
                onSelect={(receiptNumber) => void handleOpenReceipt(receiptNumber)}
                onLoadMore={() => void loadMoreReceipts()}
                onClose={closeReceipts}
              />
            </div>
          )}

          <SaleShortcutHints />
        </>
      )}
    </div>
  );
};
