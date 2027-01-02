export type BrowserSecurity = 'secure' | 'local' | 'insecure' | 'neutral';

const LOCAL_HOSTNAME_PATTERN = /^(localhost|127(?:\.\d{1,3}){3}|::1|10(?:\.\d{1,3}){3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/i;

function securityForUrl(url: string): BrowserSecurity {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:') return 'secure';
    if (parsed.protocol !== 'http:') return 'neutral';
    return LOCAL_HOSTNAME_PATTERN.test(parsed.hostname.toLowerCase()) ? 'local' : 'insecure';
  } catch {
    return 'neutral';
  }
}

export type BrowserTabState = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  profileId: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: BrowserSecurity;
  error?: string;
  /** Tab that opened this one (for OAuth popups / window.open). */
  openerTabId?: string;
  /** True when this tab was opened by a popup / new-window request. */
  isPopup: boolean;
  /** True after the tab started a download; used for close warnings. */
  hasDownload: boolean;
};

export type BrowserTabSummary = BrowserTabState & {
  agentControlled: boolean;
};

export type BrowserTabsSnapshot = {
  tabs: BrowserTabSummary[];
  activeTabId: string | null;
  agentControlledTabId: string | null;
  closedTabCount: number;
};

export type ClosedTabRecord = {
  url: string;
  title: string;
  faviconUrl?: string;
  profileId: string;
  openerTabId?: string;
  index: number;
  closedAt: number;
};

export type OpenTabInput = {
  url?: string;
  title?: string;
  faviconUrl?: string;
  profileId: string;
  openerTabId?: string;
  isPopup?: boolean;
  activate?: boolean;
  index?: number;
};

export type TabPatch = Partial<Pick<
  BrowserTabState,
  | 'url'
  | 'title'
  | 'faviconUrl'
  | 'profileId'
  | 'isLoading'
  | 'canGoBack'
  | 'canGoForward'
  | 'security'
  | 'error'
  | 'openerTabId'
  | 'isPopup'
  | 'hasDownload'
>>;

export type CloseTabWarning = 'download' | 'form';

const DEFAULT_TITLE = 'New Tab';
const MAX_CLOSED_TABS = 20;

function normalizeTabUrl(url: string): string {
  if (!url || url === 'about:blank') return '';
  return url;
}

/** Decide whether closing a tab should ask for confirmation first. */
export function closeTabWarning(options: { hasDownload: boolean; hasActiveForm: boolean }): CloseTabWarning | null {
  if (options.hasDownload) return 'download';
  if (options.hasActiveForm) return 'form';
  return null;
}

/**
 * Pure multi-tab state model. The Electron controller owns one WebContentsView
 * per tab; this store owns ordering, stable IDs, active selection, the closed-tab
 * stack, opener links, and which tab an agent currently controls.
 */
export class BrowserTabStore {
  private tabs: BrowserTabState[] = [];
  private activeId: string | null = null;
  private agentTabId: string | null = null;
  private closed: ClosedTabRecord[] = [];
  private nextSeq = 1;
  private readonly forceActive: boolean;

  constructor(options: { forceActive?: boolean } = {}) {
    // The controller always needs one live tab; pure tests can opt out.
    this.forceActive = options.forceActive !== false;
  }

  get size(): number { return this.tabs.length; }
  get closedCount(): number { return this.closed.length; }

  list(): BrowserTabState[] { return this.tabs.map((tab) => ({ ...tab })); }

  get(id: string): BrowserTabState | null {
    const found = this.tabs.find((tab) => tab.id === id);
    return found ? { ...found } : null;
  }

  active(): BrowserTabState | null {
    if (!this.activeId) return null;
    return this.get(this.activeId);
  }

  activeTabId(): string | null { return this.activeId; }
  agentControlledTabId(): string | null { return this.agentTabId; }

  open(input: OpenTabInput): BrowserTabState {
    const url = normalizeTabUrl(input.url ?? '');
    const id = `tab-${this.nextSeq++}`;
    const openerTabId = input.openerTabId && this.tabs.some((tab) => tab.id === input.openerTabId)
      ? input.openerTabId
      : undefined;
    const tab: BrowserTabState = {
      id,
      url,
      title: input.title || DEFAULT_TITLE,
      faviconUrl: input.faviconUrl,
      profileId: input.profileId,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      security: securityForUrl(url),
      openerTabId,
      isPopup: input.isPopup === true,
      hasDownload: false,
    };
    const insertAt = typeof input.index === 'number'
      ? Math.max(0, Math.min(input.index, this.tabs.length))
      : this.tabs.length;
    this.tabs.splice(insertAt, 0, tab);
    if (input.activate !== false || this.activeId === null) this.activeId = id;
    return { ...tab };
  }

  activate(id: string): boolean {
    if (!this.tabs.some((tab) => tab.id === id)) return false;
    this.activeId = id;
    return true;
  }

  update(id: string, patch: TabPatch): BrowserTabState | null {
    const tab = this.tabs.find((item) => item.id === id);
    if (!tab) return null;
    for (const key of Object.keys(patch) as Array<keyof TabPatch>) {
      const value = patch[key];
      if (value === undefined && key !== 'error' && key !== 'faviconUrl') continue;
      (tab as Record<string, unknown>)[key] = value;
    }
    if ('url' in patch && typeof patch.url === 'string') {
      const normalized = normalizeTabUrl(patch.url);
      tab.url = normalized;
      if ('security' in patch && patch.security) tab.security = patch.security;
      else tab.security = securityForUrl(normalized);
    }
    return { ...tab };
  }

  /**
   * Close a tab and remember it for reopen. Returns the closed record, or null
   * when the id is unknown. The store never auto-creates a replacement tab.
   */
  close(id: string, now: number = Date.now()): ClosedTabRecord | null {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return null;
    const [tab] = this.tabs.splice(index, 1);
    const record: ClosedTabRecord = {
      url: tab.url,
      title: tab.title,
      faviconUrl: tab.faviconUrl,
      profileId: tab.profileId,
      openerTabId: tab.openerTabId,
      index,
      closedAt: now,
    };
    this.closed.push(record);
    if (this.closed.length > MAX_CLOSED_TABS) this.closed.splice(0, this.closed.length - MAX_CLOSED_TABS);
    // A closed tab can no longer be an opener.
    for (const other of this.tabs) {
      if (other.openerTabId === id) delete other.openerTabId;
    }
    if (this.activeId === id) {
      const next = this.tabs[index] || this.tabs[index - 1] || null;
      this.activeId = next ? next.id : null;
    }
    if (this.agentTabId === id) this.agentTabId = null;
    return record;
  }

  /** Remove a tab without adding it to the reopen stack (e.g. a popup closing itself). */
  discard(id: string): BrowserTabState | null {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return null;
    const [tab] = this.tabs.splice(index, 1);
    if (this.activeId === id) {
      const next = this.tabs[index] || this.tabs[index - 1] || null;
      this.activeId = next ? next.id : null;
    }
    if (this.agentTabId === id) this.agentTabId = null;
    for (const other of this.tabs) {
      if (other.openerTabId === id) delete other.openerTabId;
    }
    return tab;
  }

  /** Restore the most recently closed tab in a fresh tab with a new stable ID. */
  reopenClosed(): BrowserTabState | null {
    const record = this.closed.pop();
    if (!record) return null;
    const openerAlive = record.openerTabId && this.tabs.some((tab) => tab.id === record.openerTabId)
      ? record.openerTabId
      : undefined;
    return this.open({
      url: record.url,
      title: record.title,
      faviconUrl: record.faviconUrl,
      profileId: record.profileId,
      openerTabId: openerAlive,
      isPopup: false,
      activate: true,
      index: Math.min(record.index, this.tabs.length),
    });
  }

  /** Duplicate a tab next to its source and activate the copy. */
  duplicate(id: string): BrowserTabState | null {
    const index = this.tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return null;
    const source = this.tabs[index];
    return this.open({
      url: source.url,
      title: source.title,
      faviconUrl: source.faviconUrl,
      profileId: source.profileId,
      openerTabId: source.openerTabId,
      isPopup: source.isPopup,
      activate: true,
      index: index + 1,
    });
  }

  /** Move a tab to a new zero-based index. */
  move(id: string, toIndex: number): boolean {
    const from = this.tabs.findIndex((tab) => tab.id === id);
    if (from < 0 || !Number.isFinite(toIndex)) return false;
    const [tab] = this.tabs.splice(from, 1);
    const target = Math.max(0, Math.min(Math.trunc(toIndex), this.tabs.length));
    this.tabs.splice(target, 0, tab);
    return true;
  }

  /** Mark the tab an agent controls. Unknown ids clear the marker. */
  setAgentControlled(id: string | null): string | null {
    if (!id || !this.tabs.some((tab) => tab.id === id)) {
      this.agentTabId = null;
      return null;
    }
    this.agentTabId = id;
    return id;
  }

  snapshot(): BrowserTabsSnapshot {
    if (this.forceActive && this.tabs.length > 0 && !this.tabs.some((tab) => tab.id === this.activeId)) {
      this.activeId = this.tabs[0].id;
    }
    return {
      tabs: this.tabs.map((tab) => ({ ...tab, agentControlled: tab.id === this.agentTabId })),
      activeTabId: this.activeId,
      agentControlledTabId: this.agentTabId,
      closedTabCount: this.closed.length,
    };
  }
}
