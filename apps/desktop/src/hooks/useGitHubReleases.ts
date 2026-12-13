/**
 * useGitHubReleases — fetches release notes from GitHub and merges them with
 * the locally-bundled CHANGELOG.md so the About section always has content.
 *
 * Strategy:
 *  1. Try GitHub API (unauthenticated, public endpoint, no credentials needed).
 *  2. Cache successful responses in sessionStorage to avoid repeated requests
 *     on the same session and to stay within the 60 req/hr unauthenticated
 *     rate limit.
 *  3. Fall back to local CHANGELOG.md when offline or when the API fails.
 *  4. Never throw — the About section must remain usable when GitHub is
 *     unavailable.
 */

import { useEffect, useState } from 'react';
import { latestReleases, type ReleaseNotes } from '../utils/changelog';
import changelogRaw from '../../../../CHANGELOG.md?raw';

const GITHUB_API = 'https://api.github.com/repos/Izaek256/inven-Tory/releases?per_page=10';
const CACHE_KEY = 'inven_tory_gh_releases_cache';
const CACHE_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes

interface CacheEntry {
  fetched: number;
  releases: GitHubRelease[];
}

export interface GitHubRelease {
  tag_name: string;
  name: string;
  published_at: string;
  html_url: string;
  body: string;
  prerelease: boolean;
  draft: boolean;
}

export interface DisplayRelease extends ReleaseNotes {
  /** True when this release is the currently installed version. */
  isCurrent: boolean;
  /** True when release data came from GitHub (vs local CHANGELOG fallback). */
  fromGitHub: boolean;
  /** GitHub release URL for the "View on GitHub" link. */
  githubUrl?: string;
  /** True when there is a newer release on GitHub than the installed version. */
  hasNewerVersion?: boolean;
}

export type FetchState = 'idle' | 'loading' | 'done' | 'offline' | 'rate-limited' | 'error';

export interface UseGitHubReleasesResult {
  releases: DisplayRelease[];
  fetchState: FetchState;
  latestVersion: string | null;
  /** True when GitHub has a newer version than the installed app. */
  updateAvailable: boolean;
}

/** Parse a GitHub release body (Markdown) into the same ReleaseNotes shape. */
function parseGitHubBody(tagName: string, publishedAt: string, body: string): ReleaseNotes {
  // Strip the leading `v` from the tag so it matches the CHANGELOG format.
  const version = tagName.replace(/^v/i, '');
  const date = publishedAt ? new Date(publishedAt).toISOString().slice(0, 10) : '';

  // Parse the markdown body for `### Heading` / `- item` groups.
  const sections: ReleaseNotes['sections'] = [];
  let current: { heading: string; items: string[] } | null = null;
  for (const rawLine of (body ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading) {
      current = { heading: heading[1].trim(), items: [] };
      sections.push(current);
    } else if (current && /^[-*]\s+/.test(line)) {
      current.items.push(line.replace(/^[-*]\s+/, ''));
    }
  }
  return { version, date, sections };
}

/** Normalise a version string for comparison (strips leading `v`). */
function normVer(v: string): string {
  return v.replace(/^v/i, '').trim();
}

/** Compare two semver strings. Returns positive if a > b. */
function compareVer(a: string, b: string): number {
  const pa = normVer(a).split('.').map(Number);
  const pb = normVer(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function readCache(): GitHubRelease[] | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const entry: CacheEntry = JSON.parse(raw) as CacheEntry;
    if (Date.now() - entry.fetched > CACHE_MAX_AGE_MS) return null;
    return entry.releases;
  } catch {
    return null;
  }
}

function writeCache(releases: GitHubRelease[]): void {
  try {
    const entry: CacheEntry = { fetched: Date.now(), releases };
    sessionStorage.setItem(CACHE_KEY, JSON.stringify(entry));
  } catch {
    // sessionStorage unavailable — ignore
  }
}

export function useGitHubReleases(installedVersion: string): UseGitHubReleasesResult {
  const [releases, setReleases] = useState<DisplayRelease[]>([]);
  const [fetchState, setFetchState] = useState<FetchState>('idle');
  const [latestVersion, setLatestVersion] = useState<string | null>(null);

  useEffect(() => {
    setFetchState('loading');

    const localFallback = latestReleases(changelogRaw, 10);

    // Helper: build DisplayRelease list from local CHANGELOG data.
    function buildFromLocal(): DisplayRelease[] {
      return localFallback.map((r) => ({
        ...r,
        isCurrent: normVer(r.version) === normVer(installedVersion),
        fromGitHub: false,
      }));
    }

    async function fetch_releases(): Promise<void> {
      // Check session cache first.
      const cached = readCache();
      if (cached) {
        applyGitHubData(cached);
        setFetchState('done');
        return;
      }

      try {
        const res = await fetch(GITHUB_API, {
          headers: { Accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(8000),
        });

        if (res.status === 403 || res.status === 429) {
          setFetchState('rate-limited');
          setReleases(buildFromLocal());
          return;
        }

        if (!res.ok) {
          setFetchState('error');
          setReleases(buildFromLocal());
          return;
        }

        const data = (await res.json()) as GitHubRelease[];
        writeCache(data);
        applyGitHubData(data);
        setFetchState('done');
      } catch (err) {
        // Network failure (offline, DNS, timeout, CORS in browser).
        const isOffline =
          !navigator.onLine ||
          (err instanceof TypeError && err.message.includes('network')) ||
          (err instanceof DOMException && err.name === 'TimeoutError');
        setFetchState(isOffline ? 'offline' : 'error');
        setReleases(buildFromLocal());
      }
    }

    function applyGitHubData(ghReleases: GitHubRelease[]): void {
      const published = ghReleases.filter((r) => !r.draft && !r.prerelease);

      // Identify the latest stable version on GitHub.
      const latest =
        published.length > 0
          ? published.reduce((best, r) => (compareVer(r.tag_name, best.tag_name) > 0 ? r : best))
          : null;
      const latestVer = latest ? normVer(latest.tag_name) : null;
      setLatestVersion(latestVer);

      // Build the display list from GitHub data, merging local CHANGELOG for
      // any versions GitHub doesn't have a release for.
      const ghVersions = new Set(published.map((r) => normVer(r.tag_name)));

      // Start with GitHub releases.
      const fromGH: DisplayRelease[] = published
        .sort((a, b) => compareVer(b.tag_name, a.tag_name)) // newest first
        .slice(0, 5)
        .map((r) => {
          const parsed = parseGitHubBody(r.tag_name, r.published_at, r.body);
          return {
            ...parsed,
            isCurrent: normVer(r.tag_name) === normVer(installedVersion),
            fromGitHub: true,
            githubUrl: r.html_url,
          };
        });

      // For the installed version, if GitHub has no release yet, fall back to
      // the local CHANGELOG entry so we always show something for the current build.
      const currentNormalized = normVer(installedVersion);
      const currentInGH = ghVersions.has(currentNormalized);
      if (!currentInGH) {
        const localCurrent = localFallback.find((r) => normVer(r.version) === currentNormalized);
        if (localCurrent) {
          fromGH.unshift({
            ...localCurrent,
            isCurrent: true,
            fromGitHub: false,
          });
        }
      }

      // If nothing at all, fall back entirely to local CHANGELOG.
      if (fromGH.length === 0) {
        setReleases(buildFromLocal());
      } else {
        setReleases(fromGH);
      }
    }

    void fetch_releases();
  }, [installedVersion]);

  const currentNormalized = normVer(installedVersion);
  const updateAvailable =
    latestVersion !== null && compareVer(latestVersion, currentNormalized) > 0;

  return { releases, fetchState, latestVersion, updateAvailable };
}
