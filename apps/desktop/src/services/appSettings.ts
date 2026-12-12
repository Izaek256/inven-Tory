/**
 * Runtime app settings that must survive a restart.
 *
 * The API server URL used to be a build-time constant. It is now resolved from
 * (in order): runtime setting -> VITE_API_BASE_URL -> localhost in DEV only.
 *
 * Persistence uses the local SQLite `kv_store` table through a tiny Rust
 * command pair; when the Tauri runtime is unavailable (browser/Vitest) it
 * falls back to localStorage. Only the URL is stored — never credentials.
 */

import { invoke } from '@tauri-apps/api/core';

const API_URL_KEY = 'api_base_url';

function _isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}
const RESTORED_KEY = 'restored_not_linked';
const LS_PREFIX = 'inven_tory_setting_';

async function _readSetting(key: string): Promise<string | null> {
  if (_isTauri()) {
    try {
      const value = await invoke<string | null>('get_app_setting', { key });
      if (value !== null && value !== undefined) return value;
    } catch {
      // Fall through to localStorage
    }
  }
  try {
    return localStorage.getItem(`${LS_PREFIX}${key}`);
  } catch {
    return null;
  }
}

async function _writeSetting(key: string, value: string): Promise<void> {
  if (_isTauri()) {
    try {
      await invoke('set_app_setting', { key, value });
    } catch {
      // Fall through to localStorage
    }
  }
  try {
    localStorage.setItem(`${LS_PREFIX}${key}`, value);
  } catch {
    // Storage unavailable — in-memory callers still work for this session
  }
}

function _trimUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** The server URL the user linked at runtime, or null. */
export async function getStoredApiBaseUrl(): Promise<string | null> {
  const value = await _readSetting(API_URL_KEY);
  return value && value.trim() ? _trimUrl(value) : null;
}

/** Persist a linked server URL. Clears the "restored but unlinked" notice. */
export async function setApiBaseUrl(url: string): Promise<void> {
  await _writeSetting(API_URL_KEY, _trimUrl(url));
  await _writeSetting(RESTORED_KEY, 'false');
}

export async function clearApiBaseUrl(): Promise<void> {
  await _writeSetting(API_URL_KEY, '');
}

/** True when a runtime server URL has been linked. */
export async function hasLinkedServer(): Promise<boolean> {
  return (await getStoredApiBaseUrl()) !== null;
}

/**
 * Resolve the API base URL lazily so a runtime change takes effect without a
 * rebuild or restart.
 */
export async function getApiBaseUrl(): Promise<string> {
  const stored = await getStoredApiBaseUrl();
  if (stored) return stored;

  const env = import.meta.env.VITE_API_BASE_URL as string | undefined;
  if (env && env.trim()) return _trimUrl(env);

  if (import.meta.env.DEV) return 'http://localhost:8000/api/v1';

  throw new Error('No server linked. Set the API server in Settings > Sync & server.');
}

/** Set at restore time so Settings can show the "not linked" notice. */
export async function markRestoredNotLinked(): Promise<void> {
  await _writeSetting(RESTORED_KEY, 'true');
}

export async function isRestoredNotLinked(): Promise<boolean> {
  return (await _readSetting(RESTORED_KEY)) === 'true';
}

export async function clearRestoredNotLinked(): Promise<void> {
  await _writeSetting(RESTORED_KEY, 'false');
}

const PRIVATE_HOST =
  /^(localhost|127\.0\.0\.1|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[a-z0-9-]+\.local)$/i;

export interface NormalisedServer {
  /** Full API root, e.g. https://api.example.com/api/v1 */
  url: string;
  /** Origin used for GET <origin>/health */
  origin: string;
  /** Set when http is allowed but not encrypted. */
  warning: string | null;
}

/**
 * Validate/normalise a user-entered server URL.
 * Throws an Error with a user-facing message when the URL is not usable.
 */
export function normaliseServerUrl(input: string): NormalisedServer {
  let raw = input.trim();
  if (!raw) throw new Error('Enter the server address.');

  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('That does not look like a valid URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Do not put credentials in the server URL.');
  }

  const host = parsed.hostname;
  const isPrivate = PRIVATE_HOST.test(host);
  let warning: string | null = null;

  if (parsed.protocol === 'http:') {
    if (!isPrivate) {
      throw new Error(
        'Use https:// for a public server. http:// is only allowed on localhost or a LAN address.',
      );
    }
    warning = 'This server is not using HTTPS. Traffic on this network is unencrypted.';
  } else if (parsed.protocol !== 'https:') {
    throw new Error('The server address must start with https:// (or http:// on a LAN).');
  }

  let path = parsed.pathname.replace(/\/+$/, '');
  if (!path) path = '/api/v1';
  // Accept either an origin or a full API root.
  if (!/\/api\/v1$/i.test(path)) path = `${path}/api/v1`;
  if (/\/api\/v1\/api\/v1$/i.test(path)) path = path.slice(0, -'/api/v1'.length);

  const origin = parsed.origin;
  return { url: `${origin}${path}`, origin, warning };
}
