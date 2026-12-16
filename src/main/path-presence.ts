import { promises as fs } from 'fs';

export type PathPresence = 'present' | 'missing' | 'unknown';

export const PATH_PRESENCE_TIMEOUT_MS = 1500;

/**
 * Existence check that cannot hang the caller. ENOENT/ENOTDIR => 'missing'. A timeout (hung
 * network/external mount) or any other error (EACCES, EIO...) => 'unknown', never 'missing',
 * so an unreachable path is not shown as deleted.
 * shortcut: a hung fs call keeps its libuv thread until the OS gives up; fine for a few paths.
 */
export async function checkPathPresence(
  target: string,
  timeoutMs = PATH_PRESENCE_TIMEOUT_MS,
  access: (p: string) => Promise<unknown> = (p) => fs.access(p),
): Promise<PathPresence> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'unknown'>((resolve) => {
    timer = setTimeout(() => resolve('unknown'), timeoutMs);
  });
  const probe = access(target).then(
    (): PathPresence => 'present',
    (err: NodeJS.ErrnoException): PathPresence => (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : 'unknown'),
  );
  try {
    return await Promise.race([probe, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Presence for each distinct non-empty path, checked in parallel. */
export async function checkPathsPresence(
  paths: string[],
  timeoutMs = PATH_PRESENCE_TIMEOUT_MS,
  access?: (p: string) => Promise<unknown>,
): Promise<Map<string, PathPresence>> {
  const distinct = Array.from(new Set(paths.filter(Boolean)));
  const states = await Promise.all(distinct.map((p) => checkPathPresence(p, timeoutMs, access)));
  return new Map(distinct.map((p, i) => [p, states[i]]));
}
