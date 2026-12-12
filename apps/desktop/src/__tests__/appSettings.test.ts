import { describe, expect, it } from 'vitest';
import { normaliseServerUrl } from '../services/appSettings';
import { latestReleases } from '../utils/changelog';

describe('normaliseServerUrl', () => {
  it('adds https and the API root', () => {
    expect(normaliseServerUrl('api.example.com').url).toBe('https://api.example.com/api/v1');
    expect(normaliseServerUrl('https://api.example.com/api/v1').url).toBe(
      'https://api.example.com/api/v1',
    );
  });

  it('allows http on localhost/LAN with a warning', () => {
    const result = normaliseServerUrl('http://192.168.1.10:8000');
    expect(result.url).toBe('http://192.168.1.10:8000/api/v1');
    expect(result.warning).toBeTruthy();
  });

  it('rejects http on public hosts and embedded credentials', () => {
    expect(() => normaliseServerUrl('http://api.example.com')).toThrow(/https/i);
    expect(() => normaliseServerUrl('https://user:pass@api.example.com')).toThrow(/credentials/i);
  });
});

describe('latestReleases', () => {
  it('reads the newest releases and their groups', () => {
    const md = [
      '# Changelog',
      '## [Unreleased]',
      '## [1.2.0] — 2026-01-02',
      '### Added',
      '- One thing',
      '### Fixed',
      '- Two things',
      '## [1.1.0] — 2026-01-01',
      '### Added',
      '- Older',
    ].join('\n');
    const releases = latestReleases(md, 1);
    expect(releases).toHaveLength(1);
    expect(releases[0].version).toBe('1.2.0');
    expect(releases[0].date).toBe('2026-01-02');
    expect(releases[0].sections.map((s) => s.heading)).toEqual(['Added', 'Fixed']);
  });
});
