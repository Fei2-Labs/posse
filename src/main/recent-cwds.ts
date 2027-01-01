// Pure helpers for the mobile new-session project picker (GET /api/recent-cwds).
// Kept free of Electron/fs imports so they can be unit-tested directly.

/** Cap for the "recent" portion (live session cwds + desktop-synced recent cwds). */
export const MAX_RECENT_CWDS = 20;
/** Upper bound on tracked project folders synced from the desktop sidebar. */
export const MAX_TRACKED_PROJECTS = 500;

export function normalizeCwd(cwd: string): string {
  let p = (typeof cwd === 'string' ? cwd : '').trim().replace(/\\/g, '/');
  if (/^[A-Z]:/.test(p)) p = p[0].toLowerCase() + p.slice(1);
  return p.replace(/\/+$/, '');
}

/** Normalize + dedupe a tracked-project path list, preserving order. */
export function normalizeTrackedProjects(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== 'string') continue;
    const p = normalizeCwd(raw);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    if (out.length >= MAX_TRACKED_PROJECTS) break;
  }
  return out;
}

/**
 * Build the mobile picker list: live session cwds and synced recent cwds first
 * (capped at MAX_RECENT_CWDS), followed by every tracked desktop project folder
 * not already listed. Tracked folders are never dropped by the recent cap.
 */
export function mergeProjectPickerCwds(input: {
  sessionCwds: string[];
  recentCwds: string[];
  trackedProjects: string[];
}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const p = normalizeCwd(raw);
    if (!p || seen.has(p)) return;
    seen.add(p);
    out.push(p);
  };
  for (const p of [...input.sessionCwds, ...input.recentCwds]) {
    if (out.length >= MAX_RECENT_CWDS) break;
    push(p);
  }
  for (const p of normalizeTrackedProjects(input.trackedProjects)) push(p);
  return out;
}
