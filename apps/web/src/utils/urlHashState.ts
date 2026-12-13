/**
 * URL hash state management for the Products view.
 *
 * #products?q=freez&status=low_stock&store=<id>&cat=General&sort=total:desc&page=2&size=50&view=grid
 *
 * Invalid values fall back to defaults. State survives refresh/back/forward
 * without a router.
 */

import React from 'react';

export type PageSize = 25 | 50 | 100 | 'all';

export interface ProductsHashState {
  q: string; // search query (shared with the header field)
  status: 'all' | 'in_stock' | 'low_stock' | 'out_of_stock';
  store: string; // store_id or 'all'
  cat: string; // category or 'all'
  brand: string; // brand or 'all'
  sort: string; // field:asc or field:desc
  page: number;
  size: PageSize;
  view: 'list' | 'grid';
}

export const DEFAULT_PRODUCTS_STATE: ProductsHashState = {
  q: '',
  status: 'all',
  store: 'all',
  cat: 'all',
  brand: 'all',
  sort: 'name:asc',
  page: 1,
  size: 50,
  view: 'grid',
};

function parseSize(raw: string | null): PageSize {
  if (raw === 'all') return 'all';
  const n = parseInt(raw ?? '', 10);
  return n === 25 || n === 100 ? n : 50;
}

/** Parse the current URL hash into state. Ignores non-products hashes. */
export function parseProductsHash(
  hash = typeof window !== 'undefined' ? window.location.hash : '',
): ProductsHashState {
  const raw = hash.slice(1); // remove #
  if (!raw || !raw.startsWith('products')) {
    return DEFAULT_PRODUCTS_STATE;
  }

  const [prefix, queryString] = raw.split('?');
  if (prefix !== 'products' || !queryString) {
    return DEFAULT_PRODUCTS_STATE;
  }

  const params = new URLSearchParams(queryString);
  const state: ProductsHashState = { ...DEFAULT_PRODUCTS_STATE };

  if (params.has('q')) state.q = params.get('q') ?? '';
  if (params.has('status')) {
    const s = params.get('status');
    if (s === 'in_stock' || s === 'low_stock' || s === 'out_of_stock') {
      state.status = s;
    }
  }
  if (params.has('store')) state.store = params.get('store') || 'all';
  if (params.has('cat')) state.cat = params.get('cat') || 'all';
  if (params.has('brand')) state.brand = params.get('brand') || 'all';
  if (params.has('sort')) {
    const sort = params.get('sort') ?? '';
    if (/^[a-z_]+:(asc|desc)$/i.test(sort)) state.sort = sort;
  }
  if (params.has('page')) {
    const p = parseInt(params.get('page') ?? '1', 10);
    if (!isNaN(p) && p >= 1) state.page = p;
  }
  state.size = parseSize(params.get('size'));
  if (params.has('view')) {
    const v = params.get('view');
    if (v === 'list' || v === 'grid') state.view = v;
  }

  return state;
}

/** Update the URL hash to reflect the current state. */
export function updateProductsHash(state: ProductsHashState): void {
  if (typeof window === 'undefined') return;
  const params = new URLSearchParams();

  if (state.q) params.set('q', state.q);
  if (state.status !== 'all') params.set('status', state.status);
  if (state.store !== 'all') params.set('store', state.store);
  if (state.cat !== 'all') params.set('cat', state.cat);
  if (state.brand !== 'all') params.set('brand', state.brand);
  if (state.sort !== DEFAULT_PRODUCTS_STATE.sort) params.set('sort', state.sort);
  if (state.page !== 1) params.set('page', String(state.page));
  if (state.size !== DEFAULT_PRODUCTS_STATE.size) params.set('size', String(state.size));
  if (state.view !== DEFAULT_PRODUCTS_STATE.view) params.set('view', state.view);

  const queryString = params.toString();
  const newHash = queryString ? `#products?${queryString}` : '#products';

  if (window.location.hash !== newHash) {
    window.location.hash = newHash;
  }
}

/** React hook to sync state with URL hash. */
export function useProductsHashState(): [
  ProductsHashState,
  (updates: Partial<ProductsHashState>) => void,
] {
  const [state, setState] = React.useState<ProductsHashState>(parseProductsHash);

  React.useEffect(() => {
    const handleHashChange = (): void => {
      setState(parseProductsHash());
    };
    window.addEventListener('hashchange', handleHashChange);
    return (): void => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  const updateState = React.useCallback((updates: Partial<ProductsHashState>): void => {
    setState((prev) => {
      const newState = { ...prev, ...updates };
      updateProductsHash(newState);
      return newState;
    });
  }, []);

  return [state, updateState];
}
