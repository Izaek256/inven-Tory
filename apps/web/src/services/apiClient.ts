/**
 * Thin API client for the invenTory central API.
 *
 * All requests include the Bearer token stored in memory (optionally
 * persisted in IndexedDB via idb-keyval so it survives a page reload).
 *
 * On 401: clears the token, clears the React Query cache, and signals app
 * state to show the login screen — no page reload, no data loss.
 *
 * Features:
 * - Request timeout (default 30 s) with AbortController
 * - In-flight GET deduplication (never deduplicates POST/PUT/PATCH/DELETE)
 * - Response caching for GET requests only (TTL from VITE_API_CACHE_TTL_MS)
 * - POST/PUT/PATCH/DELETE responses are NEVER cached
 */

function _getBaseUrl(): string {
  const envBaseUrl = import.meta.env.VITE_API_BASE_URL;
  if (envBaseUrl) return envBaseUrl;
  if (import.meta.env.DEV) return 'http://localhost:8000/api/v1';
  throw new Error('VITE_API_BASE_URL is not configured. Set it in your .env file.');
}

const BASE_URL = _getBaseUrl().replace(/\/$/, '');

import { del, get, set } from 'idb-keyval';
import { clearProductIndex } from '../utils/productIndexStorage';

let _token: string | null = null;

/** Callback set by App to handle 401 without a page reload. */
let _on401: (() => void) | null = null;

export function set401Handler(handler: () => void): void {
  _on401 = handler;
}

export async function initToken(): Promise<string | null> {
  const token = await get('auth_token');
  if (typeof token === 'string') _token = token;
  return _token;
}

export function getToken(): string | null {
  return _token;
}

export function setToken(token: string): void {
  _token = token;
  void set('auth_token', token);
}

export function clearToken(): void {
  const previous = _token;
  _token = null;
  void del('auth_token');
  // Scope the persisted search index to the user and drop it on sign-out.
  clearProductIndex(previous);
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** In-flight GET deduplication map. POST/PUT/PATCH/DELETE are never added here. */
const inFlightGets = new Map<string, Promise<unknown>>();

/** GET-only response cache. */
const cacheMap = new Map<string, { data: unknown; expiresAt: number }>();

function getCacheTTL(): number {
  return Number(import.meta.env.VITE_API_CACHE_TTL_MS ?? 10_000); // 10 s default (down from 30)
}

export function clearCache(): void {
  cacheMap.clear();
  inFlightGets.clear();
}

export function clearInFlight(): void {
  inFlightGets.clear();
}

async function request<T>(
  path: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase();
  const isGet = method === 'GET';

  const token = getToken();
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(init.headers ?? {}),
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const signal = init.signal ? combineSignals(init.signal, controller.signal) : controller.signal;

  // GET-only: check cache and deduplicate in-flight
  if (isGet) {
    const now = Date.now();
    const cached = cacheMap.get(path);
    if (cached && cached.expiresAt > now) {
      clearTimeout(timeoutId);
      return cached.data as T;
    }
    const existing = inFlightGets.get(path);
    if (existing) {
      clearTimeout(timeoutId);
      return existing as Promise<T>;
    }
  }

  const run = (async (): Promise<T> => {
    let resp: Response;
    try {
      resp = await fetch(`${BASE_URL}${path}`, { ...init, headers, signal });
    } catch (err) {
      if (isGet) inFlightGets.delete(path);
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    if (isGet) inFlightGets.delete(path);

    if (resp.status === 401) {
      clearToken();
      // Notify App to show the login screen (no reload, no data loss)
      if (_on401) {
        _on401();
      } else {
        // Fallback: only reload if no handler is registered yet
        window.location.reload();
      }
      throw new Error('Session expired — please log in again.');
    }

    if (!resp.ok) {
      let detail = resp.statusText;
      try {
        const body = (await resp.json()) as { detail?: string };
        if (body.detail) detail = body.detail;
      } catch {
        // ignore
      }
      throw new Error(detail);
    }

    const data = (await resp.json()) as T;

    // Cache GET responses only
    if (isGet) {
      cacheMap.set(path, { data, expiresAt: Date.now() + getCacheTTL() });
    }

    return data;
  })();

  if (isGet) inFlightGets.set(path, run);
  return run;
}

function combineSignals(...signals: (AbortSignal | null)[]): AbortSignal {
  const controller = new AbortController();
  for (const sig of signals) {
    if (sig) sig.addEventListener('abort', () => controller.abort());
  }
  return controller.signal;
}

export const api = {
  get: <T>(path: string, timeoutMs?: number): Promise<T> => request<T>(path, {}, timeoutMs),
  post: <T>(path: string, body: unknown, timeoutMs?: number): Promise<T> =>
    request<T>(path, { method: 'POST', body: JSON.stringify(body) }, timeoutMs),
  put: <T>(path: string, body: unknown, timeoutMs?: number): Promise<T> =>
    request<T>(path, { method: 'PUT', body: JSON.stringify(body) }, timeoutMs),
  patch: <T>(path: string, body: unknown, timeoutMs?: number): Promise<T> =>
    request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }, timeoutMs),
  delete: <T>(path: string, timeoutMs?: number): Promise<T> =>
    request<T>(path, { method: 'DELETE' }, timeoutMs),
  request,
};

export function abortAll(): void {
  inFlightGets.clear();
}
