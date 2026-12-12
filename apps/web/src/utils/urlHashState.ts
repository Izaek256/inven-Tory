/**
 * URL hash state management for the Products view.
 *
 * Handles parsing and syncing state to/from the URL hash:
 * #products?q=freez&status=low&store=<id>&cat=General&sort=total:desc&page=2&view=grid
 *
 * Invalid values fall back to defaults.
 */

import React from 'react';

export interface ProductsHashState {
  q: string; // search query
  status: 'all' | 'in_stock' | 'low_stock' | 'out_of_stock';
  store: string; // store_id or 'all'
  cat: string; // category or 'all'
  brand: string; // brand or 'all'
  sort: string; // field:asc or field:desc
  page: number;
  view: 'list' | 'grid';
}

const DEFAULT_STATE: ProductsHashState = {
  q: '',
  status: 'all',
  store: 'all',
  cat: 'all',
  brand: 'all',
  sort: 'name:asc',
  page: 1,
  view: 'list',
};

/** Parse the current URL hash into state. Ignores non-products hashes. */
export function parseProductsHash(): ProductsHashState {
  const hash = window.location.hash.slice(1); // remove #
  if (!hash || !hash.startsWith('products')) {
    return DEFAULT_STATE;
  }

  const [prefix, queryString] = hash.split('?');
  if (prefix !== 'products' || !queryString) {
    return DEFAULT_STATE;
  }

  const params = new URLSearchParams(queryString);
  const state: ProductsHashState = { ...DEFAULT_STATE };

  if (params.has('q')) state.q = params.get('q') ?? '';
  if (params.has('status')) {
    const s = params.get('status');
    if (s === 'in_stock' || s === 'low_stock' || s === 'out_of_stock') {
      state.status = s;
    }
  }
  if (params.has('store')) state.store = params.get('store') ?? 'all';
  if (params.has('cat')) state.cat = params.get('cat') ?? 'all';
  if (params.has('brand')) state.brand = params.get('brand') ?? 'all';
  if (params.has('sort')) state.sort = params.get('sort') ?? DEFAULT_STATE.sort;
  if (params.has('page')) {
    const p = parseInt(params.get('page') ?? '1', 10);
    if (!isNaN(p) && p >= 1) state.page = p;
  }
  if (params.has('view')) {
    const v = params.get('view');
    if (v === 'list' || v === 'grid') state.view = v;
  }

  return state;
}

/** Update the URL hash to reflect the current state. */
export function updateProductsHash(state: ProductsHashState): void {
  const params = new URLSearchParams();

  if (state.q) params.set('q', state.q);
  if (state.status !== 'all') params.set('status', state.status);
  if (state.store !== 'all') params.set('store', state.store);
  if (state.cat !== 'all') params.set('cat', state.cat);
  if (state.brand !== 'all') params.set('brand', state.brand);
  if (state.sort !== DEFAULT_STATE.sort) params.set('sort', state.sort);
  if (state.page !== 1) params.set('page', String(state.page));
  if (state.view !== 'list') params.set('view', state.view);

  const queryString = params.toString();
  const newHash = queryString ? `#products?${queryString}` : '#products';

  // Only update if changed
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
