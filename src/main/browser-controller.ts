import {
  BrowserWindow,
  WebContentsView,
  session,
  shell,
  type Rectangle,
  type Session,
  type WebContents,
  app,
} from 'electron';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserSecurityState, normalizeBrowserUrl } from './browser-url';
import { scaleAndClampBrowserBounds, type BrowserRawBounds } from './browser-geometry';
import {
  BrowserTabStore,
  closeTabWarning,
  type BrowserTabState,
  type BrowserTabsSnapshot,
  type CloseTabWarning,
  type TabPatch,
} from './browser-tab-model';
import {
  BrowserHistoryStore,
  historyForAgent,
  type BrowserHistoryEntry,
  type BrowserHistoryInput,
  type BrowserHistoryTimeRange,
} from './browser-history';
import {
  BROWSER_PROFILES,
  historyFilePath,
  resolveBrowserProfile,
  type BrowserProfile,
} from './browser-profiles';
import {
  getRbwLogin,
  getRbwTotp,
  listRbwCredentials,
  matchRbwEntries,
  searchRbwEntries,
  type CredentialCandidate,
} from './browser-credentials';

// Default persistent profile partition: persist:posse-browser-default
const BROWSER_PARTITION = BROWSER_PROFILES[0].partition;
const EMPTY_URL = 'about:blank';
const ALLOWED_PERMISSIONS = new Set(['media', 'geolocation', 'notifications']);

export type EmbeddedBrowserBounds = BrowserRawBounds;

export type EmbeddedBrowserState = {
  tabId?: string;
  url: string;
  title: string;
  faviconUrl?: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: 'secure' | 'local' | 'insecure' | 'neutral';
  error?: string;
};

export type EmbeddedBrowserPermission = {
  id: string;
  permission: string;
  origin: string;
};

export type EmbeddedBrowserCredentialCandidate = CredentialCandidate & { token: string };
export type EmbeddedBrowserCredentialList =
  | { ok: true; candidates: EmbeddedBrowserCredentialCandidate[] }
  | { ok: false; code: string };
export type EmbeddedBrowserCredentialAction =
  | { ok: true; status: 'filled' | 'submitted' | 'site-submitted' }
  | { ok: false; code: string };
// Remembered origin→item mapping. Stores only itemId/name/username — never a secret or
// token. The token is transient (random UUID bound to the current origin); a mapping is
// the durable link so the user can re-select a previously chosen credential for an origin.
export type CredentialOriginMapping = {
  origin: string;
  itemId: string;
  name: string;
  username?: string;
};
export type EmbeddedBrowserCredentialMappings =
  | { ok: true; mappings: CredentialOriginMapping[] }
  | { ok: false; code: string };

// Agent-facing browser operations. The agent drives the user's visible embedded
// browser through a local MCP bridge (see browser-mcp.ts + browser-ops-server.ts).
// Tools are scoped: navigation/scroll/DOM snapshot are read-only; click/type/keypress
// synthesize input. Screenshots come from the WebContents backing store via capturePage()
// and do NOT require macOS Screen Recording permission. Secrets (cookies, passwords,
// auth headers, storage) are never surfaced to the agent — only sanitized DOM + pixels.
export type BrowserAgentState = {
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: 'secure' | 'local' | 'insecure' | 'neutral';
};

export type BrowserAgentTabSummary = {
  id: string;
  url: string;
  title: string;
  profileId: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: 'secure' | 'local' | 'insecure' | 'neutral';
  isPopup: boolean;
  openerTabId?: string;
  agentControlled: boolean;
};

export type BrowserAgentTargetState = BrowserAgentState & {
  tabId: string;
  activeTabId: string | null;
  agentControlledTabId: string | null;
  tabs: BrowserAgentTabSummary[];
};

export type BrowserCloseTabResult = {
  ok: boolean;
  /** Present when the tab needs user confirmation before closing. */
  confirm?: CloseTabWarning;
  error?: string;
};

export type BrowserTabsState = BrowserTabsSnapshot;
export type { BrowserTabState, BrowserHistoryEntry };

export type BrowserAgentClick = {
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle';
};

export type BrowserAgentTypeOptions = {
  text: string;
  element?: BrowserAgentElementSelector;
  submit?: boolean;
};

// Stable DOM selector passed by the agent. Resolved in an isolated world; if it
// matches multiple elements the first visible one wins. {css,role,xpath} mirrors
// common accessibility-tree selector idioms.
export type BrowserAgentElementSelector =
  | { css: string }
  | { role: string; name?: string }
  | { xpath: string }
  | { text: string };

export type BrowserAgentDomSnapshotOptions = {
  selector?: BrowserAgentElementSelector;
  // Max serialized node depth / attribute allowlist keep payloads bounded.
  maxDepth?: number;
};

// Result of the ChatGPT completion probe (#121). All fields are booleans/numbers/hashes —
// no page text leaves the browser. The bridge uses these signals to detect streaming-done.
export type ChatGptProbeResult = {
  stopVisible: boolean;
  composerEnabled: boolean;
  sendEnabled: boolean;
  lastTextLen: number;
  lastTextHash: string;
  lastMsgPresent: boolean;
  assistantCount: number;
  copyVisible: boolean;
  loginPresent: boolean;
};

type PendingPermission = {
  ownerId: number;
  contentId: number;
  permission: string;
  origin: string;
  callback: (allowed: boolean) => void;
};

type CredentialToken = {
  id: string;
  origin: string;
  // True when the item's URIs do not list the current origin. Off-origin fills (login
  // and TOTP) require explicit renderer confirmation + main revalidation via
  // acknowledgeOffOrigin, which flips this to false for the same token/origin session.
  offItemOrigin: boolean;
  acknowledged: boolean;
  // Display metadata needed for the renderer to render a remembered candidate without
  // holding secrets or URIs. Resolved in main from the live token; never sent back.
  name: string;
  username?: string;
  folder?: string;
  match: CredentialCandidate['match'];
};

const CREDENTIAL_WORLD_ID = 42;
const CREDENTIAL_MAPPINGS_FILE = join(app.getPath('userData'), 'credential-origin-mappings.json');

function loadCredentialMappings(): CredentialOriginMapping[] {
  try {
    const raw = readFileSync(CREDENTIAL_MAPPINGS_FILE, 'utf-8');
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const out: CredentialOriginMapping[] = [];
    for (const entry of value) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (typeof record.origin !== 'string' || typeof record.itemId !== 'string' ||
          typeof record.name !== 'string') continue;
      out.push({
        origin: record.origin,
        itemId: record.itemId,
        name: record.name,
        username: typeof record.username === 'string' ? record.username : undefined,
      });
    }
    return out;
  } catch { /* missing / corrupt -> empty */ }
  return [];
}

function saveCredentialMappings(mappings: CredentialOriginMapping[]): void {
  try {
    // Persist only origin/itemId/name/username — no secret, no token.
    writeFileSync(CREDENTIAL_MAPPINGS_FILE, JSON.stringify(mappings, null, 2));
  } catch { /* ignore — best-effort persistence */ }
}

function credentialOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : null;
  } catch { return null; }
}

function buildCredentialFillScript(username: string | undefined, password: string | undefined, totp: string | undefined, submit: boolean): string {
  const payload = JSON.stringify({ username, password, totp, submit });
  return `(async () => {
    const payload = ${payload};
    const visible = (node) => {
      if (!(node instanceof HTMLElement) || node.disabled || node.readOnly || (node instanceof HTMLInputElement && node.type === 'hidden')) return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const inputs = Array.from(document.querySelectorAll('input')).filter(visible);
    const byAutocomplete = (value) => inputs.filter((node) => node.autocomplete === value);
    const usernameFields = byAutocomplete('username').concat(inputs.filter((node) => /user|email|login/i.test(node.name + ' ' + node.id + ' ' + node.type)));
    const passwordFields = byAutocomplete('current-password').concat(inputs.filter((node) => node.type === 'password'));
    const otpFields = byAutocomplete('one-time-code').concat(inputs.filter((node) => /otp|one.time|verification|auth/i.test(node.name + ' ' + node.id + ' ' + node.inputMode)));
    const otpField = otpFields.length === 1 ? otpFields[0] : null;
    const otpForm = otpField ? otpField.form : null;
    let siteSubmitted = false;
    const onSubmit = () => { siteSubmitted = true; };
    if (payload.totp !== undefined && otpField && otpForm) otpForm.addEventListener('submit', onSubmit, { capture: true, once: true });
    const setValue = (node, value) => {
      if (!node || value === undefined) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(node, value); else node.value = value;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    };
    let filled = 0;
    if (payload.username !== undefined && usernameFields[0]) filled += Number(setValue(usernameFields[0], payload.username));
    if (payload.password !== undefined && passwordFields[0]) filled += Number(setValue(passwordFields[0], payload.password));
    if (payload.totp !== undefined && otpFields.length === 1) filled += Number(setValue(otpFields[0], payload.totp));
    if (payload.totp === undefined || otpFields.length !== 1 || !payload.submit) return { status: 'filled', filled };
    await Promise.resolve();
    if (siteSubmitted) return { status: 'site-submitted', filled };
    const form = otpForm;
    const submitButtons = (form ? Array.from(form.querySelectorAll('button,input')) : []).filter((node) => {
      if (!visible(node)) return false;
      const type = node instanceof HTMLButtonElement ? node.type : node.type;
      return type === 'submit' || /verify|continue|sign.?in|log.?in/i.test(node.textContent || node.value || '');
    });
    if (submitButtons.length !== 1) return { status: 'filled', filled };
    if (form && typeof form.requestSubmit === 'function') form.requestSubmit(submitButtons[0]);
    else submitButtons[0].click();
    return { status: siteSubmitted ? 'site-submitted' : 'submitted', filled };
  })()`;
}

// Resolve a BrowserAgentElementSelector to a live DOM node in an isolated world.
// First visible match wins. Returns the node or null. Run inside executeJavaScriptInIsolatedWorld.
function resolveSelectorScript(): string {
  return `
    const visible = (node) => {
      if (!node || !(node instanceof Element)) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return rect.width > 0 && rect.height > 0;
    };
    const resolve = (sel) => {
      if (!sel) return null;
      let nodes = [];
      if (sel.css) {
        try { nodes = Array.from(document.querySelectorAll(sel.css)); } catch { return null; }
      } else if (sel.xpath) {
        try {
          const r = document.evaluate(sel.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < r.snapshotLength; i++) nodes.push(r.snapshotItem(i));
        } catch { return null; }
      } else if (sel.role) {
        nodes = Array.from(document.querySelectorAll('[role="' + CSS.escape(sel.role) + '"]'));
      } else if (sel.text) {
        const lower = sel.text.toLowerCase();
        nodes = Array.from(document.querySelectorAll('button,a,input,select,textarea,[onclick],div,span'))
          .filter((n) => (n.textContent || '').trim().toLowerCase().includes(lower));
      }
      return nodes.find(visible) || nodes[0] || null;
    };
  `;
}

// DOM snapshot: sanitized. Tag + role + name + bounding rect + text (truncated).
// Never includes value of password/hidden inputs, innerHTML of <script>/<style>, or attrs
// containing secrets (autocomplete=off fields, data-* secrets). maxDepth bounds payload.
function buildDomSnapshotScript(options: BrowserAgentDomSnapshotOptions): string {
  const maxDepth = Math.min(Math.max(options.maxDepth ?? 4, 1), 8);
  return `(async () => {
    ${resolveSelectorScript()}
    const SENSITIVE = /^(password|hidden)$/i;
    const SECRET_ATTR = /secret|token|csrf|nonce/i;
    const TRUNCATE = 200;
    const serialize = (node, depth) => {
      if (depth > ${maxDepth}) return null;
      if (!node || node.nodeType !== 1) return null;
      const tag = node.tagName.toLowerCase();
      if (tag === 'script' || tag === 'style' || tag === 'link') return null;
      const rect = node.getBoundingClientRect();
      const attrs = {};
      for (const attr of Array.from(node.attributes || [])) {
        if (SECRET_ATTR.test(attr.name)) continue;
        if (SENSITIVE.test(node.type || '') && (attr.name === 'value' || attr.name === 'placeholder')) continue;
        attrs[attr.name] = attr.value;
      }
      const role = node.getAttribute('role') || undefined;
      const ariaLabel = node.getAttribute('aria-label') || undefined;
      const type = node.getAttribute('type') || undefined;
      let text = '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
        text = (node.textContent || '').trim().slice(0, TRUNCATE);
      }
      const children = [];
      if (depth < ${maxDepth}) {
        for (const child of Array.from(node.children || [])) {
          const serialized = serialize(child, depth + 1);
          if (serialized) children.push(serialized);
        }
      }
      const result = { tag, role, name: ariaLabel, type, text: text || undefined, attrs: Object.keys(attrs).length ? attrs : undefined, rect: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) }, children: children.length ? children : undefined };
      return result;
    };
    const root = resolve(${JSON.stringify(options.selector ?? null)}) || document.body;
    const snapshot = serialize(root, 0);
    return { snapshot };
  })()`;
}

function buildFocusScript(selector: BrowserAgentElementSelector): string {
  return `(async () => {
    ${resolveSelectorScript()}
    const node = resolve(${JSON.stringify(selector)});
    if (!node) return { ok: false, error: 'Element not found for selector.' };
    if (node.focus) {
      node.focus();
      node.scrollIntoView({ block: 'center' });
    }
    return { ok: true };
  })()`;
}

function buildScrollScript(options: { selector?: BrowserAgentElementSelector; x?: number; y?: number }): string {
  const dx = Number.isFinite(options.x) ? options.x : 0;
  const dy = Number.isFinite(options.y) ? options.y : 0;
  return `(async () => {
    ${resolveSelectorScript()}
    const target = resolve(${JSON.stringify(options.selector ?? null)}) || document.scrollingElement || document.body;
    if (!target) return { ok: false, error: 'No scroll target.' };
    if (target.scrollBy) target.scrollBy(${dx}, ${dy});
    else { target.scrollLeft += ${dx}; target.scrollTop += ${dy}; }
    return { ok: true };
  })()`;
}

// ---- ChatGPT bridge probe + reply scripts (#121) ----
// These are FIXED scripts: the caller passes selector DATA (CSS strings from the
// registry) via JSON.stringify, never code. The CLI cannot inject arbitrary JS because
// it only controls the selector *values*, not the script structure. Both run in the
// isolated world alongside the credential/DOM scripts.
type ChatGptSelectorEntry = { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };

function buildChatgptProbeScript(selectors: {
  composer?: ChatGptSelectorEntry;
  send_button?: ChatGptSelectorEntry;
  stop_button?: ChatGptSelectorEntry;
  assistant_message_last?: ChatGptSelectorEntry;
  login_indicator?: ChatGptSelectorEntry;
}): string {
  const payload = JSON.stringify(selectors);
  return `(async () => {
    const spec = ${payload};
    const visible = (node) => {
      if (!node || !(node instanceof Element)) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      return rect.width > 0 && rect.height > 0;
    };
    const resolve = (entry, preferLast = false) => {
      if (!entry || !entry.css) return null;
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(entry.css)); } catch { nodes = []; }
      const visibleNodes = nodes.filter(visible);
      let match = preferLast ? (visibleNodes[visibleNodes.length - 1] || null) : (visibleNodes[0] || null);
      if (!match && entry.role) {
        try {
          const byRole = Array.from(document.querySelectorAll('[role="' + CSS.escape(entry.role) + '"]'));
          match = byRole.find((n) => !entry.role_name || ((n.getAttribute('aria-label') || n.textContent || '').toLowerCase().includes(entry.role_name.toLowerCase()))) || null;
        } catch { /* fall through */ }
      }
      if (!match && entry.text) {
        const lower = entry.text.toLowerCase();
        try {
          match = Array.from(document.querySelectorAll('button,a,div,span')).find((n) => (n.textContent || '').trim().toLowerCase().includes(lower) && visible(n)) || null;
        } catch { /* fall through */ }
      }
      if (!match && entry.xpath) {
        try {
          const r = document.evaluate(entry.xpath, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          for (let i = 0; i < r.snapshotLength; i++) {
            const n = r.snapshotItem(i);
            if (visible(n)) { match = n; break; }
          }
        } catch { /* fall through */ }
      }
      return match;
    };
    const composer = resolve(spec.composer);
    const sendBtn = resolve(spec.send_button);
    const stopBtn = resolve(spec.stop_button);
    const lastMsg = resolve(spec.assistant_message_last, true);
    const assistantNodes = spec.assistant_message_last?.css
      ? Array.from(document.querySelectorAll(spec.assistant_message_last.css)).filter(visible)
      : (lastMsg ? [lastMsg] : []);
    const copyBtn = lastMsg?.closest('article')?.querySelector('button[data-testid="copy-turn-action-button"], button[aria-label*="Copy"]');
    const login = resolve(spec.login_indicator);
    const composerEnabled = composer ? (composer.getAttribute('contenteditable') === 'true' || !composer.hasAttribute('aria-disabled')) : false;
    const sendEnabled = sendBtn ? !sendBtn.disabled && !sendBtn.hasAttribute('aria-disabled') : false;
    const stopVisible = !!stopBtn && visible(stopBtn);
    const lastText = lastMsg ? (lastMsg.textContent || '').trim() : '';
    const hashText = (t) => {
      let h = 5381 >>> 0;
      for (let i = 0; i < t.length; i++) h = (((h << 5) + h) ^ t.charCodeAt(i)) >>> 0;
      return h.toString(36);
    };
    return {
      stopVisible,
      composerEnabled,
      sendEnabled,
      lastTextLen: lastText.length,
      lastTextHash: hashText(lastText),
      lastMsgPresent: !!lastMsg,
      assistantCount: assistantNodes.length,
      copyVisible: !!copyBtn && visible(copyBtn),
      loginPresent: !!login,
    };
  })()`;
}

function buildChatgptReplyScript(selector: ChatGptSelectorEntry): string {
  return `(async () => {
    const spec = ${JSON.stringify(selector)};
    const visible = (node) => {
      if (!node || !(node instanceof Element)) return false;
      const rect = node.getBoundingClientRect();
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      return rect.width > 0 && rect.height > 0;
    };
    const resolve = (entry) => {
      if (!entry || !entry.css) return null;
      let nodes = [];
      try { nodes = Array.from(document.querySelectorAll(entry.css)); } catch { nodes = []; }
      const visibleNodes = nodes.filter(visible);
      return visibleNodes[visibleNodes.length - 1] || nodes[nodes.length - 1] || null;
    };
    const node = resolve(spec);
    if (!node) return { ok: false, error: 'reply_not_readable' };
    const SECRET_ATTR = /secret|token|csrf|nonce/i;
    let text = '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => {
        const parent = n.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.tagName.toLowerCase();
        if (tag === 'script' || tag === 'style') return NodeFilter.FILTER_REJECT;
        for (const attr of Array.from(parent.attributes || [])) {
          if (SECRET_ATTR.test(attr.name)) return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    while (walker.nextNode()) text += walker.currentNode.nodeValue + ' ';
    return { ok: true, text: text.replace(/\\s+/g, ' ').trim() };
  })()`;
}

function browserWebPreferences(partition: string = BROWSER_PARTITION) {
  return {
    partition,
    nodeIntegration: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    contextIsolation: true,
    sandbox: true,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    safeDialogs: true,
  } as const;
}

// Detects any visibly filled form control so closing a tab with an active form can warn.
function buildActiveFormScript(): string {
  return `(() => {
    const visible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.hidden) return false;
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const inputs = Array.from(document.querySelectorAll('input, textarea, select')).filter(visible);
    for (const node of inputs) {
      if (node instanceof HTMLInputElement) {
        const type = (node.type || 'text').toLowerCase();
        if (['hidden', 'submit', 'button', 'reset', 'checkbox', 'radio', 'file', 'image'].includes(type)) continue;
        if (node.value && node.value.trim()) return true;
      } else if (node instanceof HTMLTextAreaElement) {
        if (node.value && node.value.trim()) return true;
      } else if (node instanceof HTMLSelectElement) {
        if (node.selectedIndex > 0) return true;
      }
    }
    return false;
  })()`;
}

function originFor(contents: WebContents): string {
  try { return normalizedOrigin(contents.getURL()); }
  catch { return 'Unknown origin'; }
}

function normalizedOrigin(value: string): string {
  try { return new URL(value).origin; }
  catch { return value; }
}

type TabRecord = {
  id: string;
  profileId: string;
  view: WebContentsView;
};

export class EmbeddedBrowserController {
  private readonly owner: BrowserWindow;
  private readonly ownerContentsId: number;
  private readonly manager: EmbeddedBrowserManager;
  private tabs = new BrowserTabStore();
  private readonly tabRecords = new Map<string, TabRecord>();
  private readonly tabIdByContentsId = new Map<number, string>();
  private readonly historyEntryByTab = new Map<string, string>();
  private readonly popups = new Set<WebContentsView>();
  private readonly credentialTokens = new Map<string, CredentialToken>();
  private attachedTabId: string | null = null;
  private rawBounds: EmbeddedBrowserBounds | null = null;
  private destroyed = false;

  constructor(owner: BrowserWindow, manager: EmbeddedBrowserManager) {
    this.owner = owner;
    this.ownerContentsId = owner.webContents.id;
    this.manager = manager;
    this.createTab({ profileId: 'default', title: 'New Tab' });
    this.owner.webContents.on('zoom-changed', () => this.applyRawBounds());
  }

  ownerId(): number { return this.ownerContentsId; }
  contentsId(): number {
    const record = this.activeRecord();
    return record ? record.view.webContents.id : -1;
  }
  // For the agent backend to pick a live, visible browser to drive.
  isOwnerVisible(): boolean {
    return !this.owner.isDestroyed() && this.owner.isVisible();
  }

  // Active tab's view. Most single-tab operations below target this view.
  private get view(): WebContentsView {
    const record = this.activeRecord() ?? this.tabRecords.values().next().value as TabRecord | undefined;
    if (!record) throw new Error('Browser has no open tab.');
    return record.view;
  }

  private activeRecord(): TabRecord | null {
    const id = this.tabs.activeTabId();
    return id ? this.tabRecords.get(id) ?? null : null;
  }

  private createView(profile: BrowserProfile): WebContentsView {
    const view = profile.id === 'default'
      ? new WebContentsView({ webPreferences: browserWebPreferences() })
      : new WebContentsView({ webPreferences: browserWebPreferences(profile.partition) });
    view.setBackgroundColor('#ffffff');
    return view;
  }

  private attachRecord(state: BrowserTabState, profile: BrowserProfile): TabRecord {
    const view = this.createView(profile);
    const record: TabRecord = { id: state.id, profileId: profile.id, view };
    this.tabRecords.set(state.id, record);
    this.tabIdByContentsId.set(view.webContents.id, state.id);
    this.manager.registerBrowserContents(view.webContents, this);
    this.bindTabEvents(record);
    return record;
  }

  private afterTabsChanged(): void {
    this.applyRawBounds();
    this.emitTabs();
    this.emitActiveState();
  }

  private emitTabs(): void {
    if (this.destroyed || this.owner.isDestroyed()) return;
    this.owner.webContents.send('browser:tabs', this.tabs.snapshot());
  }

  private emitActiveState(): void {
    if (this.destroyed || this.owner.isDestroyed()) return;
    this.owner.webContents.send('browser:state', this.currentState());
  }

  currentState(): EmbeddedBrowserState {
    const tab = this.tabs.active();
    if (!tab) {
      return { url: '', title: 'Browser', isLoading: false, canGoBack: false, canGoForward: false, security: 'neutral' };
    }
    return {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      faviconUrl: tab.faviconUrl,
      isLoading: tab.isLoading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      security: tab.security,
      error: tab.error,
    };
  }

  tabsSnapshot(): BrowserTabsState { return this.tabs.snapshot(); }

  /** Open a new tab. Blank tabs need no URL; http/https input uses the same validator as navigate. */
  createTab(input: {
    url?: string;
    title?: string;
    faviconUrl?: string;
    profileId?: string;
    openerTabId?: string;
    isPopup?: boolean;
    activate?: boolean;
  }): BrowserTabState {
    const profile = resolveBrowserProfile(input.profileId);
    let normalizedUrl = '';
    if (input.url && input.url !== EMPTY_URL) {
      const normalized = normalizeBrowserUrl(input.url);
      normalizedUrl = normalized.ok ? normalized.url : (/^https?:\/\//i.test(input.url) ? input.url : '');
    }
    const state = this.tabs.open({
      url: normalizedUrl,
      title: input.title || 'New Tab',
      faviconUrl: input.faviconUrl,
      profileId: profile.id,
      openerTabId: input.openerTabId,
      isPopup: input.isPopup,
      activate: input.activate,
    });
    const record = this.attachRecord(state, profile);
    if (normalizedUrl) {
      record.view.webContents.loadURL(normalizedUrl).catch((error) => {
        const message = error instanceof Error ? error.message : 'The page failed to load.';
        this.patchTab(state.id, { isLoading: false, error: message });
      });
    }
    this.afterTabsChanged();
    return state;
  }

  activateTab(tabId: string): boolean {
    if (!this.tabRecords.has(tabId)) return false;
    if (this.tabs.activeTabId() === tabId) return true;
    this.invalidateCredentialTokens();
    this.tabs.activate(tabId);
    this.applyRawBounds();
    this.emitTabs();
    this.emitActiveState();
    return true;
  }

  reorderTab(tabId: string, toIndex: number): boolean {
    const moved = this.tabs.move(tabId, toIndex);
    if (moved) this.emitTabs();
    return moved;
  }

  duplicateTab(tabId: string): BrowserTabState | null {
    const state = this.tabs.duplicate(tabId);
    if (!state) return null;
    const profile = resolveBrowserProfile(state.profileId);
    const record = this.attachRecord(state, profile);
    if (state.url) {
      record.view.webContents.loadURL(state.url).catch((error) => {
        const message = error instanceof Error ? error.message : 'The page failed to load.';
        this.patchTab(state.id, { isLoading: false, error: message });
      });
    }
    this.invalidateCredentialTokens();
    this.afterTabsChanged();
    return state;
  }

  reopenClosedTab(): BrowserTabState | null {
    const state = this.tabs.reopenClosed();
    if (!state) return null;
    const profile = resolveBrowserProfile(state.profileId);
    const record = this.attachRecord(state, profile);
    if (state.url) {
      record.view.webContents.loadURL(state.url).catch((error) => {
        const message = error instanceof Error ? error.message : 'The page failed to load.';
        this.patchTab(state.id, { isLoading: false, error: message });
      });
    }
    this.invalidateCredentialTokens();
    this.afterTabsChanged();
    return state;
  }

  /** Close a tab. Without force, warns first when the tab has an active form or download. */
  async closeTab(tabId: string, force = false): Promise<BrowserCloseTabResult> {
    const record = this.tabRecords.get(tabId);
    if (!record) return { ok: false, error: 'Tab not found.' };
    if (!force) {
      const tab = this.tabs.get(tabId);
      let hasActiveForm = false;
      if (tab && /^https?:/i.test(tab.url)) {
        const contents = record.view.webContents;
        if (!contents.isDestroyed()) {
          try {
            const result = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
              code: buildActiveFormScript(),
              url: 'posse://browser-active-form',
            }], true) as boolean | undefined;
            hasActiveForm = result === true;
          } catch { /* detection failure means no warning */ }
        }
      }
      const warning = tab ? closeTabWarning({ hasDownload: tab.hasDownload, hasActiveForm }) : null;
      if (warning) return { ok: true, confirm: warning };
    }
    this.finalizeCloseTab(tabId);
    return { ok: true };
  }

  private finalizeCloseTab(tabId: string): void {
    const record = this.tabRecords.get(tabId);
    if (!record) return;
    const state = this.tabs.get(tabId);
    const profileId = state?.profileId ?? record.profileId;
    if (this.attachedTabId === tabId) {
      if (!this.owner.isDestroyed()) {
        try { this.owner.contentView.removeChildView(record.view); }
        catch { /* owner teardown can race native view cleanup */ }
      }
      this.attachedTabId = null;
    }
    this.tabRecords.delete(tabId);
    this.historyEntryByTab.delete(tabId);
    this.popups.delete(record.view);
    const contents = record.view.webContents;
    const contentsId = contents.id;
    if (!contents.isDestroyed()) {
      this.manager.unregisterBrowserContents(contentsId);
      contents.close();
    }
    this.tabIdByContentsId.delete(contentsId);
    this.tabs.close(tabId);
    if (this.tabs.size === 0) this.createTab({ profileId });
    this.applyRawBounds();
    this.emitTabs();
    this.emitActiveState();
  }

  private handleContentsDestroyed(tabId: string): void {
    if (this.destroyed) return;
    const record = this.tabRecords.get(tabId);
    if (!record) return;
    const wasActive = this.tabs.activeTabId() === tabId;
    const state = this.tabs.get(tabId);
    const openerTabId = state?.openerTabId;
    const openerStillOpen = Boolean(openerTabId && this.tabRecords.has(openerTabId));
    let contentsId: number | null = null;
    for (const [id, mappedTabId] of this.tabIdByContentsId) {
      if (mappedTabId === tabId) { contentsId = id; break; }
    }
    if (this.attachedTabId === tabId) this.attachedTabId = null;
    this.tabRecords.delete(tabId);
    this.historyEntryByTab.delete(tabId);
    this.popups.delete(record.view);
    if (contentsId !== null) {
      this.manager.unregisterBrowserContents(contentsId);
      this.tabIdByContentsId.delete(contentsId);
    }
    this.tabs.discard(tabId);
    if (wasActive && openerStillOpen && openerTabId) this.tabs.activate(openerTabId);
    if (this.tabs.size === 0) this.createTab({ profileId: state?.profileId ?? 'default' });
    this.applyRawBounds();
    this.emitTabs();
    this.emitActiveState();
  }

  private openPopupTab(sourceTabId: string, url: string, activate: boolean): WebContentsView {
    const source = this.tabs.get(sourceTabId);
    const profile = resolveBrowserProfile(source?.profileId);
    const state = this.tabs.open({
      url: url && url !== EMPTY_URL ? url : '',
      profileId: profile.id,
      openerTabId: sourceTabId,
      isPopup: true,
      activate,
    });
    const popup = this.createView(profile);
    const popupContentsId = popup.webContents.id;
    this.popups.add(popup);
    this.manager.registerBrowserContents(popup.webContents, this);
    popup.webContents.once('destroyed', () => {
      this.popups.delete(popup);
      this.manager.unregisterBrowserContents(popupContentsId);
    });
    const record: TabRecord = { id: state.id, profileId: profile.id, view: popup };
    this.tabRecords.set(state.id, record);
    this.tabIdByContentsId.set(popupContentsId, state.id);
    this.bindTabEvents(record);
    return popup;
  }

  setBounds(bounds: EmbeddedBrowserBounds): void {
    this.rawBounds = { ...bounds };
    this.applyRawBounds();
  }

  private applyRawBounds(): void {
    if (this.destroyed) return;
    const bounds = this.rawBounds;
    if (!bounds) return;
    const safeBounds = scaleAndClampBrowserBounds(
      bounds,
      this.owner.webContents.getZoomFactor(),
      this.owner.getContentBounds(),
    );
    const active = this.activeRecord();
    if (!safeBounds || !active) {
      this.detachActive();
      return;
    }
    if (this.attachedTabId !== active.id) {
      this.detachActive();
      if (!this.owner.isDestroyed()) {
        try { this.owner.contentView.addChildView(active.view); }
        catch { /* owner teardown can race native view cleanup */ }
      }
      this.attachedTabId = active.id;
    }
    active.view.setBounds(safeBounds);
  }

  private detachActive(): void {
    if (!this.attachedTabId) return;
    const record = this.tabRecords.get(this.attachedTabId);
    if (record && !this.owner.isDestroyed()) {
      try { this.owner.contentView.removeChildView(record.view); }
      catch { /* owner teardown can race native view cleanup */ }
    }
    this.attachedTabId = null;
  }

  async navigate(input: string, tabId?: string): Promise<{ ok: boolean; error?: string }> {
    const normalized = normalizeBrowserUrl(input);
    if (normalized.ok === false) return normalized;
    const record = tabId ? this.tabRecords.get(tabId) : this.activeRecord();
    if (!record) return { ok: false, error: 'Browser tab is unavailable.' };
    if (tabId && this.tabs.activeTabId() !== tabId) this.activateTab(tabId);
    this.invalidateCredentialTokens();
    this.patchTab(record.id, { error: undefined });
    try {
      await record.view.webContents.loadURL(normalized.url);
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The page failed to load.';
      this.patchTab(record.id, { error: message });
      return { ok: false, error: message };
    }
  }

  goBack(): void {
    const contents = this.view.webContents;
    if (!contents.isDestroyed() && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
  }

  goForward(): void {
    const contents = this.view.webContents;
    if (!contents.isDestroyed() && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
  }

  reloadOrStop(): void {
    const contents = this.view.webContents;
    if (contents.isDestroyed()) return;
    if (contents.isLoading()) contents.stop();
    else contents.reload();
  }

  openDevTools(): void {
    const contents = this.view.webContents;
    if (!contents.isDestroyed()) contents.openDevTools({ mode: 'detach', activate: true });
  }

  async openExternal(input?: string): Promise<{ ok: boolean; error?: string }> {
    const normalized = normalizeBrowserUrl(input ?? this.view.webContents.getURL());
    if (normalized.ok === false) return normalized;
    try {
      await shell.openExternal(normalized.url);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'The page could not be opened externally.' };
    }
  }

  sendPermission(request: EmbeddedBrowserPermission): void {
    if (this.owner.isDestroyed()) return;
    this.owner.webContents.send('browser:permission', request);
  }

  async resetToBlank(): Promise<void> {
    this.invalidateCredentialTokens();
    this.detachActive();
    for (const popup of Array.from(this.popups)) {
      const contents = popup.webContents;
      if (!contents.isDestroyed()) {
        this.manager.unregisterBrowserContents(contents.id);
        contents.close();
      }
    }
    this.popups.clear();
    for (const record of Array.from(this.tabRecords.values())) {
      const contents = record.view.webContents;
      if (!contents.isDestroyed()) {
        this.manager.unregisterBrowserContents(contents.id);
        contents.close();
      }
    }
    this.tabRecords.clear();
    this.tabIdByContentsId.clear();
    this.historyEntryByTab.clear();
    this.tabs = new BrowserTabStore();
    this.attachedTabId = null;
    this.createTab({ profileId: 'default', title: 'New Tab' });
    this.emitTabs();
    this.emitActiveState();
  }

  destroy(): void {
    this.invalidateCredentialTokens();
    this.destroyed = true;
    this.detachActive();
    for (const popup of Array.from(this.popups)) {
      const contents = popup.webContents;
      if (!contents.isDestroyed()) contents.close();
    }
    this.popups.clear();
    for (const record of Array.from(this.tabRecords.values())) {
      const contents = record.view.webContents;
      if (!contents.isDestroyed()) {
        this.manager.unregisterBrowserContents(contents.id);
        contents.close();
      }
    }
    this.tabRecords.clear();
    this.tabIdByContentsId.clear();
  }

  private bindTabEvents(record: TabRecord): void {
    const contents = record.view.webContents;
    const tabId = record.id;
    contents.on('did-start-loading', () => this.patchTab(tabId, { isLoading: true, error: undefined }));
    contents.on('did-stop-loading', () => this.refreshNavigationState(tabId));
    contents.on('did-navigate', (_event, url) => this.handleNavigation(tabId, url, false));
    contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame === false) return;
      this.handleNavigation(tabId, url, true);
    });
    contents.on('page-title-updated', (_event, title) => {
      const nextTitle = title || 'New Tab';
      this.patchTab(tabId, { title: nextTitle });
      if (title) this.updateHistoryTitle(tabId, title);
    });
    contents.on('page-favicon-updated', (_event, favicons) => {
      const faviconUrl = favicons.find((icon) => typeof icon === 'string' && icon.length > 0);
      if (faviconUrl) this.patchTab(tabId, { faviconUrl });
    });
    contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3) return;
      this.patchTab(tabId, {
        url: validatedURL || contents.getURL(),
        isLoading: false,
        error: errorDescription || `Navigation failed (${errorCode}).`,
      });
    });
    contents.setWindowOpenHandler((details) => {
      const popup = this.openPopupTab(tabId, details.url, details.disposition !== 'background-tab');
      return {
        action: 'allow',
        createWindow: () => {
          // Let Electron finish wiring the popup WebContents before attaching the view.
          setImmediate(() => this.afterTabsChanged());
          return popup.webContents;
        },
      };
    });
    contents.once('destroyed', () => this.handleContentsDestroyed(tabId));
  }

  private handleNavigation(tabId: string, url: string, sameDocument: boolean): void {
    this.invalidateCredentialTokens();
    const normalizedUrl = url === EMPTY_URL ? '' : url;
    this.patchTab(tabId, { url: normalizedUrl, security: browserSecurityState(normalizedUrl || EMPTY_URL), error: undefined });
    const tab = this.tabs.get(tabId);
    const record = this.tabRecords.get(tabId);
    if (!tab || !record || !/^https?:/i.test(normalizedUrl)) return;
    const entry = this.manager.recordHistory(record.profileId, {
      url: normalizedUrl,
      title: sameDocument ? tab.title : '',
    });
    if (entry) this.historyEntryByTab.set(tabId, entry.id);
  }

  private updateHistoryTitle(tabId: string, title: string): void {
    const entryId = this.historyEntryByTab.get(tabId);
    const record = this.tabRecords.get(tabId);
    if (!entryId || !record) return;
    this.manager.updateHistoryTitle(record.profileId, entryId, title);
  }

  private refreshNavigationState(tabId: string): void {
    const record = this.tabRecords.get(tabId);
    if (!record) return;
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return;
    const url = contents.getURL();
    const normalizedUrl = url === EMPTY_URL ? '' : url;
    this.patchTab(tabId, {
      url: normalizedUrl,
      isLoading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      security: browserSecurityState(normalizedUrl || EMPTY_URL),
    });
    const tab = this.tabs.get(tabId);
    if (tab?.title && tab.title !== 'New Tab') this.updateHistoryTitle(tabId, tab.title);
  }

  private patchTab(tabId: string, patch: TabPatch): void {
    this.tabs.update(tabId, patch);
    this.emitTabs();
    if (this.tabs.activeTabId() === tabId) this.emitActiveState();
  }

  markDownload(contentsId: number): void {
    const tabId = this.tabIdByContentsId.get(contentsId);
    if (!tabId) return;
    this.tabs.update(tabId, { hasDownload: true });
    this.emitTabs();
    if (this.tabs.activeTabId() === tabId) this.emitActiveState();
  }

  clearDownload(contentsId: number): void {
    const tabId = this.tabIdByContentsId.get(contentsId);
    if (!tabId) return;
    this.tabs.update(tabId, { hasDownload: false });
    this.emitTabs();
    if (this.tabs.activeTabId() === tabId) this.emitActiveState();
  }

  async listCredentialCandidates(): Promise<EmbeddedBrowserCredentialList> {
    const origin = credentialOrigin(this.view.webContents.getURL());
    if (!origin) return { ok: false, code: 'no-match' };
    const listed = await listRbwCredentials();
    if (!listed.ok) return listed;
    const matched = matchRbwEntries(listed.value, this.view.webContents.getURL());
    if (!matched.ok) return matched;
    this.invalidateCredentialTokens();
    const candidates = matched.value.map((candidate) => {
      const token = randomUUID();
      this.credentialTokens.set(token, {
        id: candidate.id, origin, offItemOrigin: candidate.offItemOrigin, acknowledged: false,
        name: candidate.name, username: candidate.username, folder: candidate.folder, match: candidate.match,
      });
      return { ...candidate, token };
    });
    // Surface a remembered mapping for this origin as an extra candidate when present,
    // so the user can re-fill a previously chosen credential. The mapping resolves the
    // current token in main (the renderer never sends itemId for a fill).
    const remembered = loadCredentialMappings().find((mapping) => mapping.origin === origin);
    if (remembered && !candidates.some((candidate) => candidate.id === remembered.itemId)) {
      const token = randomUUID();
      this.credentialTokens.set(token, {
        id: remembered.itemId, origin, offItemOrigin: true, acknowledged: false,
        name: remembered.name, username: remembered.username, folder: undefined, match: 'search',
      });
      candidates.push({
        id: remembered.itemId, name: remembered.name, username: remembered.username,
        folder: undefined, match: 'search', offItemOrigin: true, token,
      });
    }
    return { ok: true, candidates };
  }

  // Metadata-only manual search. Never retrieves secrets; rbw list --raw carries no
  // password/TOTP. Returns candidates ranked exact-origin → same-host → search, with
  // offItemOrigin computed in main (URIs never reach the renderer).
  async searchCredentialCandidates(query: string): Promise<EmbeddedBrowserCredentialList> {
    if (typeof query !== 'string') return { ok: false, code: 'no-match' };
    const origin = credentialOrigin(this.view.webContents.getURL());
    if (!origin) return { ok: false, code: 'no-match' };
    const listed = await listRbwCredentials();
    if (!listed.ok) return listed;
    const searched = searchRbwEntries(listed.value, query, this.view.webContents.getURL());
    if (!searched.ok) return searched;
    this.invalidateCredentialTokens();
    const candidates = searched.value.map((candidate) => {
      const token = randomUUID();
      this.credentialTokens.set(token, {
        id: candidate.id, origin, offItemOrigin: candidate.offItemOrigin, acknowledged: false,
        name: candidate.name, username: candidate.username, folder: candidate.folder, match: candidate.match,
      });
      return { ...candidate, token };
    });
    return { ok: true, candidates };
  }

  // Renderer confirms an off-origin fill. Main revalidates the token + current origin
  // before marking the token acknowledged; both login and TOTP off-origin fills require
  // this gate. Returns false (no-match) for unknown/expired tokens.
  acknowledgeOffOrigin(token: string): EmbeddedBrowserCredentialAction {
    const target = this.credentialTokens.get(token);
    if (!target) return { ok: false, code: 'no-match' };
    const currentOrigin = credentialOrigin(this.view.webContents.getURL());
    if (!currentOrigin || currentOrigin !== target.origin) return { ok: false, code: 'no-match' };
    target.acknowledged = true;
    return { ok: true, status: 'filled' };
  }

  // Remember the current origin→item mapping. Resolves the current token in main rather
  // than accepting an itemId from the renderer, so the renderer can never persist an
  // arbitrary item id. Stores only itemId/name/username — no secret, no token.
  rememberCredential(token: string): EmbeddedBrowserCredentialAction {
    const target = this.credentialTokens.get(token);
    if (!target) return { ok: false, code: 'no-match' };
    const currentOrigin = credentialOrigin(this.view.webContents.getURL());
    if (!currentOrigin || currentOrigin !== target.origin) return { ok: false, code: 'no-match' };
    const mappings = loadCredentialMappings().filter((mapping) =>
      !(mapping.origin === target.origin && mapping.itemId === target.id));
    mappings.push({ origin: target.origin, itemId: target.id, name: target.name, username: target.username });
    saveCredentialMappings(mappings);
    return { ok: true, status: 'filled' };
  }

  listCredentialMappings(): EmbeddedBrowserCredentialMappings {
    return { ok: true, mappings: loadCredentialMappings() };
  }

  removeCredentialMapping(origin: string): EmbeddedBrowserCredentialAction {
    if (typeof origin !== 'string' || !origin) return { ok: false, code: 'no-match' };
    const mappings = loadCredentialMappings().filter((mapping) => mapping.origin !== origin);
    saveCredentialMappings(mappings);
    return { ok: true, status: 'filled' };
  }

  async fillLogin(token: string): Promise<EmbeddedBrowserCredentialAction> {
    const target = this.resolveCredentialToken(token);
    if (!target) return { ok: false, code: 'no-match' };
    // Off-origin fills require explicit renderer confirmation + main revalidation.
    // 'off-origin' is the signal the renderer must prompt before retrying.
    if (target.offItemOrigin && !target.acknowledged) return { ok: false, code: 'off-origin' };
    const secret = await getRbwLogin(target.id);
    if (!secret.ok) return secret;
    const result = await this.executeCredentialFill(secret.value.username, secret.value.password, undefined, false);
    // Secrets live only transiently in this fill script; nothing is logged/stored/returned.
    return result;
  }

  async fillTotp(token: string, autoSubmit: boolean): Promise<EmbeddedBrowserCredentialAction> {
    const target = this.resolveCredentialToken(token);
    if (!target) return { ok: false, code: 'no-match' };
    if (target.offItemOrigin && !target.acknowledged) return { ok: false, code: 'off-origin' };
    const secret = await getRbwTotp(target.id);
    if (!secret.ok) return secret;
    const result = await this.executeCredentialFill(undefined, undefined, secret.value, autoSubmit);
    const currentOrigin = credentialOrigin(this.view.webContents.getURL());
    if (currentOrigin !== target.origin) return { ok: true, status: 'filled' };
    return result;
  }

  private resolveCredentialToken(token: string): CredentialToken | null {
    if (typeof token !== 'string') return null;
    const target = this.credentialTokens.get(token);
    if (!target || credentialOrigin(this.view.webContents.getURL()) !== target.origin) return null;
    return target;
  }

  private async executeCredentialFill(username: string | undefined, password: string | undefined, totp: string | undefined, submit: boolean): Promise<EmbeddedBrowserCredentialAction> {
    try {
      const result = await this.view.webContents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
        code: buildCredentialFillScript(username, password, totp, submit),
        url: 'posse://browser-credentials',
      }], true) as { status?: string } | undefined;
      if (result?.status === 'submitted' || result?.status === 'site-submitted') {
        return { ok: true, status: result.status };
      }
      return { ok: true, status: 'filled' };
    } catch {
      return { ok: false, code: 'failed' };
    }
  }

  // ===================== Agent browser operations =====================
  // Driven via the local MCP bridge. All run against a stable tab ID (explicit
  // when supplied, otherwise the active tab). No cookies/storage/secrets leak:
  // DOM snapshots are sanitized, input is synthesized via sendInputEvent.

  private resolveAgentRecord(tabId?: string): TabRecord | null {
    if (typeof tabId === 'string' && tabId.length > 0) return this.tabRecords.get(tabId) ?? null;
    return this.activeRecord();
  }

  private claimAgentTab(record: TabRecord, activate: boolean): void {
    if (activate && this.tabs.activeTabId() !== record.id) {
      this.invalidateCredentialTokens();
      this.tabs.activate(record.id);
      this.applyRawBounds();
      this.emitActiveState();
    }
    this.tabs.setAgentControlled(record.id);
    this.emitTabs();
    if (this.tabs.activeTabId() === record.id) this.emitActiveState();
  }

  /** Mark the active (or explicit) tab as agent-controlled. Returns the tab ID. */
  agentClaimTab(tabId?: string): string | null {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return null;
    this.claimAgentTab(record, false);
    return record.id;
  }

  clearAgentControl(): void {
    this.tabs.setAgentControlled(null);
    this.emitTabs();
    this.emitActiveState();
  }

  agentState(tabId?: string): BrowserAgentTargetState {
    const record = this.resolveAgentRecord(tabId);
    if (!record) throw new Error(tabId ? `Unknown tab ID: ${tabId}` : 'Browser tab is unavailable.');
    if (typeof tabId === 'string' && tabId.length > 0) {
      this.tabs.setAgentControlled(record.id);
      this.emitTabs();
      if (this.tabs.activeTabId() === record.id) this.emitActiveState();
    }
    const tab = this.tabs.get(record.id);
    if (!tab) throw new Error('Browser tab is unavailable.');
    const snapshot = this.tabs.snapshot();
    return {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      isLoading: tab.isLoading,
      canGoBack: tab.canGoBack,
      canGoForward: tab.canGoForward,
      security: tab.security,
      activeTabId: snapshot.activeTabId,
      agentControlledTabId: snapshot.agentControlledTabId,
      tabs: snapshot.tabs.map((item) => ({
        id: item.id,
        url: item.url,
        title: item.title,
        profileId: item.profileId,
        isLoading: item.isLoading,
        canGoBack: item.canGoBack,
        canGoForward: item.canGoForward,
        security: item.security,
        isPopup: item.isPopup,
        openerTabId: item.openerTabId,
        agentControlled: item.agentControlled,
      })),
    };
  }

  async agentNavigate(input: string, tabId?: string): Promise<{ ok: boolean; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const result = await this.navigate(input, record.id);
    return { ...result, tabId: record.id };
  }

  async agentOpenTab(input: string, profileId?: string): Promise<{ ok: boolean; tabId?: string; url?: string; error?: string }> {
    const normalized = normalizeBrowserUrl(input);
    if (normalized.ok === false) return normalized;
    const fallbackProfile = this.tabs.active()?.profileId ?? 'default';
    const state = this.createTab({ url: normalized.url, profileId: profileId ?? fallbackProfile, activate: true });
    const record = this.tabRecords.get(state.id);
    if (record) this.claimAgentTab(record, true);
    return { ok: true, tabId: state.id, url: normalized.url };
  }

  async agentActivateTab(tabId: string): Promise<{ ok: boolean; error?: string; [key: string]: unknown }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: `Unknown tab ID: ${tabId}` };
    this.claimAgentTab(record, true);
    return { ok: true, ...this.agentState(record.id) };
  }

  /** Sanitized history for the active tab's profile — URL/title/origin/time only. */
  agentHistory(query = '', range: BrowserHistoryTimeRange = {}): { ok: boolean; profileId: string; entries: BrowserHistoryEntry[] } {
    const profileId = this.tabs.active()?.profileId ?? 'default';
    return {
      ok: true,
      profileId,
      entries: historyForAgent(this.manager.listHistory(profileId, query, range)),
    };
  }

  async agentScreenshot(tabId?: string): Promise<{ ok: boolean; data?: string; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    try {
      const image = await contents.capturePage();
      const png = image.toDataURL();
      // data:image/png;base64,... — pixels only, no DOM/secret content embedded.
      return { ok: true, data: png, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Screenshot failed.' };
    }
  }

  async agentDomSnapshot(options: BrowserAgentDomSnapshotOptions, tabId?: string): Promise<{ ok: boolean; snapshot?: unknown; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    try {
      const result = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
        code: buildDomSnapshotScript(options),
        url: 'posse://browser-dom',
      }], true) as { snapshot?: unknown; error?: string } | undefined;
      if (!result) return { ok: false, error: 'DOM snapshot returned no result.' };
      if (result.error) return { ok: false, error: result.error };
      return { ok: true, snapshot: result.snapshot, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'DOM snapshot failed.' };
    }
  }

  async agentClick(click: BrowserAgentClick, tabId?: string): Promise<{ ok: boolean; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    if (!Number.isFinite(click.x) || !Number.isFinite(click.y)) {
      return { ok: false, error: 'Click coordinates must be finite numbers.' };
    }
    const button = click.button ?? 'left';
    const buttonConstant = button === 'right' ? 'right' : button === 'middle' ? 'middle' : 'left';
    try {
      contents.sendInputEvent({ type: 'mouseMove', x: click.x, y: click.y });
      contents.sendInputEvent({ type: 'mouseDown', x: click.x, y: click.y, button: buttonConstant, clickCount: 1 });
      contents.sendInputEvent({ type: 'mouseUp', x: click.x, y: click.y, button: buttonConstant, clickCount: 1 });
      return { ok: true, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Click failed.' };
    }
  }

  async agentType(options: BrowserAgentTypeOptions, tabId?: string): Promise<{ ok: boolean; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    if (typeof options.text !== 'string') return { ok: false, error: 'text is required.' };
    try {
      // If an element selector is given, focus it first so input lands in the right field.
      if (options.element) {
        const focusResult = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
          code: buildFocusScript(options.element),
          url: 'posse://browser-focus',
        }], true) as { ok?: boolean; error?: string } | undefined;
        if (focusResult?.error) return { ok: false, error: focusResult.error };
      }
      // Synthesize character + keydown/keyup events. For non-char keys, the caller
      // should use agentKeypress; here we only handle printable text.
      for (const char of options.text) {
        contents.sendInputEvent({ type: 'char', keyCode: char });
      }
      if (options.submit) {
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      }
      return { ok: true, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Type failed.' };
    }
  }

  async agentKeypress(key: string, tabId?: string): Promise<{ ok: boolean; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    if (typeof key !== 'string' || !key) return { ok: false, error: 'key is required.' };
    try {
      contents.sendInputEvent({ type: 'keyDown', keyCode: key });
      contents.sendInputEvent({ type: 'keyUp', keyCode: key });
      return { ok: true, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Keypress failed.' };
    }
  }

  async agentScroll(options: { selector?: BrowserAgentElementSelector; x?: number; y?: number }, tabId?: string): Promise<{ ok: boolean; error?: string; tabId?: string }> {
    const record = this.resolveAgentRecord(tabId);
    if (!record) return { ok: false, error: tabId ? `Unknown tab ID: ${tabId}` : 'Browser is unavailable.' };
    if (tabId) this.claimAgentTab(record, true);
    const contents = record.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    try {
      const result = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
        code: buildScrollScript(options),
        url: 'posse://browser-scroll',
      }], true) as { ok?: boolean; error?: string } | undefined;
      return result?.error ? { ok: false, error: result.error } : { ok: true, tabId: record.id };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Scroll failed.' };
    }
  }

  // ===================== ChatGPT bridge probe + reply extraction (#121) =====================
  // These run FIXED scripts in the isolated world. The caller passes selector DATA (CSS
  // strings from the registry), never code — so the ChatGPT CLI cannot inject arbitrary
  // JavaScript into the browser. Both return sanitized, text-only results: the probe
  // returns booleans/lengths/hashes (no page text), the reply extractor returns plain
  // text with script/style/secret-attribute nodes stripped. No cookies/storage/auth.

  // A logical-name -> selector-entry map, mirroring chatgpt-selectors.ts SelectorEntry.
  // Defined here so the controller doesn't import the selectors module (keeps the
  // dependency direction clean: the service imports the controller, not vice-versa).
  async agentRunChatgptProbe(selectors: {
    composer?: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };
    send_button?: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };
    stop_button?: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };
    assistant_message_last?: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };
    login_indicator?: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string };
  }): Promise<{ ok: boolean; probe?: ChatGptProbeResult; error?: string }> {
    const contents = this.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    try {
      const result = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
        code: buildChatgptProbeScript(selectors),
        url: 'posse://chatgpt-probe',
      }], true) as ChatGptProbeResult | undefined;
      if (!result) return { ok: false, error: 'Probe returned no result.' };
      return { ok: true, probe: result };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Probe failed.' };
    }
  }

  // Extract the latest assistant message as plain text. The selector is data (CSS), not
  // code. Text is walked via TreeWalker; script/style and secret-attribute nodes are
  // rejected. Returns text only — no DOM tree, no attributes, no secrets.
  async agentExtractChatgptReply(selector: { css?: string; role?: string; role_name?: string; text?: string; xpath?: string }): Promise<{ ok: boolean; text?: string; error?: string }> {
    const contents = this.view.webContents;
    if (contents.isDestroyed()) return { ok: false, error: 'Browser is unavailable.' };
    try {
      const result = await contents.executeJavaScriptInIsolatedWorld(CREDENTIAL_WORLD_ID, [{
        code: buildChatgptReplyScript(selector),
        url: 'posse://chatgpt-reply',
      }], true) as { ok?: boolean; text?: string; error?: string } | undefined;
      if (!result || result.ok === false) return { ok: false, error: result?.error || 'reply_not_readable' };
      return { ok: true, text: result.text || '' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Reply extraction failed.' };
    }
  }

  private invalidateCredentialTokens(): void {
    this.credentialTokens.clear();
  }
}

export class EmbeddedBrowserManager {
  private readonly browserSession: Session;
  private readonly sessions = new Map<string, Session>();
  private readonly historyStores = new Map<string, BrowserHistoryStore>();
  private readonly controllers = new Map<number, EmbeddedBrowserController>();
  private readonly controllersByOwner = new WeakMap<BrowserWindow, EmbeddedBrowserController>();
  private readonly controllersByContents = new Map<number, EmbeddedBrowserController>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly permissionGrants = new Set<string>();

  constructor() {
    for (const profile of BROWSER_PROFILES) {
      const browserSession = session.fromPartition(profile.partition, { cache: true });
      this.sessions.set(profile.id, browserSession);
      this.historyStores.set(profile.id, new BrowserHistoryStore({
        profileId: profile.id,
        persist: profile.persistHistory,
        filePath: historyFilePath(app.getPath('userData'), profile.id),
      }));
      this.configureSession(browserSession);
    }
    this.browserSession = this.sessions.get('default')!;
  }

  controllerFor(owner: BrowserWindow): EmbeddedBrowserController {
    const owned = this.controllersByOwner.get(owner);
    if (owned) return owned;
    const ownerId = owner.webContents.id;
    const existing = this.controllers.get(ownerId);
    if (existing) {
      this.controllersByOwner.set(owner, existing);
      return existing;
    }
    const controller = new EmbeddedBrowserController(owner, this);
    this.controllers.set(ownerId, controller);
    this.controllersByOwner.set(owner, controller);
    return controller;
  }

  destroyFor(owner: BrowserWindow): void {
    const controller = this.controllersByOwner.get(owner);
    if (!controller) return;
    const ownerId = controller.ownerId();
    this.denyPermissionsForOwner(ownerId);
    controller.destroy();
    this.controllers.delete(ownerId);
    this.controllersByOwner.delete(owner);
  }

  // Credential mappings are per-app, not per-window. Any live controller reads/writes
  // the same file, so the IPC list handler can use the first available controller.
  anyController(): EmbeddedBrowserController | null {
    for (const controller of this.controllers.values()) return controller;
    return null;
  }

  // Pick the controller the agent should drive. Prefers an owner window that is
  // still alive and visible; falls back to the first live controller. Returns null
  // when no embedded browser is currently mounted (e.g. app just launched).
  agentController(): EmbeddedBrowserController | null {
    let fallback: EmbeddedBrowserController | null = null;
    for (const controller of this.controllers.values()) {
      if (controller.isOwnerVisible()) return controller;
      if (!fallback) fallback = controller;
    }
    return fallback;
  }

  setAgentActive(active: boolean): void {
    if (!active) {
      this.clearAgentControl();
      return;
    }
    this.agentController()?.agentClaimTab();
  }

  clearAgentControl(): void {
    for (const controller of this.controllers.values()) controller.clearAgentControl();
  }

  historyFor(profileId: string): BrowserHistoryStore {
    const id = resolveBrowserProfile(profileId).id;
    return this.historyStores.get(id)!;
  }

  recordHistory(profileId: string, input: BrowserHistoryInput): BrowserHistoryEntry | null {
    return this.historyFor(profileId).record(input);
  }

  updateHistoryTitle(profileId: string, entryId: string, title: string): void {
    this.historyFor(profileId).updateTitle(entryId, title);
  }

  listHistory(profileId: string, query = '', range: BrowserHistoryTimeRange = {}): BrowserHistoryEntry[] {
    return this.historyFor(profileId).search(query, range);
  }

  deleteHistory(profileId: string, entryId: string): boolean {
    return this.historyFor(profileId).deleteEntry(entryId);
  }

  clearHistoryRange(profileId: string, range: BrowserHistoryTimeRange): number {
    return this.historyFor(profileId).clearRange(range);
  }

  clearAllHistory(profileId: string): number {
    return this.historyFor(profileId).clearAll();
  }

  resolvePermission(owner: BrowserWindow, requestId: string, allow: boolean): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || pending.ownerId !== owner.webContents.id) return false;
    this.pendingPermissions.delete(requestId);
    if (allow) this.permissionGrants.add(this.permissionKey(pending.origin, pending.permission));
    pending.callback(allow);
    return true;
  }

  async clearProfile(): Promise<void> {
    for (const pending of this.pendingPermissions.values()) pending.callback(false);
    this.pendingPermissions.clear();
    this.permissionGrants.clear();
    await Promise.all(Array.from(this.controllers.values(), controller => controller.resetToBlank()));
    const sessions = Array.from(this.sessions.values());
    await Promise.all(sessions.flatMap((browserSession) => [
      browserSession.clearStorageData(),
      browserSession.clearCache(),
      browserSession.clearAuthCache(),
    ]));
    for (const store of this.historyStores.values()) store.clearAll();
  }

  registerBrowserContents(contents: WebContents, controller: EmbeddedBrowserController): void {
    this.controllersByContents.set(contents.id, controller);
  }

  unregisterBrowserContents(contentsId: number): void {
    this.controllersByContents.delete(contentsId);
    for (const [id, pending] of this.pendingPermissions) {
      if (pending.contentId !== contentsId) continue;
      pending.callback(false);
      this.pendingPermissions.delete(id);
    }
  }

  private configureSession(browserSession: Session): void {
    browserSession.setPermissionCheckHandler((contents, permission, requestingOrigin) => {
      if (!contents || !this.controllersByContents.has(contents.id)) return false;
      return this.permissionGrants.has(this.permissionKey(normalizedOrigin(requestingOrigin), permission));
    });
    browserSession.setPermissionRequestHandler((contents, permission, callback) => {
      const controller = this.controllersByContents.get(contents.id);
      if (!controller || !ALLOWED_PERMISSIONS.has(permission)) {
        callback(false);
        return;
      }
      const origin = originFor(contents);
      const id = randomUUID();
      this.pendingPermissions.set(id, {
        ownerId: controller.ownerId(),
        contentId: contents.id,
        permission,
        origin,
        callback,
      });
      controller.sendPermission({ id, permission, origin });
    });
    browserSession.on('will-download', (_event, item, contents) => {
      const controller = this.controllersByContents.get(contents.id);
      if (!controller) return;
      controller.markDownload(contents.id);
      item.once('done', () => controller.clearDownload(contents.id));
      item.setSaveDialogOptions({ title: 'Save browser download', defaultPath: item.getFilename() });
    });
  }

  private denyPermissionsForOwner(ownerId: number): void {
    for (const [id, pending] of this.pendingPermissions) {
      if (pending.ownerId !== ownerId) continue;
      pending.callback(false);
      this.pendingPermissions.delete(id);
    }
  }

  private permissionKey(origin: string, permission: string): string {
    return `${origin}\n${permission}`;
  }
}

export { BROWSER_PARTITION };
