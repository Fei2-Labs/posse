/**
 * Sidebar label disambiguation: when several projects share a basename, return the
 * shortest trailing run of parent segments that tells them apart. Unique basenames get
 * no entry. Display-only: persisted keys stay path-based.
 */
export function projectLabelSuffixes(paths: string[]): Map<string, string> {
  const split = (p: string): string[] => p.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
  const unique = Array.from(new Set(paths.filter(Boolean)));
  const byBase = new Map<string, string[]>();
  for (const p of unique) {
    const base = (split(p).pop() || p).toLowerCase();
    byBase.set(base, [...(byBase.get(base) || []), p]);
  }
  const out = new Map<string, string>();
  for (const group of byBase.values()) {
    if (group.length < 2) continue;
    const parents = group.map((p) => split(p).slice(0, -1));
    const maxDepth = Math.max(...parents.map((s) => s.length));
    let depth = 1;
    const tail = (s: string[], d: number) => s.slice(-d).join('/');
    while (depth < maxDepth && new Set(parents.map((s) => tail(s, depth))).size < group.length) depth++;
    group.forEach((p, i) => out.set(p, tail(parents[i], depth) || '/'));
  }
  return out;
}
