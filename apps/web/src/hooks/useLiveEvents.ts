/**
 * useLiveEvents — connects to GET /api/v1/events/stream and invalidates
 * React Query keys when the server pushes a change notification.
 *
 * Behaviour:
 * - Connects when authenticated and the tab is visible.
 * - Reconnects with exponential backoff (1s → 2s → 4s → 8s → max 30s).
 * - On each event: debounces ~300 ms, then invalidates only the affected
 *   query keys (scoped by store_id / product_id when given).
 * - Also patches the in-memory search index via the useProductIndex hook.
 * - Falls back to 15 s polling when the stream is down.
 * - Exposes a status: 'live' | 'reconnecting' | 'offline'.
 * - Reports the age of the last update for the header chip.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getToken } from '../services/apiClient';
import { useProductIndex } from './useProductIndex';

export type LiveStatus = 'live' | 'reconnecting' | 'offline';

interface SSEEvent {
  id: string;
  type: string;
  store_ids: string[];
  product_ids: string[];
  ts: string;
}

interface UseLiveEventsResult {
  status: LiveStatus;
  lastUpdatedAt: Date | null;
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const DEBOUNCE_MS = 300;
const POLL_INTERVAL_MS = 15_000;

function getBaseUrl(): string {
  return (import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000/api/v1').replace(/\/$/, '');
}

export function useLiveEvents(enabled: boolean = true): UseLiveEventsResult {
  const queryClient = useQueryClient();
  const { patchIndex } = useProductIndex();
  const [status, setStatus] = useState<LiveStatus>('reconnecting');
  const [lastUpdatedAt, setLastUpdatedAt] = useState<Date | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backoffRef = useRef(BASE_BACKOFF_MS);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pendingEventsRef = useRef<SSEEvent[]>([]);

  const invalidateForEvents = useCallback(
    (events: SSEEvent[]) => {
      const storeIds = new Set<string>();
      const productIds = new Set<string>();
      const types = new Set<string>();

      for (const ev of events) {
        types.add(ev.type);
        for (const s of ev.store_ids) storeIds.add(s);
        for (const p of ev.product_ids) productIds.add(p);
      }

      const allStores = storeIds.has('all') || storeIds.size === 0;
      const allProducts = productIds.has('all') || productIds.size === 0;

      // Invalidate dashboard metrics (always — KPI tiles)
      void queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
      void queryClient.invalidateQueries({ queryKey: ['recentActivity'] });

      if (types.has('stock.changed') || types.has('sync.completed')) {
        void queryClient.invalidateQueries({ queryKey: ['stockTrend'] });
        void queryClient.invalidateQueries({ queryKey: ['stockStatusByCategory'] });
        void queryClient.invalidateQueries({ queryKey: ['operationsSummary'] });
        if (!allStores) {
          for (const sid of storeIds) {
            void queryClient.invalidateQueries({ queryKey: ['storeInventory', sid] });
          }
        } else {
          void queryClient.invalidateQueries({ queryKey: ['storeInventory'] });
        }
      }

      if (types.has('products.changed')) {
        void queryClient.invalidateQueries({ queryKey: ['categoryDistribution'] });
        void queryClient.invalidateQueries({ queryKey: ['mostSoldExtended'] });
        if (!allProducts) {
          for (const pid of productIds) {
            void queryClient.invalidateQueries({ queryKey: ['productInventory', pid] });
          }
        }
      }

      if (types.has('stores.changed')) {
        void queryClient.invalidateQueries({ queryKey: ['listStores'] });
      }

      // Patch search index (async, best-effort)
      const version = events[events.length - 1]?.ts;
      void patchIndex(version);

      setLastUpdatedAt(new Date());
    },
    [queryClient, patchIndex],
  );

  const flushDebounce = useCallback(() => {
    if (pendingEventsRef.current.length === 0) return;
    const events = [...pendingEventsRef.current];
    pendingEventsRef.current = [];
    invalidateForEvents(events);
  }, [invalidateForEvents]);

  const handleEvent = useCallback(
    (ev: SSEEvent) => {
      pendingEventsRef.current.push(ev);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(flushDebounce, DEBOUNCE_MS);
    },
    [flushDebounce],
  );

  const startPolling = useCallback(() => {
    if (pollTimerRef.current) return;
    pollTimerRef.current = setInterval(() => {
      if (document.hidden) return;
      void queryClient.invalidateQueries({ queryKey: ['dashboardMetrics'] });
      void queryClient.invalidateQueries({ queryKey: ['recentActivity'] });
      setLastUpdatedAt(new Date());
    }, POLL_INTERVAL_MS);
  }, [queryClient]);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const connect = useCallback(() => {
    const token = getToken();
    if (!token || document.hidden) return;

    abortRef.current?.abort();
    abortRef.current = new AbortController();
    const { signal } = abortRef.current;

    setStatus('reconnecting');

    const url = `${getBaseUrl()}/events/stream`;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    (async () => {
      try {
        const resp = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
          signal,
        });

        if (!resp.ok || !resp.body) {
          throw new Error(`SSE ${resp.status}`);
        }

        backoffRef.current = BASE_BACKOFF_MS; // reset on successful connect
        setStatus('live');
        stopPolling();

        reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          // Parse SSE lines
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          let currentEvent: Partial<SSEEvent> & { type?: string; data?: string } = {};
          for (const line of lines) {
            if (line.startsWith('event:')) {
              currentEvent.type = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              currentEvent.data = line.slice(5).trim();
            } else if (line.startsWith('id:')) {
              currentEvent.id = line.slice(3).trim();
            } else if (line === '') {
              // End of event
              if (currentEvent.data && currentEvent.type && currentEvent.type !== 'connected') {
                try {
                  const ev: SSEEvent = JSON.parse(currentEvent.data);
                  handleEvent(ev);
                } catch {
                  // ignore parse errors
                }
              }
              currentEvent = {};
            }
          }
        }
      } catch (err) {
        if (signal.aborted) return; // intentional close
        // Connection failed — start polling fallback and schedule reconnect
      }

      if (!signal.aborted) {
        setStatus('reconnecting');
        startPolling();

        const delay = Math.min(backoffRef.current, MAX_BACKOFF_MS);
        backoffRef.current = Math.min(backoffRef.current * 2, MAX_BACKOFF_MS);

        reconnectTimerRef.current = setTimeout(() => {
          if (!signal.aborted) connect();
        }, delay);
      }
    })().catch(() => {});
  }, [handleEvent, startPolling, stopPolling]);

  // Connect/disconnect on auth and visibility changes
  useEffect(() => {
    if (!enabled) {
      setStatus('offline');
      return;
    }

    const token = getToken();
    if (!token) {
      setStatus('offline');
      return;
    }

    connect();

    const handleVisibility = (): void => {
      if (document.hidden) {
        abortRef.current?.abort();
        setStatus('reconnecting');
      } else {
        connect();
      }
    };

    const handleOnline = (): void => connect();
    const handleFocus = (): void => {
      void queryClient.invalidateQueries();
      setLastUpdatedAt(new Date());
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('online', handleOnline);
    window.addEventListener('focus', handleFocus);

    return () => {
      abortRef.current?.abort();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      stopPolling();
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('focus', handleFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // connect once; visibility/focus handlers inside manage reconnects

  return { status, lastUpdatedAt };
}
