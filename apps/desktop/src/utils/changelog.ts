/** Minimal reader for the shipped CHANGELOG.md (imported with Vite ?raw). */

export interface ReleaseNotes {
  version: string;
  date: string;
  sections: Array<{ heading: string; items: string[] }>;
}

export function latestReleases(markdown: string, count = 3): ReleaseNotes[] {
  const releases: ReleaseNotes[] = [];
  const chunks = markdown.split(/^## \[/m).slice(1);
  for (const chunk of chunks) {
    const headerEnd = chunk.indexOf(']');
    if (headerEnd < 0) continue;
    const version = chunk.slice(0, headerEnd).trim();
    if (!version || /unreleased/i.test(version)) continue;

    const rest = chunk.slice(headerEnd + 1);
    const firstLineEnd = rest.indexOf('\n');
    const firstLine = rest.slice(0, firstLineEnd < 0 ? rest.length : firstLineEnd);
    const body = firstLineEnd < 0 ? '' : rest.slice(firstLineEnd + 1);

    const sections: ReleaseNotes['sections'] = [];
    let current: { heading: string; items: string[] } | null = null;
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      const heading = /^###\s+(.+)$/.exec(line);
      if (heading) {
        current = { heading: heading[1].trim(), items: [] };
        sections.push(current);
      } else if (current && /^[-*]\s+/.test(line)) {
        current.items.push(line.replace(/^[-*]\s+/, ''));
      }
    }
    if (sections.length > 0) {
      releases.push({ version, date: firstLine.replace(/^[\s—–-]+/, '').trim(), sections });
    }
    if (releases.length >= count) break;
  }
  return releases;
}
