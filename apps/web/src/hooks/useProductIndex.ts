/**
 * useProductIndex — loads the compact search index from /products/search-index
 * and keeps it fresh via live events and periodic revalidation.
 *
 * Returns the index (array of SearchIndexProduct) keyed by store list,
 * plus loading/error state.
 *
 * The index is persisted to IndexedDB via idb-keyval so the next page load
 * is instant (no network wait until revalidation completes in the background).
 *
 * Key behaviours:
 * - First load: fetch full index, persist it
 * - Subsequent loads: return persisted index immediately, revalidate async
 * - Live events: on stock/product change, fetch delta (?since=<version>)
 *   and merge into the index
 * - Window focus / network reconnect: revalidate
 * - staleTime: 60 s (React Query default override)
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { UseQueryResult } from '@tanstack/react-query';
import { get as idbGet, set as idbSet } from 'idb-keyval';
import { getToken } from '../services/apiClient';
import { productIndexKey } from '../utils/productIndexStorage';

export interface SearchIndexStore {
  id: string;
  code: string;
  name: string;
}

export interface SearchIndexProduct {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  model: string | null;
  category: string;
  barcode: string | null;
  alternate_names: string | null;
  unit: string;
  low_stock_threshold: number | null;
  is_active: boolean;
  q: Record<string, number>; // store_id → AVAILABLE qty
}

export interface ProductIndex {
  version: string;
  generated_at: string;
  stores: SearchIndexStore[];
  products: SearchIndexProduct[];
  is_delta?: boolean;
  deleted_ids?: string[];
}

function getBaseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000/api/v1').replace(/\/$/, '');
}

async function fetchIndexFromServer(since?: string): Promise<ProductIndex | null> {
  const token = getToken();
  if (!token) return null;
  const url = `${getBaseUrl()}/products/search-index${since ? `?since=${encodeURIComponent(since)}` : ''}`;
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (resp.status === 304) return null; // unchanged
  if (!resp.ok) throw new Error(`Search index fetch failed: ${resp.status}`);
  return resp.json();
}

async function loadOrFetchIndex(): Promise<ProductIndex> {
  const idbKey = productIndexKey(getToken());
  // Try IndexedDB first
  const cached: ProductIndex | undefined = await idbGet(idbKey);
  if (cached) {
    // Kick off background revalidation (do not await)
    fetchIndexFromServer(cached.version)
      .then(async (fresh) => {
        if (fresh && !fresh.is_delta) {
          await idbSet(idbKey, fresh);
        } else if (fresh && fresh.is_delta) {
          // Merge delta into cached
          const updated = applyDelta(cached, fresh);
          await idbSet(idbKey, updated);
        }
      })
      .catch(() => {
        /* background revalidation failure is non-fatal */
      });
    return cached;
  }

  // No cache — fetch full index
  const fresh = await fetchIndexFromServer();
  if (!fresh) throw new Error('Empty response from search-index endpoint');
  await idbSet(idbKey, fresh).catch(() => {}); // persist; ignore errors
  return fresh;
}

export function applyDelta(base: ProductIndex, delta: ProductIndex): ProductIndex {
  if (!delta.is_delta) return delta; // full refresh

  const productMap = new Map(base.products.map((p) => [p.id, p]));

  // Apply changes
  for (const p of delta.products) {
    productMap.set(p.id, p);
  }

  // Remove deleted
  for (const id of delta.deleted_ids ?? []) {
    productMap.delete(id);
  }

  return {
    version: delta.version,
    generated_at: delta.generated_at,
    stores: delta.stores.length > 0 ? delta.stores : base.stores,
    products: Array.from(productMap.values()),
  };
}

export function useProductIndex(): UseQueryResult<ProductIndex, Error> & {
  patchIndex: (eventVersion?: string) => Promise<void>;
} {
  const queryClient = useQueryClient();

  const query = useQuery<ProductIndex>({
    queryKey: ['productIndex'],
    queryFn: loadOrFetchIndex,
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    retry: 2,
    refetchOnWindowFocus: true,
    refetchInterval: 5 * 60_000, // safety net every 5 min
  });

  /**
   * Patch the in-memory index after receiving a live event.
   * Called by useLiveEvents when stock or product events arrive.
   */
  async function patchIndex(eventVersion?: string): Promise<void> {
    const current = queryClient.getQueryData<ProductIndex>(['productIndex']);
    if (!current) {
      // Not loaded yet — trigger a full load
      await queryClient.invalidateQueries({ queryKey: ['productIndex'] });
      return;
    }
    try {
      const delta = await fetchIndexFromServer(eventVersion ?? current.version);
      if (!delta) return;
      const updated = applyDelta(current, delta);
      queryClient.setQueryData(['productIndex'], updated);
      await idbSet(productIndexKey(getToken()), updated).catch(() => {});
    } catch {
      // On error, invalidate to trigger a fresh load
      await queryClient.invalidateQueries({ queryKey: ['productIndex'] });
    }
  }

  return { ...query, patchIndex };
}
