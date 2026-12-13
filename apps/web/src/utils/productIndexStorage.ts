/**
 * IndexedDB key for the persisted product index.
 *
 * Keyed by schema version + logged-in user so two accounts on a shared
 * browser never see each other's cached catalogue. Falls back to a token
 * hash when the JWT payload has no stable subject claim.
 */
import { del } from 'idb-keyval';

const SCHEMA_VERSION = 'v1';

export function productIndexKey(token: string | null): string {
  if (!token) return `productIndex:${SCHEMA_VERSION}:anon`;
  let user = '';
  try {
    const payload = JSON.parse(
      atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
    ) as Record<string, unknown>;
    user = String(payload.sub ?? payload.user_id ?? payload.username ?? '');
  } catch {
    user = '';
  }
  if (!user) {
    // djb2 hash — enough to scope by session when the token is opaque.
    let h = 5381;
    for (let i = 0; i < token.length; i++) h = ((h << 5) + h + token.charCodeAt(i)) | 0;
    user = `s${(h >>> 0).toString(36)}`;
  }
  return `productIndex:${SCHEMA_VERSION}:${user}`;
}

export function clearProductIndex(token: string | null): void {
  void del(productIndexKey(token));
}
