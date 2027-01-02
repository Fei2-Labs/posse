import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type BrowserHistoryEntry = {
  id: string;
  url: string;
  title: string;
  origin: string;
  /** Visit time in epoch milliseconds. */
  visitedAt: number;
};

export type BrowserHistoryInput = {
  url: string;
  title?: string;
  visitedAt?: number;
  id?: string;
};

export type BrowserHistoryTimeRange = {
  from?: number;
  to?: number;
};

export type BrowserHistoryStoreOptions = {
  profileId: string;
  /** Private/temporary profiles pass false: entries stay in memory only. */
  persist: boolean;
  filePath?: string;
  maxEntries?: number;
  now?: () => number;
  createId?: () => string;
};

type PersistedHistoryFile = {
  version: 1;
  profileId: string;
  entries: BrowserHistoryEntry[];
};

const DEFAULT_MAX_ENTRIES = 2000;
const SECRET_FIELD_PATTERN = /cookie|token|secret|password|credential|authorization|authheader|form|session/i;

/**
 * Keep only the documented, agent-safe history fields. Any legacy/unknown
 * property (cookies, form values, credentials, auth data) is stripped.
 */
export function normalizeHistoryEntry(value: unknown): BrowserHistoryEntry | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.url !== 'string' || typeof record.id !== 'string' || record.id.length === 0) return null;
  const visitedAt = typeof record.visitedAt === 'number' && Number.isFinite(record.visitedAt) ? record.visitedAt : null;
  if (visitedAt === null) return null;
  const sanitized = sanitizeHistoryUrl(record.url);
  if (!sanitized) return null;
  const title = typeof record.title === 'string' && record.title.trim()
    ? record.title.trim().slice(0, 300)
    : sanitized.origin;
  return {
    id: record.id.slice(0, 120),
    url: sanitized.url,
    title,
    origin: sanitized.origin,
    visitedAt,
  };
}

/** Only http/https pages are recorded; embedded credentials are removed. */
export function sanitizeHistoryUrl(raw: string): { url: string; origin: string } | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    parsed.username = '';
    parsed.password = '';
    return { url: parsed.toString(), origin: parsed.origin };
  } catch {
    return null;
  }
}

export function buildHistoryEntry(input: BrowserHistoryInput, fallbackId: string, fallbackVisitedAt: number): BrowserHistoryEntry | null {
  const sanitized = sanitizeHistoryUrl(input.url);
  if (!sanitized) return null;
  const title = typeof input.title === 'string' && input.title.trim()
    ? input.title.trim().slice(0, 300)
    : sanitized.origin;
  const visitedAt = typeof input.visitedAt === 'number' && Number.isFinite(input.visitedAt)
    ? input.visitedAt
    : fallbackVisitedAt;
  return {
    id: input.id && input.id.length > 0 ? input.id.slice(0, 120) : fallbackId,
    url: sanitized.url,
    title,
    origin: sanitized.origin,
    visitedAt,
  };
}

/** Search URL, title, and origin (case-insensitive, all tokens must match). */
export function searchHistory(entries: BrowserHistoryEntry[], query: string): BrowserHistoryEntry[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const sorted = [...entries].sort((a, b) => b.visitedAt - a.visitedAt);
  if (tokens.length === 0) return sorted;
  return sorted.filter((entry) => {
    const haystack = `${entry.title}\n${entry.url}\n${entry.origin}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export function isInHistoryRange(entry: BrowserHistoryEntry, range: BrowserHistoryTimeRange): boolean {
  if (typeof range.from === 'number' && entry.visitedAt < range.from) return false;
  if (typeof range.to === 'number' && entry.visitedAt > range.to) return false;
  return true;
}

/**
 * Chronological browser history store, one per browser profile. Persistent
 * profiles write a small JSON file (mode 0600) with only URL/title/origin/time;
 * private profiles keep entries in memory and never touch disk.
 */
export class BrowserHistoryStore {
  private readonly profileId: string;
  private readonly persist: boolean;
  private readonly filePath?: string;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly createId: () => string;
  private entries: BrowserHistoryEntry[] = [];

  constructor(options: BrowserHistoryStoreOptions) {
    this.profileId = options.profileId;
    this.persist = options.persist && Boolean(options.filePath);
    this.filePath = options.filePath;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? (() => Date.now());
    let seq = 0;
    this.createId = options.createId ?? (() => `visit-${Date.now()}-${++seq}-${Math.random().toString(36).slice(2, 8)}`);
    this.load();
  }

  get id(): string { return this.profileId; }

  record(input: BrowserHistoryInput): BrowserHistoryEntry | null {
    const entry = buildHistoryEntry(input, this.createId(), this.now());
    if (!entry) return null;
    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.sort((a, b) => a.visitedAt - b.visitedAt);
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }
    this.save();
    return { ...entry };
  }

  updateTitle(id: string, title: string): boolean {
    const trimmed = title.trim().slice(0, 300);
    if (!trimmed) return false;
    const entry = this.entries.find((item) => item.id === id);
    if (!entry) return false;
    entry.title = trimmed;
    this.save();
    return true;
  }

  list(): BrowserHistoryEntry[] {
    return [...this.entries]
      .sort((a, b) => b.visitedAt - a.visitedAt)
      .map((entry) => ({ ...entry }));
  }

  search(query: string = '', range: BrowserHistoryTimeRange = {}): BrowserHistoryEntry[] {
    return searchHistory(this.entries, query).filter((entry) => isInHistoryRange(entry, range));
  }

  deleteEntry(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => entry.id !== id);
    if (this.entries.length === before) return false;
    this.save();
    return true;
  }

  clearRange(range: BrowserHistoryTimeRange): number {
    const before = this.entries.length;
    this.entries = this.entries.filter((entry) => !isInHistoryRange(entry, range));
    const removed = before - this.entries.length;
    if (removed > 0) this.save();
    return removed;
  }

  clearAll(): number {
    const removed = this.entries.length;
    this.entries = [];
    if (removed > 0) this.save();
    return removed;
  }

  private load(): void {
    if (!this.persist || !this.filePath) return;
    try {
      const raw = readFileSync(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : (parsed && typeof parsed === 'object' && Array.isArray((parsed as PersistedHistoryFile).entries)
          ? (parsed as PersistedHistoryFile).entries
          : []);
      const seen = new Set<string>();
      this.entries = [];
      for (const item of list) {
        const entry = normalizeHistoryEntry(item);
        if (!entry || seen.has(entry.id)) continue;
        seen.add(entry.id);
        this.entries.push(entry);
      }
    } catch {
      this.entries = [];
    }
  }

  private save(): void {
    if (!this.persist || !this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: PersistedHistoryFile = {
        version: 1,
        profileId: this.profileId,
        entries: this.entries.map((entry) => ({
          id: entry.id,
          url: entry.url,
          title: entry.title,
          origin: entry.origin,
          visitedAt: entry.visitedAt,
        })),
      };
      const tempPath = `${this.filePath}.tmp`;
      writeFileSync(tempPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      renameSync(tempPath, this.filePath);
    } catch {
      // History persistence is best-effort; never break navigation.
    }
  }
}

// Query/fragment parameters that frequently carry OAuth codes, tokens, or session
// identifiers. Stripped only from the agent-facing projection (user history keeps the URL).
const SENSITIVE_URL_PARAM = /^(access_token|refresh_token|id_token|token|code|client_secret|password|passwd|secret|session|sessionid|sid|auth|authorization|signature|sig|state)$/i;

export function sanitizeHistoryUrlForAgent(raw: string): string {
  try {
    const parsed = new URL(raw);
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_URL_PARAM.test(key)) parsed.searchParams.delete(key);
    }
    if (parsed.hash.includes('=')) {
      const params = new URLSearchParams(parsed.hash.slice(1));
      let changed = false;
      for (const key of Array.from(params.keys())) {
        if (SENSITIVE_URL_PARAM.test(key)) { params.delete(key); changed = true; }
      }
      if (changed) {
        const rest = params.toString();
        parsed.hash = rest ? `#${rest}` : '';
      }
    }
    return parsed.toString();
  } catch {
    return raw;
  }
}

/** Agent-facing projection: strictly the five documented fields, URL auth params stripped. */
export function historyForAgent(entries: BrowserHistoryEntry[]): BrowserHistoryEntry[] {
  return entries.map((entry) => ({
    id: entry.id,
    url: sanitizeHistoryUrlForAgent(entry.url),
    title: entry.title,
    origin: entry.origin,
    visitedAt: entry.visitedAt,
  }));
}

/** Defensive strip of any secret-looking field names from an entry object. */
export function stripHistorySecrets<T extends Record<string, unknown>>(entry: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (SECRET_FIELD_PATTERN.test(key)) continue;
    out[key] = value;
  }
  return out;
}
