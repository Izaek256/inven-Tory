/**
 * Persistent search history helpers — shared between the desktop and web
 * GlobalSearchModal components so history chips look and behave identically.
 *
 * Uses localStorage with a namespaced key so it survives page reloads.
 */

const STORAGE_KEY = 'invenTory:globalSearchHistory';
const MAX_HISTORY = 10;

/** Load the saved search history (most recent first). */
export function loadSearchHistory(): string[] {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x) => typeof x === 'string');
    return [];
  } catch {
    return [];
  }
}

/**
 * Prepend a new search term to the history (deduplicates, trims to MAX_HISTORY).
 * Returns the updated history array.
 */
export function pushSearchHistory(term: string): string[] {
  const trimmed = term.trim();
  if (!trimmed) return loadSearchHistory();
  const existing = loadSearchHistory().filter((t) => t !== trimmed);
  const updated = [trimmed, ...existing].slice(0, MAX_HISTORY);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
    }
  } catch {
    // ignore storage errors
  }
  return updated;
}

/** Clear all saved search history. */
export function clearSearchHistory(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}
