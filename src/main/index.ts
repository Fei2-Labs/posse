import { app, BrowserWindow, ipcMain, dialog, clipboard, nativeImage, shell, globalShortcut, Tray, Menu, Notification } from 'electron';
import type { WebContents } from 'electron';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { spawn } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { getDisplayName, writeClaudeSessionTitle, writeCodexSessionTitle, writeDevinSessionTitle } from './pty-manager';
import { PtyBackend } from './pty-backend';
import { PtyDaemonClient } from './pty-daemon-client';
import { ConnectionRegistry, LOCAL_CONNECTION_ID } from './connection-registry';
import { RemoteServerBackend } from './remote-server-backend';
import {
  applyExplicitProjectPathFallbacks,
  deriveCopilotCollectionProjectMappings,
  isStaleEphemeralCopilotHistoryPath,
  resolveGitProjectRoots,
  type ExplicitProjectPathMapping,
} from './git-project-root';
import { checkPathsPresence } from './path-presence';
import { loadOrCreatePtyDaemonConfig } from './pty-daemon-config';
import { loadSubscriptionToken, saveSubscriptionToken, clearSubscriptionToken, subscriptionTokenStatus } from './subscription-token';
import { AIConfigManager } from './ai-config';
import { startRemoteServer, setAppVersionProvider, pushRawDataToRemote, sendRemotePush, addRemoteRecentCwd, getTailscaleInfo, type RemoteConnectionStatus } from './remote-server';
import { CloudflaredManager } from './cloudflared-manager';
import {
  installProjectPreviewProtocol,
  registerProjectPreviewScheme,
  registerProjectPreviewRoot,
  revokeProjectPreviewRoots,
  createProjectPreviewUrl,
  isRegisteredProjectRoot,
} from './project-preview';
import { gitStatus, gitDiff, gitDiffUntracked } from './git-inspector';
import {
  EmbeddedBrowserManager,
  type EmbeddedBrowserBounds,
  type EmbeddedBrowserState,
  type EmbeddedBrowserCredentialList,
  type EmbeddedBrowserCredentialAction,
  type EmbeddedBrowserCredentialMappings,
  type BrowserTabsState,
  type BrowserCloseTabResult,
  type BrowserHistoryEntry,
} from './browser-controller';
import { startBrowserOpsServer, type BrowserOpsServer } from './browser-ops-server';
import { startChatGptBridgeService, type ChatGptBridge } from './chatgpt-bridge-service';

import { bootstrapRemoteHost, resolveRemoteBundleDir, stopSshTunnel, stopAllSshTunnels } from './remote-bootstrap';
import { AcpManager, getAcpCommand, isAcpEligible, setBrowserMcpConfig, setBrowserBridgeEnabled } from './acp-client';
import { autoUpdater } from 'electron-updater';
import buildStamp from './build-stamp.json';
import {
  type AgentHistorySession,
  readFirstLine,
  codexTitleIsDefault,
  codexFirstUserPrompt,
  extractCodexSubagentMetadata,
  codexSessionIsCompleted,
  listCodexSessions,
  cleanSessionTitle,
  extractRenameTitle,
  isRealUserPrompt,
  readHead,
  readHeadLines,
  findClaudeTitleFields,
  resolveClaudeTitle,
  getCachedClaudeTitle,
  listResumableSessions,
} from './resumable-sessions';

type OpenEditorResult = { ok: true } | { ok: false; error: string };

registerProjectPreviewScheme();

// macOS: set regular app mode so it appears in the Dock and Command+Tab switcher
if (process.platform === 'darwin') {
  app.setActivationPolicy('regular');
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  dialog.showErrorBox('Posse is already running', 'Posse is already running; please switch to the existing window.');
  app.exit(0);
}

app.on('second-instance', () => {
  const windows = BrowserWindow.getAllWindows();
  const mainWindow = windows[0];
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  createWindow(currentAppIcon);
});

// File watcher
let fileWatcher: fs.FSWatcher | null = null;
let watchingCwd: string | null = null;

import * as os from 'os';

// ========== Status-dot debug logger (permanent, default-OFF, zero-cost when off) ==========
// Enable WITHOUT a rebuild: `touch ~/.posse-debug/ON` then reopen Posse.
// Or set env POSSE_STATUS_DEBUG=1. Logs append to ~/.posse-debug/status.log.
// The flag file is re-stat'd at most once per 2s (cached) so toggling doesn't need a
// restart but it's not a syscall per event.
const POSSE_DEBUG_DIR = path.join(os.homedir(), '.posse-debug');
const POSSE_DEBUG_FLAG = path.join(POSSE_DEBUG_DIR, 'ON');
const POSSE_DEBUG_LOG = path.join(POSSE_DEBUG_DIR, 'status.log');
const STATUS_DEBUG_ENV = process.env.POSSE_STATUS_DEBUG === '1';
let statusDebugCached = false;
let statusDebugCheckedAt = 0;
function statusDebugEnabled(): boolean {
  if (STATUS_DEBUG_ENV) return true;
  const now = Date.now();
  if (now - statusDebugCheckedAt > 2000) {
    statusDebugCheckedAt = now;
    try {
      statusDebugCached = fs.existsSync(POSSE_DEBUG_FLAG);
    } catch {
      statusDebugCached = false;
    }
  }
  return statusDebugCached;
}

const PASTE_IMAGE_DIR = path.join(os.tmpdir(), 'posse-paste');

// Session notification state
const sessionLastInputAt: Map<string, number> = new Map();
const sessionArmedForNotify: Set<string> = new Set();
const sessionLastNotifyAt: Map<string, number> = new Map();
const sessionUserClosed: Set<string> = new Set();
const sessionUserDeleted: Set<string> = new Set();

function connectionSessionKey(connectionId: string, sessionId: string): string {
  return `${connectionId}\0${sessionId}`;
}

const NOTIFY_COOLDOWN_MS = 15_000;
const WAITING_INPUT_DELAY_MS = 8_000;
const IMESSAGE_TARGET = (process.env.POSSE_IMESSAGE_TO || '').trim();
const IMESSAGE_SERVICE = ((process.env.POSSE_IMESSAGE_SERVICE || 'iMessage').trim().toLowerCase() === 'sms')
  ? 'SMS'
  : 'iMessage';

const sessionOutputTail: Map<string, string> = new Map();

// ========== #124: Desktop agent completion alerts ==========
// Per-window selected live session identity, reported by the renderer via
// `notify:selected-session`. Keyed by webContents.id. Null/undefined means the
// window has no live session selected (Chat/empty/another host's session).
//
// PTY session identity is `<connectionId>\0<sessionId>` (same connection-scoped key
// used by maybeNotifyAttention's deletion map) so two remote hosts with a `term-1`
// each can never collide. ACP session identity is just the renderer session id —
// ACP ids are globally unique (acp:<agent>:<uuid>) and the owner WebContents is
// tracked separately via acpOwners.
const windowSelectedSessions = new Map<number, string | null>();

function setSelectedSessionForWindow(webContentsId: number, identity: string | null): void {
  if (identity) windowSelectedSessions.set(webContentsId, identity);
  else windowSelectedSessions.delete(webContentsId);
}

function clearSelectedSessionForWindow(webContentsId: number): void {
  windowSelectedSessions.delete(webContentsId);
}

// #124: unacknowledged attention is a session identity, not an event count. On macOS
// app.dock.setBadge('•') renders the OS-standard red dot. A single dot communicates
// "something needs attention" without pretending multiple bursty events are an exact
// unread count. Every non-macOS/API-unavailable path safely no-ops.
const attentionSessions = new Set<string>();

function refreshDockAttentionBadge(): void {
  if (process.platform !== 'darwin' || !app.dock) return;
  try {
    app.dock.setBadge(attentionSessions.size > 0 ? '•' : '');
  } catch { /* Dock badge is best-effort and must not affect agent lifecycle. */ }
}

function markSessionAttention(identity: string | undefined): void {
  if (!identity) return;
  attentionSessions.add(identity);
  refreshDockAttentionBadge();
}

function acknowledgeSessionAttention(identity: string | null): void {
  if (!identity || !attentionSessions.delete(identity)) return;
  refreshDockAttentionBadge();
}

// Returns true when a focused, non-destroyed Posse window is currently displaying
// the affected session — the case where a local desktop alert would be noise.
function focusedWindowShowsSession(identity: string): boolean {
  if (!identity) return false;
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || !win.isFocused()) continue;
    const selected = windowSelectedSessions.get(win.webContents.id);
    if (selected === identity) return true;
  }
  return false;
}

// Best-effort native desktop notification. OS notification policy (Do Not Disturb,
// per-app sound settings) governs delivery and audible cue — Posse does not play an
// independent audio asset. Unsupported Notification capability or show failure is
// swallowed so it never blocks existing remote channels or alters session lifecycle.
function sendDesktopNotification(title: string, body: string): void {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title,
      body,
      // Request OS-controlled audible delivery. Relying on OS policy (including Do Not
      // Disturb and per-app settings) rather than an independent audio player.
      silent: false,
    });
    notification.on('click', () => {
      // Focus the primary window so the user lands on Posse. Best-effort.
      const target = mainWindow ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null;
      if (target) {
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
      }
    });
    notification.show();
  } catch {
    // Unsupported notification APIs or creation/show failure must not break
    // agent sessions or existing remote push/iMessage delivery.
  }
}

// ========== Closed session persistence ==========
interface ClosedSession {
  id: string;
  title: string;
  cwd: string;
  presetCommand: string;
  resumeId: string;
  resumeCommand: string;
  displayName: string;
  closedAt: number;
}
const CLOSED_SESSIONS_FILE = path.join(app.getPath('userData'), 'closed-sessions.json');
const MAX_CLOSED_SESSIONS = 20;

function loadClosedSessions(): ClosedSession[] {
  try {
    const raw = fs.readFileSync(CLOSED_SESSIONS_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch { return []; }
}

function saveClosedSessions(sessions: ClosedSession[]): ClosedSession[] {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const filtered = sessions.filter(s => s.closedAt > cutoff).slice(-MAX_CLOSED_SESSIONS);
  fs.writeFileSync(CLOSED_SESSIONS_FILE, JSON.stringify(filtered, null, 2));
  return filtered;
}

// ========== History session title overrides ==========
// Copilot/Kiro (and any agent whose store has no writable title format) cannot persist a
// rename into their own session files. To keep those renames from reverting on the next
// projects:list reload, Posse keeps a local override map keyed by `<agent>:<id>` (the same
// id/renderer routing pair used elsewhere). buildProjectsList merges this map onto the
// discovered sessions before returning them, so the sidebar reflects the rename durably.
const HISTORY_TITLES_FILE = path.join(app.getPath('userData'), 'history-titles.json');
const MAX_HISTORY_TITLE_OVERRIDES = 500;

type HistoryTitleOverride = { key: string; title: string; mtimeMs: number };

function loadHistoryTitleOverrides(): Map<string, HistoryTitleOverride> {
  try {
    const raw = fs.readFileSync(HISTORY_TITLES_FILE, 'utf-8');
    const list: HistoryTitleOverride[] = JSON.parse(raw);
    const map = new Map<string, HistoryTitleOverride>();
    for (const o of list) if (o?.key && typeof o.title === 'string') map.set(o.key, o);
    return map;
  } catch { return new Map(); }
}

function saveHistoryTitleOverrides(map: Map<string, HistoryTitleOverride>): void {
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  const list = Array.from(map.values())
    .filter(o => o.mtimeMs > cutoff)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_HISTORY_TITLE_OVERRIDES);
  fs.writeFileSync(HISTORY_TITLES_FILE, JSON.stringify(list, null, 2));
}

// Record (or clear) a local title override for an agent/session pair. `title` of '' removes
// the override so the agent store's own title shows through again. Returns the resulting map.
function setHistoryTitleOverride(agent: string, id: string, title: string): Map<string, HistoryTitleOverride> {
  const key = `${String(agent || '').trim().toLowerCase()}:${String(id || '').trim()}`;
  if (!key || key.endsWith(':')) return loadHistoryTitleOverrides();
  const map = loadHistoryTitleOverrides();
  if (title) {
    map.set(key, { key, title: String(title).slice(0, 200), mtimeMs: Date.now() });
  } else {
    map.delete(key);
  }
  saveHistoryTitleOverrides(map);
  return map;
}

// Apply any local title overrides onto discovered sessions. Mutates each session in place:
// when an override exists it wins over the agent-store title.
function applyHistoryTitleOverrides(sessions: ProjectSession[]): void {
  if (!sessions.length) return;
  const map = loadHistoryTitleOverrides();
  if (!map.size) return;
  for (const s of sessions) {
    const o = map.get(`${s.agent}:${s.id}`);
    if (o) s.title = o.title;
  }
}

function addClosedSession(session: { title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string }): void {
  const list = loadClosedSessions().filter(existing => !session.resumeId
    || existing.resumeId !== session.resumeId
    || existing.presetCommand !== session.presetCommand);
  list.push({
    id: `closed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    title: session.title,
    cwd: session.cwd,
    presetCommand: session.presetCommand,
    resumeId: session.resumeId,
    resumeCommand: session.resumeCommand,
    displayName: getDisplayName(session.presetCommand),
    closedAt: Date.now(),
  });
  const saved = saveClosedSessions(list);
  safeSend('closed-sessions:update', saved);
}

function sessionIdentityKey(id: string): string {
  const normalized = String(id || '').trim().toLowerCase();
  const uuidPrefix = normalized.match(/^[0-9a-f]{8}/)?.[0];
  return uuidPrefix || normalized;
}

function removeClosedSessionsByResumeId(resumeId: string): void {
  const target = sessionIdentityKey(resumeId);
  if (!target) return;
  const current = loadClosedSessions();
  const next = current.filter((session) => sessionIdentityKey(session.resumeId) !== target);
  if (next.length === current.length) return;
  const saved = saveClosedSessions(next);
  safeSend('closed-sessions:update', saved);
}



// ========== Archived session persistence (Posse-internal soft-hide) ==========
// Archive is independent of agent data: it only records session ids we hide from the
// default project list. Reversible, never touches the agent's backing store.
const ARCHIVED_SESSIONS_FILE = path.join(app.getPath('userData'), 'archived-sessions.json');

function loadArchivedSessionIds(): Set<string> {
  try {
    const raw = fs.readFileSync(ARCHIVED_SESSIONS_FILE, 'utf-8');
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return new Set(arr.map((x) => String(x)));
  } catch { /* missing / corrupt -> empty */ }
  return new Set();
}

function saveArchivedSessionIds(ids: Set<string>): void {
  try {
    fs.writeFileSync(ARCHIVED_SESSIONS_FILE, JSON.stringify([...ids], null, 2));
  } catch { /* ignore */ }
}

function setSessionArchived(id: string, archived: boolean): void {
  const sid = String(id || '').trim();
  if (!sid) return;
  const ids = loadArchivedSessionIds();
  if (archived) ids.add(sid); else ids.delete(sid);
  saveArchivedSessionIds(ids);
}

// ========== Project path remap (rename/moved folder → re-attach historical sessions) ==========
// When a project folder is renamed/moved, historical agent sessions keep the OLD cwd recorded
// in their jsonl, so the navigator buckets them under the dead old path. A remap maps an old
// recorded cwd → a new folder path; buildProjectsList() honors it so those sessions re-attach
// to the new location and the dead old entry disappears. Posse-internal, reversible, never
// touches agent data.
const PATH_REMAPS_FILE = path.join(app.getPath('userData'), 'path-remaps.json');

// Normalize a cwd for stable comparison. Mirrors the renderer's normalizeCwd:
// strips the macOS /private prefix and trailing slashes.
function normalizeRemapCwd(cwd: string): string {
  if (!cwd) return '';
  let p = String(cwd).trim();
  if (p.startsWith('/private/')) p = p.slice('/private'.length);
  p = p.replace(/\\/g, '/');
  if (/^[A-Z]:/.test(p)) p = p[0].toLowerCase() + p.slice(1);
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

function loadPathRemaps(): Record<string, string> {
  try {
    const raw = fs.readFileSync(PATH_REMAPS_FILE, 'utf-8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string' && v) out[String(k)] = v;
      }
      return out;
    }
  } catch { /* missing / corrupt -> empty */ }
  return {};
}

function savePathRemaps(map: Record<string, string>): void {
  try {
    fs.writeFileSync(PATH_REMAPS_FILE, JSON.stringify(map, null, 2));
  } catch { /* ignore */ }
}

// Add/replace a remap: old recorded cwd → new folder path. Both normalized.
// A self-mapping (old === new) is treated as a removal.
function setPathRemap(oldPath: string, newPath: string): void {
  const oldKey = normalizeRemapCwd(oldPath);
  const newVal = normalizeRemapCwd(newPath);
  if (!oldKey || !newVal) return;
  const map = loadPathRemaps();
  if (oldKey === newVal) { delete map[oldKey]; }
  else { map[oldKey] = newVal; }
  savePathRemaps(map);
}

function removePathRemap(oldPath: string): void {
  const oldKey = normalizeRemapCwd(oldPath);
  if (!oldKey) return;
  const map = loadPathRemaps();
  if (oldKey in map) { delete map[oldKey]; savePathRemaps(map); }
}

// Resolve a recorded cwd through the remap chain (handles a remap whose target was itself
// later remapped). Returns the final destination path, or the input if unmapped.
function resolveRemappedCwd(cwd: string, map: Record<string, string>): string {
  let cur = normalizeRemapCwd(cwd);
  if (!cur) return cwd;
  const seen = new Set<string>();
  while (map[cur] && !seen.has(cur)) {
    seen.add(cur);
    cur = normalizeRemapCwd(map[cur]);
  }
  return cur;
}

// ========== Permanent session deletion (targets the agent's OWN store) ==========
// Routes by agent type to the correct backing store. NEVER throws across IPC.
type DeletableAgent = 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';

function deletableAgentFromCommand(command: string): DeletableAgent | null {
  const normalized = String(command || '').trim().toLowerCase();
  if (/^claude\b/.test(normalized)) return 'claude';
  if (/^codex\b/.test(normalized)) return 'codex';
  if (/^kiro/.test(normalized)) return 'kiro';
  if (/^copilot\b/.test(normalized)) return 'copilot';
  if (/^devin\b/.test(normalized)) return 'devin';
  return null;
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

function findNestedSessionFile(root: string, sessionId: string, maxDepth: number): string {
  const scan = (dir: string, depth: number): string => {
    if (depth > maxDepth) return '';
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const nested = scan(full, depth + 1);
        if (nested) return nested;
      } else if (entry.name.includes(sessionId) && entry.name.endsWith('.jsonl')) {
        return full;
      }
    }
    return '';
  };
  return scan(root, 0);
}

function resolveSessionSourcePath(agent: DeletableAgent, sessionId: string, suppliedPath: string): string {
  const roots: Partial<Record<DeletableAgent, string>> = {
    claude: path.join(os.homedir(), '.claude', 'projects'),
    codex: path.join(os.homedir(), '.codex', 'sessions'),
    kiro: path.join(os.homedir(), '.kiro', 'sessions', 'cli'),
  };
  const root = roots[agent];
  if (!root) return '';
  const supplied = String(suppliedPath || '').trim();
  if (supplied && isPathInside(root, supplied) && fs.existsSync(supplied)) return supplied;
  if (!fs.existsSync(root)) return '';
  if (agent === 'kiro') {
    const direct = path.join(root, `${sessionId}.json`);
    return fs.existsSync(direct) ? direct : '';
  }
  return findNestedSessionFile(root, sessionId, agent === 'codex' ? 5 : 2);
}

function deleteSessionFromStore(
  agent: string,
  id: string,
  sourcePath: string
): { ok: boolean; error?: string } {
  try {
    const a = String(agent || '').trim().toLowerCase();
    const sid = String(id || '').trim();
    if (!sid) return { ok: false, error: 'missing session id' };
    if (sid.length > 256 || sid.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(sid)) {
      return { ok: false, error: 'invalid session id' };
    }

    if (a === 'claude' || a === 'kiro') {
      // Single backing file (Claude: <uuid>.jsonl ; Kiro: <uuid>.json).
      const resolvedSource = resolveSessionSourcePath(a, sid, sourcePath);
      if (resolvedSource) {
        fs.rmSync(resolvedSource, { force: true });
      }
      if (a === 'kiro') {
        const sessionDir = path.join(os.homedir(), '.kiro', 'sessions', 'cli', sid);
        if (fs.existsSync(sessionDir)) fs.rmSync(sessionDir, { recursive: true, force: true });
      }
      return { ok: true };
    }

    if (a === 'codex') {
      // Remove the rollout file AND its line in ~/.codex/session_index.jsonl.
      const resolvedSource = resolveSessionSourcePath('codex', sid, sourcePath);
      if (resolvedSource) {
        fs.rmSync(resolvedSource, { force: true });
      }
      try {
        const indexPath = path.join(os.homedir(), '.codex', 'session_index.jsonl');
        if (fs.existsSync(indexPath)) {
          const content = fs.readFileSync(indexPath, 'utf-8');
          const kept = content.split('\n').filter((line) => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            try {
              const obj = JSON.parse(trimmed) as { id?: string };
              return obj.id !== sid;
            } catch { return true; } // keep unparseable lines untouched
          });
          fs.writeFileSync(indexPath, kept.length ? kept.join('\n') + '\n' : '');
        }
      } catch { /* index cleanup best-effort */ }
      return { ok: true };
    }

    if (a === 'copilot') {
      // sqlite-backed: DELETE the row by id, mirroring discoverCopilotSessions access.
      const dbPath = path.join(os.homedir(), '.copilot', 'session-store.db');
      if (!fs.existsSync(dbPath)) return { ok: true };
      let done = false;
      try {
        const sqlite = require('node:sqlite') as {
          DatabaseSync?: new (p: string) => {
            prepare: (sql: string) => { run: (...args: unknown[]) => unknown };
            close: () => void;
          };
        };
        if (sqlite?.DatabaseSync) {
          const db = new sqlite.DatabaseSync(dbPath);
          try {
            db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
            done = true;
          } finally {
            db.close();
          }
        }
      } catch { /* node:sqlite unavailable -> fall through to binary */ }
      if (!done) {
        const { execFileSync } = require('child_process') as typeof import('child_process');
        const escaped = sid.replace(/'/g, "''");
        execFileSync('sqlite3', [dbPath, `DELETE FROM sessions WHERE id = '${escaped}';`], {
          encoding: 'utf-8',
          timeout: 5000,
        });
      }
      return { ok: true };
    }

    if (a === 'devin') {
      // sqlite-backed: DELETE the row by id from BOTH cli and cli-next DBs (best-effort).
      const cliDir = path.join(os.homedir(), '.local', 'share', 'devin', 'cli');
      const cliNextDir = path.join(os.homedir(), '.local', 'share', 'devin', 'cli-next');
      const dbPaths = [path.join(cliDir, 'sessions.db'), path.join(cliNextDir, 'sessions.db')];
      for (const dbPath of dbPaths) {
        if (!fs.existsSync(dbPath)) continue;
        let done = false;
        try {
          const sqlite = require('node:sqlite') as {
            DatabaseSync?: new (p: string) => {
              prepare: (sql: string) => { run: (...args: unknown[]) => unknown };
              close: () => void;
            };
          };
          if (sqlite?.DatabaseSync) {
            const db = new sqlite.DatabaseSync(dbPath);
            try {
              db.prepare('DELETE FROM sessions WHERE id = ?').run(sid);
              done = true;
            } finally {
              db.close();
            }
          }
        } catch { /* node:sqlite unavailable -> fall through to binary */ }
        if (!done) {
          try {
            const { execFileSync } = require('child_process') as typeof import('child_process');
            const escaped = sid.replace(/'/g, "''");
            execFileSync('sqlite3', [dbPath, `DELETE FROM sessions WHERE id = '${escaped}';`], {
              encoding: 'utf-8',
              timeout: 5000,
            });
          } catch { /* sqlite3 binary missing / query failed -> best-effort skip this DB */ }
        }
      }
      return { ok: true };
    }

    return { ok: false, error: `unknown agent: ${a}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function getPreferencePath(): string {
  return path.join(app.getPath('userData'), 'ai-preference.json');
}

interface AiPreferenceData {
  providerId: string | null;
  model: string | null;
  manualConfig?: { apiFormat: string; baseUrl: string; apiKey: string; model: string };
}

function saveAiPreference(providerId: string, model?: string): void {
  try {
    const existing = loadAiPreferenceData();
    const data = { providerId, model: model || existing.model || '' };
    fs.writeFileSync(getPreferencePath(), JSON.stringify(data));
    aiPreferenceCache = null;
  } catch { /* ignore */ }
}

function loadAiPreference(): string | null {
  return loadAiPreferenceData().providerId;
}

let aiPreferenceCache: AiPreferenceData | null = null;
function loadAiPreferenceData(): AiPreferenceData {
  if (aiPreferenceCache) return aiPreferenceCache;
  try {
    const data = JSON.parse(fs.readFileSync(getPreferencePath(), 'utf-8'));
    aiPreferenceCache = {
      providerId: data.providerId || null,
      model: data.model || null,
      manualConfig: data.manualConfig || undefined,
    };
  } catch {
    aiPreferenceCache = { providerId: null, model: null };
  }
  return aiPreferenceCache;
}

function invalidateAiPreferenceCache(): void {
  aiPreferenceCache = null;
}

// Editor preference persistence
function getEditorPrefPath(): string {
  return path.join(app.getPath('userData'), 'editor-preference.json');
}

function saveEditorPreference(editorPath: string): void {
  try { fs.writeFileSync(getEditorPrefPath(), JSON.stringify({ editorPath })); } catch { /* ignore */ }
}

function loadEditorPreference(): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(getEditorPrefPath(), 'utf-8'));
    return data.editorPath || null;
  } catch { return null; }
}

// Browser-tool policy persistence (issue #109): global on/off for the agent
// browser bridge. Defaults to ON so agents get the browser by default.
function getBrowserPolicyPath(): string {
  return path.join(app.getPath('userData'), 'browser-policy.json');
}

let browserPolicyCache: { browserBridgeEnabled: boolean } | null = null;
function loadBrowserPolicy(): { browserBridgeEnabled: boolean } {
  if (browserPolicyCache) return browserPolicyCache;
  try {
    const data = JSON.parse(fs.readFileSync(getBrowserPolicyPath(), 'utf-8'));
    browserPolicyCache = { browserBridgeEnabled: data.browserBridgeEnabled !== false };
  } catch {
    browserPolicyCache = { browserBridgeEnabled: true };
  }
  return browserPolicyCache;
}

function saveBrowserPolicy(enabled: boolean): void {
  try {
    fs.writeFileSync(getBrowserPolicyPath(), JSON.stringify({ browserBridgeEnabled: enabled }));
    browserPolicyCache = null;
  } catch { /* ignore */ }
}

// #124: local desktop-alert policy. This controls only Electron native notification
// + its OS-managed sound. Remote web push and optional iMessage remain enabled even
// when this toggle is off. Missing/malformed preference defaults to enabled.
function getDesktopAlertsPolicyPath(): string {
  return path.join(app.getPath('userData'), 'desktop-alerts-policy.json');
}

let desktopAlertsPolicyCache: { desktopAlertsEnabled: boolean } | null = null;
function loadDesktopAlertsPolicy(): { desktopAlertsEnabled: boolean } {
  if (desktopAlertsPolicyCache) return desktopAlertsPolicyCache;
  try {
    const data = JSON.parse(fs.readFileSync(getDesktopAlertsPolicyPath(), 'utf-8'));
    desktopAlertsPolicyCache = { desktopAlertsEnabled: data.desktopAlertsEnabled !== false };
  } catch {
    desktopAlertsPolicyCache = { desktopAlertsEnabled: true };
  }
  return desktopAlertsPolicyCache;
}

function saveDesktopAlertsPolicy(enabled: boolean): void {
  try {
    fs.writeFileSync(getDesktopAlertsPolicyPath(), JSON.stringify({ desktopAlertsEnabled: enabled }));
    desktopAlertsPolicyCache = null;
  } catch { /* ignore */ }
}

// ACP mode policy: when false, ACP-eligible agents open as raw PTY terminals on desktop.
// Mobile always uses ACP for eligible agents regardless of this setting.
// Mirrors the desktop-alerts-policy.json pattern. Missing/malformed file defaults to true.
function getAcpModePolicyPath(): string {
  return path.join(app.getPath('userData'), 'acp-mode-policy.json');
}

let acpModePolicyCache: { useAcpForEligibleAgents: boolean } | null = null;
function loadAcpModePolicy(): { useAcpForEligibleAgents: boolean } {
  if (acpModePolicyCache) return acpModePolicyCache;
  try {
    const data = JSON.parse(fs.readFileSync(getAcpModePolicyPath(), 'utf-8'));
    acpModePolicyCache = { useAcpForEligibleAgents: data.useAcpForEligibleAgents !== false };
  } catch {
    acpModePolicyCache = { useAcpForEligibleAgents: true };
  }
  return acpModePolicyCache;
}

function saveAcpModePolicy(enabled: boolean): void {
  try {
    fs.writeFileSync(getAcpModePolicyPath(), JSON.stringify({ useAcpForEligibleAgents: enabled }));
    acpModePolicyCache = null;
  } catch { /* ignore */ }
}

function expandUserPath(filePath: string): string {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(os.homedir(), filePath.slice(2));
  }
  return filePath;
}

export interface SshHostEntry {
  host: string;
  hostName?: string;
  user?: string;
}

// Parse an OpenSSH config file into a list of connectable Host aliases.
// - Collects every pattern on each `Host` line; wildcard-only patterns (containing
//   `*` or `?`) are skipped since they aren't connectable targets.
// - HostName/User from the block are attached as display-only hints.
// - Best-effort follows `Include` directives (one level, relative to ~/.ssh).
// Pure parsing; the caller wraps in try/catch.
function parseSshConfig(content: string, seen: Set<string>, out: SshHostEntry[], depth: number): void {
  // Hosts declared in the current block, awaiting HostName/User hints.
  let pending: SshHostEntry[] = [];
  const lines = content.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // Tokens are separated by whitespace or `=` (e.g. `HostName=example.com`).
    const eq = line.replace(/=/g, ' ');
    const parts = eq.split(/\s+/);
    const keyword = (parts.shift() || '').toLowerCase();
    const args = parts.filter(Boolean);
    if (keyword === 'host') {
      pending = [];
      for (const pattern of args) {
        if (pattern.includes('*') || pattern.includes('?')) continue;
        if (pattern.startsWith('!')) continue; // negated pattern, not a target
        if (seen.has(pattern)) continue;
        seen.add(pattern);
        const entry: SshHostEntry = { host: pattern };
        out.push(entry);
        pending.push(entry);
      }
    } else if (keyword === 'hostname' && args[0]) {
      for (const e of pending) if (!e.hostName) e.hostName = args[0];
    } else if (keyword === 'user' && args[0]) {
      for (const e of pending) if (!e.user) e.user = args[0];
    } else if (keyword === 'include' && depth < 3) {
      for (const inc of args) {
        try {
          const base = expandUserPath(inc);
          const resolved = path.isAbsolute(base) ? base : path.join(os.homedir(), '.ssh', base);
          if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            parseSshConfig(fs.readFileSync(resolved, 'utf8'), seen, out, depth + 1);
          }
        } catch { /* ignore unreadable include */ }
      }
    }
  }
}

function listSshHosts(): SshHostEntry[] {
  try {
    const configPath = path.join(os.homedir(), '.ssh', 'config');
    if (!fs.existsSync(configPath)) return [];
    const content = fs.readFileSync(configPath, 'utf8');
    const out: SshHostEntry[] = [];
    parseSshConfig(content, new Set<string>(), out, 0);
    return out;
  } catch {
    return [];
  }
}

function spawnEditorCommand(command: string, args: string[]): Promise<OpenEditorResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    let settled = false;
    const settle = (result: OpenEditorResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.on('error', (error) => {
      settle({ ok: false, error: error.message });
    });
    child.on('spawn', () => {
      child.unref();
      setTimeout(() => {
        settle({ ok: true });
      }, 500);
    });
    child.on('exit', (code) => {
      if (code === 0 || code === null) {
        settle({ ok: true });
      } else {
        settle({ ok: false, error: `${command} exited with code ${code}` });
      }
    });
  });
}

async function openFileInEditor(filePath: string): Promise<OpenEditorResult> {
  const targetPath = expandUserPath(filePath);
  const editor = loadEditorPreference();
  if (editor) {
    if (process.platform === 'win32') {
      return spawnEditorCommand(editor, [targetPath]);
    }
    if (process.platform === 'darwin') {
      return spawnEditorCommand('open', ['-a', editor, targetPath]);
    }
    return spawnEditorCommand(editor, [targetPath]);
  }

  if (process.platform === 'darwin') {
    return spawnEditorCommand('open', ['-t', targetPath]);
  }

  const error = await shell.openPath(targetPath);
  return error ? { ok: false, error } : { ok: true };
}

// ========== CLI model provider detection ==========

// Resolve the preferred Claude 1M model variant for a fresh built-in launch (#122).
// Claude Code exposes extended context as a model alias (e.g. sonnet[1m]), not a
// separate --context-window flag. Keep an explicit user model, custom command, and
// every resume command untouched; only enrich Posse's built-in fresh Claude preset.
function defaultClaude1mModel(): string | null {
  try {
    const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8')) as { model?: unknown };
    const model = typeof settings.model === 'string' ? settings.model.trim() : '';
    if (!model || /\[\d+(?:\.\d+)?m\]$/i.test(model)) return null;
    // Only stable Claude Code aliases are safe to extend. Full provider model IDs and
    // custom aliases may not accept the [1m] suffix, so leave them at their own default.
    return /^(sonnet|opus)$/i.test(model) ? `${model}[1m]` : null;
  } catch {
    // Missing/malformed user settings must never block terminal creation.
    return null;
  }
}

function withDefaultClaude1mContext(presetCommand: string): string {
  const model = defaultClaude1mModel();
  return presetCommand.trim() === 'claude --dangerously-skip-permissions' && model
    ? `${presetCommand} --model '${model}'`
    : presetCommand;
}

function withDefaultClaude1mEnv(agentLabel: string, providerEnv?: Record<string, string>): Record<string, string> | undefined {
  if (agentLabel.trim() !== 'claude --dangerously-skip-permissions') return providerEnv;
  const model = defaultClaude1mModel();
  if (!model || providerEnv?.ANTHROPIC_MODEL) return providerEnv;
  return { ...(providerEnv || {}), ANTHROPIC_MODEL: model };
}

// Resolve the model provider actually used from the preset command
function getCliProvider(presetCommand: string): string | null {
  const home = os.homedir();

  // Determine which CLI it is
  if (presetCommand.startsWith('claude')) {
    // Read the Claude config
    const settingsPath = path.join(home, '.claude', 'settings.json');
    try {
      if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        const env = settings.env || {};
        const baseUrl = env.ANTHROPIC_BASE_URL || '';

        // Determine the model provider from baseUrl
        if (baseUrl.includes('minimaxi')) return 'MiniMax';
        if (baseUrl.includes('deepseek')) return 'DeepSeek';
        if (baseUrl.includes('zhipu') || baseUrl.includes('bigmodel')) return 'GLM';
        if (baseUrl.includes('cloudflare')) return 'Cloudflare';
        if (baseUrl.includes('anthropic') || !baseUrl) return 'Anthropic';

        // If there is a custom baseUrl, try to extract the domain
        if (baseUrl) {
          try {
            const url = new URL(baseUrl);
            return url.hostname.replace(/^api\./, '').split('.')[0].toUpperCase();
          } catch { /* ignore */ }
        }
      }
    } catch { /* ignore */ }

    // Try reading from shell environment variables
    try {
      const rcFiles = [path.join(home, '.zshrc'), path.join(home, '.bashrc')];
      for (const rcFile of rcFiles) {
        if (!fs.existsSync(rcFile)) continue;
        const content = fs.readFileSync(rcFile, 'utf-8');
        const vars = parseShellExports(content);
        const baseUrl = vars.get('ANTHROPIC_BASE_URL') || '';
        if (baseUrl.includes('minimaxi')) return 'MiniMax';
        if (baseUrl.includes('deepseek')) return 'DeepSeek';
        if (baseUrl.includes('zhipu') || baseUrl.includes('bigmodel')) return 'GLM';
      }
    } catch { /* ignore */ }

    return 'Anthropic';
  }

  if (presetCommand.startsWith('codex')) {
    // Codex uses an OpenAI-compatible API
    return 'OpenAI';
  }

  if (presetCommand.startsWith('copilot')) {
    return 'GitHub Copilot';
  }

  if (presetCommand.startsWith('kimi')) {
    // Kimi uses the Moonshot API
    return 'Moonshot';
  }

  if (presetCommand.startsWith('gemini')) {
    return 'Google';
  }

  if (presetCommand.startsWith('opencode')) {
    // OpenCode may use various backends
    const cfgPath = path.join(home, '.config', 'opencode', 'opencode.json');
    try {
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
        const provider = cfg.provider || {};
        if (provider.anthropic) return 'Anthropic';
        if (provider.openai) return 'OpenAI';
        if (provider.google) return 'Google';
      }
    } catch { /* ignore */ }
    return 'OpenCode';
  }

  if (presetCommand.startsWith('devin')) {
    return 'Devin';
  }

  if (presetCommand.startsWith('kiro-cli')) {
    return 'Kiro';
  }

  if (presetCommand.startsWith('agent') || presetCommand.includes('cursor')) {
    // Cursor agent
    return 'Cursor';
  }

  // Default to null
  return null;
}

// Parse shell export statements
function parseShellExports(content: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^export\s+([A-Z_][A-Z0-9_]*)=["']?([^"'\n]+?)["']?\s*$/);
    if (match) {
      vars.set(match[1], match[2]);
    }
  }
  return vars;
}

let mainWindow: BrowserWindow | null = null;
let embeddedBrowserManager: EmbeddedBrowserManager | null = null;
// Local-loopback bridge the agent MCP subprocess calls to drive the embedded browser.
// Null until startBrowserOpsServer runs at launch; null also means agent browser tools
// are unavailable (no live server to hit).
let browserOpsServer: BrowserOpsServer | null = null;
// ChatGPT bridge (#121): narrow, scoped local IPC (0600 Unix socket) for the
// `posse chatgpt` CLI. Null until startChatGptBridgeService runs at launch. Shares the
// #109 browser ownership lock with the ACP agent path so the two conflict fairly.
let chatgptBridge: ChatGptBridge | null = null;
const acpOwners = new Map<string, WebContents>();

function sendToAcpOwner(channel: string, id: string, ...args: unknown[]): void {
  const owner = acpOwners.get(id);
  if (owner) {
    if (!owner.isDestroyed()) owner.send(channel, id, ...args);
    else acpOwners.delete(id);
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, id, ...args);
}

// ACP (Agent Client Protocol) manager — structured agent sessions for ACP-compatible agents
const acpManager = new AcpManager(
  (id, update) => {
    sendToAcpOwner('acp:update', id, update);
  },
  (id, info) => {
    sendToAcpOwner('acp:status', id, info);
    if (info.status === 'closed') acpOwners.delete(id);
  },
  (id, toolCallId, toolName, options) => {
    sendToAcpOwner('acp:permission', id, { toolCallId, toolName, options });
  },
  // Desktop sessions auto-allow tool permissions (mobile passes false to surface
  // permission requests to the user). Keep the historical desktop default.
  true,
  // Release the browser ownership lock when an ACP session closes (#109) so another
  // session can take over. browserOpsServer is created later in startup (it's null
  // until then), so guard the call.
  (id: string) => {
    browserOpsServer?.releaseOwner(id);
    sendToAcpOwner('acp:browser-ownership', id, null);
  },
  // #124: structured ACP attention → common delivery path. Main derives the session
  // title from safe known metadata (never from agent text) and routes through
  // sendUserNotification with the ACP renderer session id as identity.
  (id: string, kind) => {
    const info = acpManager.getSession(id);
    const title = info?.agentLabel || info?.presetCommand || 'Agent';
    const label = kind === 'task-completed' ? 'Task completed' : 'Your decision needed';
    sendUserNotification(id, label, title, id);
  },
);

// Connection registry — the seam for multi-host. Holds connections keyed by id
// (only 'local' today) and tracks the active one. Populated in setupPtyManager()
// before anything reads from it (setupPtyManager is awaited at app startup).
const connectionRegistry = new ConnectionRegistry();

// ========== Window <-> connection binding (D3: per-window host) ==========
// Each window binds to exactly ONE connection. The PRIMARY window (mainWindow) defaults
// to 'local' and behaves exactly as before. Secondary windows ("open host in new window")
// bind to a different connection so multiple hosts run in parallel.
//
// `activeConnectionId` is retained as the PRIMARY-window binding + the fallback for any
// code path that has no originating window (timers, tray, the mobile relay). Per-window
// IPC handlers resolve the calling window via BrowserWindow.fromWebContents(event.sender)
// and use that window's bound connection instead.
interface WindowBinding {
  window: BrowserWindow;
  connectionId: string;
}
const windowBindings = new Map<number /* webContents.id */, WindowBinding>();

/** The primary window's bound connection. Fallback when no event window is available. */
let activeConnectionId: string = LOCAL_CONNECTION_ID;

/** Register/update a window's bound connection. Keyed by webContents.id. */
function bindWindowConnection(window: BrowserWindow, connectionId: string): void {
  windowBindings.set(window.webContents.id, { window, connectionId });
  if (window === mainWindow) activeConnectionId = connectionId;
}

/** Remove a window's binding (on 'closed'). Never touches the connection itself. */
function unbindWindow(window: BrowserWindow): void {
  let foundId: number | undefined;
  for (const [id, binding] of windowBindings) {
    if (binding.window === window) {
      foundId = id;
      break;
    }
  }
  if (foundId !== undefined) windowBindings.delete(foundId);
}

/** The connection id bound to a given window, or the primary fallback. */
function connectionIdForWindow(window: BrowserWindow | null): string {
  if (window) {
    const binding = windowBindings.get(window.webContents.id);
    if (binding) return binding.connectionId;
  }
  return activeConnectionId;
}

/** Resolve the connection id for the window that sent an IPC event (primary fallback). */
function connectionIdForEvent(event?: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): string {
  if (event) {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) return connectionIdForWindow(window);
  }
  return activeConnectionId;
}

/**
 * The PtyBackend for a given connection id (defaults to the primary/active connection).
 * Resolves from the registry every call so it always reflects the current binding.
 */
function backendFor(connectionId: string = activeConnectionId): PtyBackend {
  return connectionRegistry.get(connectionId)?.backend ?? connectionRegistry.getActive().backend;
}

/** The PtyBackend for the window that sent an IPC event (primary fallback). */
function backendForEvent(event?: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): PtyBackend {
  return backendFor(connectionIdForEvent(event));
}

/**
 * The active connection's backend (primary fallback). Retained for the non-event code
 * paths (timers/notifications) that historically read the single global backend.
 */
function activeBackend(): PtyBackend {
  return backendFor(activeConnectionId);
}
const aiConfigManager = new AIConfigManager();
let cloudflaredManager: CloudflaredManager | null = null;
let cachedRemoteServerInfo: RemoteServerInfoWithTunnel | null = null;
let tray: Tray | null = null;
let currentAppIcon: Electron.NativeImage | undefined;

type RemoteServerInfoWithTunnel = RemoteConnectionStatus & {
  publicUrl?: string;
  tunnel?: unknown;
  tailscaleUrl?: string | null;
  tailscaleHttpUrl?: string | null;
};

type TrayState = {
  isOnline: boolean;
  lanUrl: string | null;
  publicUrl: string | null;
  port: number | null;
  connectedClients: number;
  subscribedSessions: number;
};

const trayState: TrayState = {
  isOnline: false,
  lanUrl: null,
  publicUrl: null,
  port: null,
  connectedClients: 0,
  subscribedSessions: 0,
};

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow(currentAppIcon);
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function copyRemoteUrl(): void {
  const url = trayState.publicUrl || trayState.lanUrl;
  if (url) clipboard.writeText(url);
}

function getTerminalClientUrl(): string {
  const config = loadOrCreatePtyDaemonConfig();
  return `http://127.0.0.1:${config.port}/terminal/`;
}

function createTrayIcon(): Electron.NativeImage {
  const icon = currentAppIcon || nativeImage.createEmpty();
  if (icon.isEmpty()) return icon;
  const resizedIcon = icon.resize({ width: 16, height: 16 });
  resizedIcon.setTemplateImage(process.platform === 'darwin');
  return resizedIcon;
}

function updateTray(): void {
  if (!tray) return;
  const statusText = trayState.isOnline ? 'Online' : 'Starting';
  const clientText = `${trayState.connectedClients} remote client${trayState.connectedClients === 1 ? '' : 's'}`;
  const title = trayState.isOnline
    ? `Posse ${trayState.connectedClients > 0 ? trayState.connectedClients : '●'}`
    : 'Posse …';
  tray.setTitle(title);
  tray.setToolTip(`Posse Remote: ${statusText}${trayState.lanUrl ? `\n${trayState.lanUrl}` : ''}\n${clientText}`);

  const url = trayState.publicUrl || trayState.lanUrl;
  const menu = Menu.buildFromTemplate([
    { label: `Remote: ${statusText}`, enabled: false },
    { label: `Clients: ${trayState.connectedClients}`, enabled: false },
    { label: `Subscribed sessions: ${trayState.subscribedSessions}`, enabled: false },
    { label: trayState.lanUrl ? `LAN: ${trayState.lanUrl}` : 'LAN: starting…', enabled: false },
    ...(trayState.publicUrl ? [{ label: `Public: ${trayState.publicUrl}`, enabled: false }] : []),
    { type: 'separator' },
    { label: 'Open Posse', click: showMainWindow },
    { label: 'Open Terminal Client', click: () => { shell.openExternal(getTerminalClientUrl()); } },
    { label: 'Copy Remote URL', enabled: Boolean(url), click: copyRemoteUrl },
    { label: 'Open Remote URL', enabled: Boolean(url), click: () => { if (url) shell.openExternal(url); } },
    { type: 'separator' },
    { label: 'Quit Posse', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

function createTray(): void {
  if (tray) return;
  tray = new Tray(createTrayIcon());
  tray.on('click', showMainWindow);
  updateTray();
}

function updateRemoteTrayStatus(status: RemoteConnectionStatus): void {
  trayState.isOnline = true;
  trayState.lanUrl = status.lanUrl;
  trayState.port = status.port;
  trayState.connectedClients = status.connectedClients;
  trayState.subscribedSessions = status.subscribedSessions;
  updateTray();
}

function loadAppIcon(): Electron.NativeImage | undefined {
  // macOS uses .icns when packaged, .png in dev mode
  const candidates = [
    path.join(__dirname, '../../build/icon.png'),
    path.join(__dirname, '../../build/icon.icns'),
    path.join(app.getAppPath(), 'build', 'icon.png'),
    path.join(app.getAppPath(), 'build', 'icon.icns'),
  ];
  for (const iconPath of candidates) {
    try {
      if (!fs.existsSync(iconPath)) continue;
      const icon = nativeImage.createFromPath(iconPath);
      if (!icon.isEmpty()) return icon;
    } catch { /* next */ }
  }
  return undefined;
}

/**
 * Create a window bound to `connectionId` (defaults to 'local'). The FIRST window created becomes
 * the primary (`mainWindow`); subsequent windows are secondary and bind to their own connection.
 * Returns the window so callers ("open host in new window") can act on it.
 */
function createWindow(appIcon?: Electron.NativeImage, connectionId: string = LOCAL_CONNECTION_ID): BrowserWindow {
  const isPrimary = mainWindow === null;
  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    title: 'Posse',
    icon: appIcon,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      nodeIntegrationInSubFrames: false,
    },
  });
  const windowWebContentsId = win.webContents.id;
  // Returning to an already selected session acknowledges any attention that arrived
  // while Posse was unfocused, so the Dock dot clears without requiring a tab switch.
  win.on('focus', () => {
    acknowledgeSessionAttention(windowSelectedSessions.get(windowWebContentsId) || null);
  });

  if (isPrimary) mainWindow = win;

  // Register the window <-> connection binding BEFORE loading so connection-scoped events route
  // correctly from first paint.
  bindWindowConnection(win, connectionId);

  win.maximize();

  let initialNavigationComplete = false;
  win.webContents.once('did-finish-load', () => {
    initialNavigationComplete = true;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => {
    if (initialNavigationComplete) event.preventDefault();
  });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));

  win.webContents.on('before-input-event', (event, input) => {
    if ((input.meta || input.control) && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      win.webContents.send('app:close-current-session');
    }
    // Block Cmd+R / Ctrl+R refresh ONLY inside Posse's own window. Using a
    // window-scoped before-input-event (not globalShortcut.register, which would
    // register an OS-level hotkey and swallow Cmd+R for every other app too).
    if ((input.meta || input.control) && input.key.toLowerCase() === 'r') {
      event.preventDefault();
    }
  });

  win.on('closed', () => {
    // Closing a window NEVER kills its connection (remote daemons keep running 24/7). Just drop
    // the binding so its frames stop routing here.
    revokeProjectPreviewRoots(windowWebContentsId);
    embeddedBrowserManager?.destroyFor(win);
    // #124: drop this window's selected-session tracking so it can't suppress alerts
    // for a session the user is no longer viewing.
    clearSelectedSessionForWindow(windowWebContentsId);
    unbindWindow(win);
    if (win === mainWindow) {
      mainWindow = null;
      // Promote another open window (if any) to primary so non-window code paths keep a target.
      const next = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
      if (next) {
        mainWindow = next;
        activeConnectionId = connectionIdForWindow(next);
      }
    }
  });

  return win;
}

function sendToWindow(window: BrowserWindow, channel: string, ...args: unknown[]): void {
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    try {
      window.webContents.send(channel, ...args);
    } catch {
      // render frame disposed during GPU crash/restart
    }
  }
}

/**
 * Broadcast an app-wide (non-connection-scoped) event to EVERY open window — theme changes,
 * closed-session lists, chat deltas, etc. The primary window always receives these.
 */
function safeSend(channel: string, ...args: unknown[]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    sendToWindow(win, channel, ...args);
  }
}

/**
 * Route a CONNECTION-SCOPED event (pty:data / title / exit / remote-created / auto-switch)
 * ONLY to the window(s) bound to that connection. This is the multi-window crux: each
 * connection's pty output reaches only its own window(s), so `term-N` ids never collide
 * across windows. Falls back to the primary window when no window is bound to the connection
 * yet (e.g. the local connection before any secondary window exists — preserves today's
 * single-window behavior).
 */
function sendToConnection(connectionId: string, channel: string, ...args: unknown[]): void {
  let delivered = false;
  for (const { window, connectionId: boundId } of windowBindings.values()) {
    if (boundId === connectionId) {
      sendToWindow(window, channel, ...args);
      delivered = true;
    }
  }
  // Safety net: if no window is bound (binding not yet registered, e.g. during early startup
  // before the primary window's binding lands), deliver to the primary window when it is the
  // active connection. Keeps the single-window path identical to before.
  if (!delivered && connectionId === activeConnectionId && mainWindow) {
    sendToWindow(mainWindow, channel, ...args);
  }
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '');
}

function appleScriptQuote(text: string): string {
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ')}"`;
}

function sendIMessageNotification(message: string): void {
  if (process.platform !== 'darwin' || !IMESSAGE_TARGET) return;
  const scriptLines = [
    'tell application "Messages"',
    `set targetService to 1st service whose service type = ${IMESSAGE_SERVICE}`,
    `set targetBuddy to buddy ${appleScriptQuote(IMESSAGE_TARGET)} of targetService`,
    `send ${appleScriptQuote(message)} to targetBuddy`,
    'end tell',
  ];
  const args = scriptLines.flatMap((line) => ['-e', line]);
  const p = spawn('osascript', args, { stdio: 'ignore', detached: true });
  p.on('error', () => { /* ignore */ });
  p.unref();
}

// #124: single delivery path. Push + iMessage ALWAYS run (foreground suppression
// never blocks remote delivery). The native desktop notification + its OS-controlled
// sound are suppressed ONLY when a focused Posse window is currently displaying the
// affected live session. `sessionIdentity` is the connection-scoped PTY key or the
// ACP renderer session id; when omitted, native delivery always fires (no way to
// suppress for an unknown session).
function sendUserNotification(
  id: string,
  title: string,
  body: string,
  sessionIdentity?: string,
  trackDockAttention = true,
): void {
  // Remote channels are never affected by local preference or foreground suppression.
  sendRemotePush(title, body, id);
  sendIMessageNotification(`[Posse] ${title}：${body}`);

  // A focused window already showing this session has acknowledged the attention: do
  // not make local noise or a new Dock dot. Background sessions get both cues.
  if (sessionIdentity && focusedWindowShowsSession(sessionIdentity)) return;
  if (trackDockAttention) markSessionAttention(sessionIdentity);

  // #124 Settings policy gates local Electron notification + its one OS-managed sound
  // only. The Dock dot remains as an in-app attention cue when alerts are disabled.
  if (!loadDesktopAlertsPolicy().desktopAlertsEnabled) return;
  sendDesktopNotification(title, body);
}

function maybeNotifyAttention(id: string, data: string, connectionId: string = activeConnectionId): void {
  const now = Date.now();
  const lastNotify = sessionLastNotifyAt.get(id) || 0;
  if (now - lastNotify < NOTIFY_COOLDOWN_MS) return;

  const plain = stripAnsi(data);
  if (!plain) return;

  const tail = ((sessionOutputTail.get(id) || '') + plain).slice(-1200);
  sessionOutputTail.set(id, tail);

  const promptLike = /(?:^|\n)\s*(?:[$#>❯›▷➜]|(?:\[[^\]]+\]))\s*$/.test(tail);
  const cliWorking = /\w+…\s*\(/.test(tail);
  const hasPrompt = promptLike && !cliWorking;
  const needDecision = /(是否|请选择|请确认|需要你|输入\s*(?:y|n|yes|no)|\[(?:y\/n|yes\/no)\]|continue\?|press enter|按回车|确认继续)/i.test(tail);
  const taskDone = /(任务已完成|已完成|完成了|done\b|completed\b|finished\b|all set\b|success(?:fully)?\b)/i.test(tail);
  const lastInputAt = sessionLastInputAt.get(id) || 0;
  const waitedLongEnough = now - lastInputAt >= WAITING_INPUT_DELAY_MS;

  const session = backendFor(connectionId).getSession(id);
  const title = session?.title || session?.presetCommand || 'Terminal';
  // #124: PTY identity is connection-scoped so two remote hosts' `term-1` never collide.
  const ptyIdentity = connectionSessionKey(connectionId, id);

  if (hasPrompt && needDecision) {
    sendUserNotification(id, 'Your decision needed', title, ptyIdentity);
    sessionLastNotifyAt.set(id, now);
    sessionArmedForNotify.delete(id);
    return;
  }

  if (!sessionArmedForNotify.has(id) || !hasPrompt || !waitedLongEnough) return;

  if (taskDone) {
    sendUserNotification(id, 'Task completed', title, ptyIdentity);
  } else {
    sendUserNotification(id, 'Session waiting for input', title, ptyIdentity);
  }
  sessionLastNotifyAt.set(id, now);
  sessionArmedForNotify.delete(id);
}

/**
 * Build the PtyBackendEvents for a given connection. Each renderer-bound callback routes via
 * `sendToConnection(connId, ...)`, so a connection's `pty:data` / title / exit
 * frames reach ONLY the window(s) bound to THAT connection. Multiple windows can therefore view
 * different hosts in parallel: each window's renderer only ever receives its own connection's
 * events, so local + remote `term-N` ids never interleave or collide in the UI. A connection
 * with no bound window (a 24/7 remote nobody is viewing) keeps running but its frames fall on the
 * floor (sendToConnection finds no target) — reopening a window bound to it resurfaces it.
 * `onRawData` (mobile push) mirrors only the LOCAL backend regardless of which host any desktop
 * window is viewing.
 */
function buildConnectionEvents(connId: string): import('./pty-backend').PtyBackendEvents {
  return {
    onData: (id, data) => {
      sendToConnection(connId, 'pty:data', id, data);
      maybeNotifyAttention(id, data, connId);
    },
    onRawData: (id, data) => {
      // The mobile relay mirrors the LOCAL backend's raw output regardless of the desktop's
      // active connection. Remote connections have no separate relay, so only push for local.
      if (connId === LOCAL_CONNECTION_ID) pushRawDataToRemote(id, data);
    },
    onTitleUpdate: (id, title) => {
      sendToConnection(connId, 'pty:title-update', id, title);
    },
    onExit: (id, exitedSession) => {
      const deletionKey = connectionSessionKey(connId, id);
      // Save sessions that have a resume ID to the closed list
      const session = exitedSession || backendFor(connId).getSession(id);
      if (session?.resumeId && !sessionUserDeleted.has(deletionKey)) {
        addClosedSession({
          title: session.title,
          cwd: session.cwd,
          presetCommand: session.presetCommand,
          resumeId: session.resumeId,
          resumeCommand: session.resumeCommand || '',
        });
      }

      // Do not notify for sessions the user closed deliberately
      if (!sessionUserClosed.has(id)) {
        const title = session?.title || 'Terminal';
        // An exited session has no live row to open/acknowledge, so retain the existing
        // notification but do not leave a permanent Dock-attention dot for it.
        sendUserNotification(id, 'Session ended', title, deletionKey, false);
      }
      sessionUserClosed.delete(id);
      sessionUserDeleted.delete(deletionKey);
      sessionOutputTail.delete(id);
      sessionLastInputAt.delete(id);
      sessionArmedForNotify.delete(id);
      sessionLastNotifyAt.delete(id);

      sendToConnection(connId, 'pty:exit', id);
    },
    onPasteInput: (id, _cwd) => {
      sessionLastInputAt.set(id, Date.now());
      sessionArmedForNotify.add(id);
    },
  };
}

async function setupPtyManager(): Promise<void> {
  const localBackend = await PtyDaemonClient.connect(buildConnectionEvents(LOCAL_CONNECTION_ID));

  // Register the local connection and make it active. Remote connections are added on
  // demand by addRemoteConnection() (the connections:add IPC).
  connectionRegistry.register({
    id: LOCAL_CONNECTION_ID,
    label: 'Local',
    kind: 'local',
    backend: localBackend,
  });
  connectionRegistry.setActive(LOCAL_CONNECTION_ID);
  activeConnectionId = LOCAL_CONNECTION_ID;
}

/** Stable connection id for a remote host derived from its base URL. */
function remoteConnectionId(baseUrl: string): string {
  const host = baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/[^a-zA-Z0-9.:_-]/g, '_');
  return `remote:${host}`;
}

/**
 * Connect to a remote Posse backend and register it as a connection. The remote keeps running
 * 24/7 independent of this client; this only attaches a viewer. Returns the new connection id.
 */
async function addRemoteConnection(opts: { label: string; baseUrl: string; token: string; sshHost?: string }): Promise<{ id: string; label: string }> {
  const baseUrl = String(opts.baseUrl || '').trim().replace(/\/+$/, '');
  const token = String(opts.token || '').trim();
  if (!baseUrl) throw new Error('Base URL is required');
  if (!token) throw new Error('Token is required');
  const id = remoteConnectionId(baseUrl);
  // If this host is already registered, dispose the old client and replace it (re-pair).
  const existing = connectionRegistry.get(id);
  if (existing && existing.kind === 'remote') {
    try { (existing.backend as RemoteServerBackend).dispose?.(); } catch { /* ignore */ }
    connectionRegistry.unregister(id);
  }
  const label = String(opts.label || '').trim() || baseUrl.replace(/^https?:\/\//, '');
  const backend = await RemoteServerBackend.connect({ baseUrl, token, events: buildConnectionEvents(id) });
  connectionRegistry.register({ id, label, kind: 'remote', backend, sshHost: opts.sshHost });
  return { id, label };
}

/**
 * Bind a window to a connection (the in-window host switch). Rebinds the given window — or the
 * primary window when none is supplied (the historical "set active" path / non-window callers).
 * Tells that window's renderer to refresh its navigator/file tree. Only the rebound window is
 * notified, so other windows keep viewing their own hosts.
 */
function bindConnectionToWindow(id: string, window: BrowserWindow | null): void {
  // Keep the registry's "active" pointer following the primary window for the non-window code
  // paths (mobile relay / timers) that still read connectionRegistry / activeConnectionId.
  const target = window ?? mainWindow;
  if (target) {
    bindWindowConnection(target, id);
    if (target === mainWindow) connectionRegistry.setActive(id);
    sendToWindow(target, 'connection:changed', id);
  } else {
    // No window at all (shouldn't happen post-startup) — just track the active pointer.
    connectionRegistry.setActive(id);
    activeConnectionId = id;
  }
}

/** Remove a remote connection (never 'local'); disposes its client + ssh -L tunnel. The remote keeps running. */
function removeConnection(id: string): void {
  if (id === LOCAL_CONNECTION_ID) return;
  const removed = connectionRegistry.unregister(id);
  if (removed) {
    try { (removed.backend as RemoteServerBackend).dispose?.(); } catch { /* ignore */ }
    stopSshTunnel(id);
  }
  // Any window still bound to the removed connection falls back to local and is told to refresh.
  for (const binding of windowBindings.values()) {
    if (binding.connectionId === id) {
      bindWindowConnection(binding.window, LOCAL_CONNECTION_ID);
      sendToWindow(binding.window, 'connection:changed', LOCAL_CONNECTION_ID);
    }
  }
  // unregister() falls registry active back to local when needed; keep the global in sync.
  const active = connectionRegistry.getActiveId() ?? LOCAL_CONNECTION_ID;
  activeConnectionId = active;
}

/**
 * Open a NEW window bound to the given connection. The window's renderer resolves its session
 * list / file tree from that connection via the per-window backend resolution. The remote keeps
 * running 24/7 independent of this window.
 */
function openWindowWithConnection(connectionId: string): BrowserWindow {
  const win = createWindow(currentAppIcon, connectionId);
  return win;
}


// ============================================================
// Projects-first discovery (Stage 1 backend for projects:list)
// Scan every AI-CLI session store, bucket by absolute project cwd.
// Every scanner is wrapped so one bad agent never breaks the list.
// ============================================================

type ProjectsAgentId = 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';

type ProjectSession = {
  id: string;
  title: string;
  mtimeMs: number;
  resumeCommand: string;
  // Routing info for archive/delete actions (added so the renderer + delete IPC can
  // locate each session's backing store). `sourcePath` is the agent's own session file
  // (Claude/Codex/Kiro jsonl/json) or '' for sqlite-backed agents (Copilot).
  agent: ProjectsAgentId;
  sourcePath: string;
  archived?: boolean;
  // Actual checkout cwd used for resume/file/Git operations. ProjectEntry.path is grouping-only.
  cwd?: string;
  parentSessionId?: string;
  subagentRole?: string;
  subagentPath?: string;
  completed?: boolean;
  children?: ProjectSession[];
};

// Internal flat record before bucketing
type DiscoveredSession = ProjectSession & {
  cwd: string; // absolute project folder (may be '' / '/' when unknown)
  // Provider-internal repository identity used only for safe stale-path grouping.
  repository?: string;
};

type ProjectEntry = {
  path: string;
  name: string;
  aliases: string[];
  agents: Array<{ agent: ProjectsAgentId; sessions: ProjectSession[] }>;
  lastActiveMs: number;
  /** True when the project folder does not exist on disk (deleted, moved or unmounted). Display-only; never auto-removed. */
  missing: boolean;
  /** True when presence could not be determined (timeout/IO error, e.g. hung mount). Shown as unreachable, not missing. */
  presenceUnknown?: boolean;
};

type ProjectsListResponse = {
  projects: ProjectEntry[];
  /** Backend-confirmed stale persisted paths; these are not project rows. */
  staleProjectPaths: string[];
};

const PROJECTS_MAX_SESSIONS_PER_AGENT = 50;


// Build one Claude DiscoveredSession from a jsonl file. Shared by the global
// discovery pass and the per-folder fill-in pass so both resolve titles/cwd the
// same way. `forceCwd`, when set, buckets the session under that folder regardless
// of the in-file cwd (used by the per-folder pass to bucket under the tracked folder).
function buildClaudeSessionFromFile(
  full: string,
  uuid: string,
  mtimeMs: number,
  size: number,
  forceCwd?: string,
): DiscoveredSession | null {
  try {
    // Head read: recover real cwd + first-real-user-message fallback (titles handled below).
    // Read by LINES, not bytes: a single huge sidecar record (e.g. a SessionStart hook injecting
    // a 56KB `attachment`) is just ONE line, so a byte-bounded head (`readHead`'s 64KB) could be
    // fully consumed by it and push the first real user/assistant message past the window —
    // dropping the whole session. A line-bounded window reaches the real messages regardless.
    const head = readHeadLines(full, 200);
    const lines = head.split('\n');
    let cwd = '';
    let firstUserTitle = '';
    let renameTitle = '';
    let hasConversation = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: { type?: string; cwd?: string; message?: { content?: unknown } };
      try { obj = JSON.parse(trimmed); } catch { continue; }
      if (!cwd && typeof obj.cwd === 'string' && obj.cwd) cwd = obj.cwd;
      // A real transcript carries user/assistant messages. Files that hold only Claude Code's
      // sidecar records (type:"bridge-session", "queue-operation", "mode", "permission-mode",
      // "last-prompt", …) are not resumable sessions; without this they show as phantom
      // "id 不存在" rows under a folder. `attachment` records (pasted image / hook output) ONLY
      // exist inside real conversations, so they count as conversation evidence too — this is a
      // belt-and-suspenders so a session whose head holds only a big attachment isn't dropped.
      if (obj.type === 'user' || obj.type === 'assistant' || obj.type === 'attachment') hasConversation = true;
      // Legacy rename marker (low-priority fallback). Match the RAW text; last rename wins.
      if (obj.type === 'user' && typeof obj.message?.content === 'string') {
        const r = extractRenameTitle(obj.message.content);
        if (r) renameTitle = r;
      }
      // First REAL user prompt: skip the injected "Caveat:" system preamble, empty/tag-only
      // messages, and continuation meta. Take the first one that survives the filter.
      if (!firstUserTitle && obj.type === 'user' && typeof obj.message?.content === 'string') {
        const cleaned = cleanSessionTitle(obj.message.content);
        if (isRealUserPrompt(cleaned)) firstUserTitle = cleaned;
      }
    }
    // Skip non-conversation stub files (no user/assistant message anywhere in the head).
    if (!hasConversation) return null;
    // Title-type lines (customTitle/agentName/aiTitle) can appear far into the file, beyond
    // the head window. Scan the whole file (or tail for huge files) to recover them.
    const title = getCachedClaudeTitle(full, mtimeMs, size, () => {
      const titleFields = findClaudeTitleFields(full, size);
      return resolveClaudeTitle(titleFields, firstUserTitle, renameTitle, uuid);
    });
    const resolvedCwd = forceCwd !== undefined ? forceCwd : (cwd ? path.resolve(cwd) : '');
    return {
      agent: 'claude',
      cwd: resolvedCwd,
      id: uuid,
      title,
      mtimeMs,
      resumeCommand: `claude --resume ${uuid}`,
      sourcePath: full,
    };
  } catch {
    return null;
  }
}

// Scan ONE folder's Claude project dir directly (~/.claude/projects/<encoded>/*.jsonl),
// newest first, up to `limit`. Used by the per-folder fill-in pass so a tracked folder's
// sessions appear even when they're older than the global newest-300 cap.
function scanClaudeSessionsForFolder(abs: string, limit: number): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  try {
    const encoded = abs.replace(/[^a-zA-Z0-9]/g, '-');
    const dir = path.join(os.homedir(), '.claude', 'projects', encoded);
    if (!fs.existsSync(dir)) return [];
    const files: Array<{ full: string; uuid: string; mtimeMs: number; size: number }> = [];
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        files.push({ full, uuid: name.replace(/\.jsonl$/, ''), mtimeMs: st.mtimeMs, size: st.size });
      } catch { /* skip */ }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const f of files.slice(0, limit)) {
      const s = buildClaudeSessionFromFile(f.full, f.uuid, f.mtimeMs, f.size, abs);
      if (s) out.push(s);
    }
  } catch { /* never throw */ }
  return out;
}

// --- Claude: ~/.claude/projects/<enc>/<uuid>.jsonl ; real cwd from in-file `cwd` ---
function discoverClaudeSessions(): DiscoveredSession[] {
  const MAX_FILES = 300;
  const out: DiscoveredSession[] = [];
  try {
    const root = path.join(os.homedir(), '.claude', 'projects');
    if (!fs.existsSync(root)) return [];

    // Gather all jsonl files across all project dirs, newest first.
    const files: Array<{ full: string; uuid: string; mtimeMs: number; size: number }> = [];
    let projectDirs: string[];
    try { projectDirs = fs.readdirSync(root); } catch { return []; }
    for (const sub of projectDirs) {
      const dir = path.join(root, sub);
      let names: string[];
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
        names = fs.readdirSync(dir);
      } catch { continue; }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue;
        const full = path.join(dir, name);
        try {
          const st = fs.statSync(full);
          if (!st.isFile()) continue;
          files.push({ full, uuid: name.replace(/\.jsonl$/, ''), mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* skip */ }
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const f of files.slice(0, MAX_FILES)) {
      const s = buildClaudeSessionFromFile(f.full, f.uuid, f.mtimeMs, f.size);
      if (s) out.push(s);
    }
  } catch { /* never throw */ }
  return out;
}

// --- Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl ; cwd from line 1 ---
function discoverCodexSessions(): DiscoveredSession[] {
  const MAX_FILES = 300;
  const out: DiscoveredSession[] = [];
  try {
    const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
    if (!fs.existsSync(sessionsRoot)) return [];

    // Title index: id -> thread_name (last line wins)
    const titleMap = new Map<string, string>();
    try {
      const indexPath = path.join(os.homedir(), '.codex', 'session_index.jsonl');
      if (fs.existsSync(indexPath)) {
        const content = fs.readFileSync(indexPath, 'utf-8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const obj = JSON.parse(trimmed) as { id?: string; thread_name?: string };
            if (obj.id && typeof obj.thread_name === 'string') titleMap.set(obj.id, obj.thread_name);
          } catch { /* skip */ }
        }
      }
    } catch { /* ignore */ }

    const listDirDesc = (dir: string): string[] => {
      try {
        return fs.readdirSync(dir)
          .filter((n) => /^\d+$/.test(n))
          .sort((a, b) => Number(b) - Number(a));
      } catch { return []; }
    };

    // Collect newest files first by walking date dirs descending. Only scan the
    // active sessions tree (NOT the ~76k archived_sessions tree).
    const files: Array<{ full: string; mtimeMs: number }> = [];
    let walked = 0;
    const WALK_CAP = 1500; // bound the readdir/stat work
    outer:
    for (const year of listDirDesc(sessionsRoot)) {
      const yearDir = path.join(sessionsRoot, year);
      for (const month of listDirDesc(yearDir)) {
        const monthDir = path.join(yearDir, month);
        for (const day of listDirDesc(monthDir)) {
          const dayDir = path.join(monthDir, day);
          let names: string[];
          try { names = fs.readdirSync(dayDir); } catch { continue; }
          for (const name of names) {
            if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) continue;
            if (walked >= WALK_CAP) break outer;
            walked++;
            const full = path.join(dayDir, name);
            try {
              const st = fs.statSync(full);
              if (st.isFile()) files.push({ full, mtimeMs: st.mtimeMs });
            } catch { /* skip */ }
          }
          if (files.length >= MAX_FILES) break outer; // dirs are date-descending, enough collected
        }
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    // The Codex session_meta first line embeds the full system prompt and can be
    // >20KB, so a bounded JSON.parse of the line fails. Extract the uuid from the
    // filename and the cwd via regex over a generous head read instead.
    const uuidRe = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
    for (const f of files.slice(0, MAX_FILES)) {
      try {
        const base = path.basename(f.full);
        const idMatch = base.match(uuidRe);
        if (!idMatch) continue;
        const id = idMatch[1];
        const head = readFirstLine(f.full, 64 * 1024);
        // cwd appears in payload before the giant base_instructions block.
        const cwdMatch = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        const cwdRaw = cwdMatch ? cwdMatch[1].replace(/\\(.)/g, '$1') : '';
        const rawTn = titleMap.get(id);
        let codexTitle: string;
        if (rawTn && !codexTitleIsDefault(rawTn, id)) {
          codexTitle = rawTn;                 // real thread_name wins
        } else {
          codexTitle = codexFirstUserPrompt(f.full);   // skips probes; '' if probe-only/empty
          if (!codexTitle) continue;          // filter out detection-probe / empty sessions
        }
        out.push({
          agent: 'codex',
          cwd: cwdRaw ? path.resolve(cwdRaw) : '',
          id,
          title: codexTitle,
          mtimeMs: f.mtimeMs,
          resumeCommand: `codex resume ${id}`,
          sourcePath: f.full,
          ...extractCodexSubagentMetadata(head),
          completed: codexSessionIsCompleted(f.full),
        });
      } catch { /* skip */ }
    }
  } catch { /* never throw */ }
  return out;
}

// --- Kiro: ~/.kiro/sessions/cli/<uuid>.json sidecar (cwd/title/timestamps) ---
function discoverKiroSessions(): DiscoveredSession[] {
  const MAX_FILES = 300;
  const out: DiscoveredSession[] = [];
  try {
    const dir = path.join(os.homedir(), '.kiro', 'sessions', 'cli');
    if (!fs.existsSync(dir)) return [];

    const files: Array<{ full: string; uuid: string; mtimeMs: number }> = [];
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return []; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile()) files.push({ full, uuid: name.replace(/\.json$/, ''), mtimeMs: st.mtimeMs });
      } catch { /* skip */ }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const f of files.slice(0, MAX_FILES)) {
      try {
        const content = fs.readFileSync(f.full, 'utf-8');
        const obj = JSON.parse(content) as {
          session_id?: string;
          cwd?: string;
          title?: string;
          updated_at?: string;
        };
        const id = String(obj.session_id || f.uuid);
        const cwdRaw = String(obj.cwd || '');
        const title = (typeof obj.title === 'string' && obj.title.trim())
          ? obj.title.trim().slice(0, 60)
          : id;
        out.push({
          agent: 'kiro',
          cwd: cwdRaw ? path.resolve(cwdRaw) : '',
          id,
          title,
          mtimeMs: f.mtimeMs,
          resumeCommand: `kiro-cli chat --resume-id ${id}`,
          sourcePath: f.full,
        });
      } catch { /* skip */ }
    }
  } catch { /* never throw */ }
  return out;
}

// --- Copilot: ~/.copilot/session-store.db (sqlite). Best-effort, cwd unreliable. ---
function discoverCopilotSessions(): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  try {
    const dbPath = path.join(os.homedir(), '.copilot', 'session-store.db');
    if (!fs.existsSync(dbPath)) return [];

    // Try node's built-in sqlite first (Node >= 22.5 with --experimental-sqlite),
    // fall back to shelling out to the `sqlite3` binary if present.
    type Row = { id?: string; cwd?: string; repository?: string; summary?: string; updated_at?: string };
    let rows: Row[] = [];

    let usedNode = false;
    try {
      // node:sqlite is experimental and may be absent; guard the require.
      const sqlite = require('node:sqlite') as {
        DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => {
          prepare: (sql: string) => { all: () => unknown[] };
          close: () => void;
        };
      };
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          try {
            rows = db.prepare(
              'SELECT id, cwd, repository, summary, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100'
            ).all() as Row[];
          } catch {
            // Older Copilot schemas did not expose repository identity.
            rows = db.prepare(
              'SELECT id, cwd, summary, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100'
            ).all() as Row[];
          }
          usedNode = true;
        } finally {
          db.close();
        }
      }
    } catch { /* node:sqlite unavailable -> fall through */ }

    if (!usedNode) {
      try {
        const { execFileSync } = require('child_process') as typeof import('child_process');
        let raw: string;
        try {
          raw = execFileSync(
            'sqlite3',
            ['-json', dbPath, 'SELECT id, cwd, repository, summary, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100;'],
            { encoding: 'utf-8', timeout: 5000 }
          );
        } catch {
          raw = execFileSync(
            'sqlite3',
            ['-json', dbPath, 'SELECT id, cwd, summary, updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100;'],
            { encoding: 'utf-8', timeout: 5000 }
          );
        }
        const parsed = JSON.parse(raw || '[]') as Row[];
        if (Array.isArray(parsed)) rows = parsed;
      } catch { /* sqlite3 binary missing / query failed -> degrade to empty */ }
    }

    for (const r of rows) {
      const id = String(r.id || '');
      if (!id) continue;
      const cwdRaw = String(r.cwd || '');
      // cwd often '/' or a synthetic ~/.copilot/chats path -> treat as unknown.
      const isRealFolder = cwdRaw && cwdRaw !== '/' && !cwdRaw.startsWith(path.join(os.homedir(), '.copilot'));
      const mtimeMs = r.updated_at ? Date.parse(r.updated_at) || 0 : 0;
      const title = (typeof r.summary === 'string' && r.summary.trim())
        ? r.summary.trim().slice(0, 60)
        : id;
      out.push({
        agent: 'copilot',
        cwd: isRealFolder ? path.resolve(cwdRaw) : '',
        id,
        title,
        mtimeMs,
        resumeCommand: `copilot --allow-all --autopilot --resume ${id}`,
        sourcePath: '', // sqlite-backed: delete routes by id, not a file path
        repository: typeof r.repository === 'string' ? r.repository.trim() : '',
      });
    }
  } catch { /* never throw - Copilot is best-effort */ }
  return out;
}

// --- Copilot Desktop workspace map: ~/.copilot/data.db ---
// Best-effort map from worktree-backed workspace cwd -> canonical repo root (main_repo_path).
// Session repository identity is used only when exactly one registered project matches.
function discoverCopilotWorktreeProjectMap(
  copilotSessions: DiscoveredSession[],
): Map<string, ExplicitProjectPathMapping> {
  const mapping = new Map<string, ExplicitProjectPathMapping>();
  try {
    const dbPath = path.join(os.homedir(), '.copilot', 'data.db');
    if (!fs.existsSync(dbPath)) return mapping;

    type Row = Record<string, unknown>;
    const rows: Row[] = [];
    const projectRows: Row[] = [];
    const collectionRows: Row[] = [];

    const pushRows = (incoming: unknown): void => {
      if (!Array.isArray(incoming)) return;
      for (const row of incoming) {
        if (row && typeof row === 'object') rows.push(row as Row);
      }
    };
    const pushProjectRows = (incoming: unknown): void => {
      if (!Array.isArray(incoming)) return;
      for (const row of incoming) {
        if (row && typeof row === 'object') projectRows.push(row as Row);
      }
    };
    const pushCollectionRows = (incoming: unknown): void => {
      if (!Array.isArray(incoming)) return;
      for (const row of incoming) {
        if (row && typeof row === 'object') collectionRows.push(row as Row);
      }
    };

    // Try node:sqlite first.
    let usedNode = false;
    try {
      const sqlite = require('node:sqlite') as {
        DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => {
          prepare: (sql: string) => { all: () => unknown[] };
          close: () => void;
        };
      };
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const queries = [
            // Workspace path directly joined to project main repo path.
            `SELECT w.path AS workspace_path, p.main_repo_path AS main_repo_path
             FROM workspaces w
             JOIN projects p ON p.id = w.project_id
             WHERE w.path IS NOT NULL AND p.main_repo_path IS NOT NULL`,
            // Some installs model worktree path in a separate table.
            `SELECT wt.path AS worktree_path, p.main_repo_path AS main_repo_path
             FROM worktrees wt
             JOIN workspaces w ON w.id = wt.workspace_id
             JOIN projects p ON p.id = w.project_id
             WHERE wt.path IS NOT NULL AND p.main_repo_path IS NOT NULL`,
            // Current Copilot CLI schema: worktrees points directly at projects.
            `SELECT wt.path AS worktree_path, p.main_repo_path AS main_repo_path
             FROM worktrees wt
             JOIN projects p ON p.id = wt.project_id
             WHERE wt.path IS NOT NULL AND p.main_repo_path IS NOT NULL`,
            // Durable checkout binding retained after a worktree row is removed.
            `SELECT checkout_path AS worktree_path, repo_path AS main_repo_path
             FROM workspace_checkout_bindings
             WHERE checkout_path IS NOT NULL AND repo_path IS NOT NULL`,
          ];
          for (const q of queries) {
            try { pushRows(db.prepare(q).all()); } catch { /* schema drift -> try next */ }
          }
          try {
            pushProjectRows(db.prepare(
              `SELECT main_repo_path, github_owner, github_repo
               FROM projects
               WHERE main_repo_path IS NOT NULL
                 AND github_owner IS NOT NULL
                 AND github_repo IS NOT NULL`
            ).all());
          } catch { /* schema drift -> repository fallback unavailable */ }
          try {
            pushCollectionRows(db.prepare(
              `SELECT w.id AS workspace_id, p.container_kind, p.main_repo_path,
                      b.checkout_path
               FROM workspaces w
               JOIN projects p ON p.id = w.project_id
               JOIN workspace_checkout_bindings b ON b.workspace_id = w.id
               WHERE p.container_kind = 'collection'
                 AND p.main_repo_path IS NOT NULL
                 AND b.checkout_path IS NOT NULL`
            ).all());
          } catch { /* schema drift -> collection fallback unavailable */ }
          usedNode = true;
        } finally {
          db.close();
        }
      }
    } catch { /* node:sqlite unavailable -> fall through */ }

    // Fallback to sqlite3 binary if present.
    if (!usedNode) {
      try {
        const { execFileSync } = require('child_process') as typeof import('child_process');
        const queries = [
          `SELECT w.path AS workspace_path, p.main_repo_path AS main_repo_path
           FROM workspaces w
           JOIN projects p ON p.id = w.project_id
           WHERE w.path IS NOT NULL AND p.main_repo_path IS NOT NULL;`,
          `SELECT wt.path AS worktree_path, p.main_repo_path AS main_repo_path
           FROM worktrees wt
           JOIN workspaces w ON w.id = wt.workspace_id
           JOIN projects p ON p.id = w.project_id
           WHERE wt.path IS NOT NULL AND p.main_repo_path IS NOT NULL;`,
          `SELECT wt.path AS worktree_path, p.main_repo_path AS main_repo_path
           FROM worktrees wt
           JOIN projects p ON p.id = wt.project_id
           WHERE wt.path IS NOT NULL AND p.main_repo_path IS NOT NULL;`,
          `SELECT checkout_path AS worktree_path, repo_path AS main_repo_path
           FROM workspace_checkout_bindings
           WHERE checkout_path IS NOT NULL AND repo_path IS NOT NULL;`,
        ];
        for (const q of queries) {
          try {
            const raw = execFileSync('sqlite3', ['-json', dbPath, q], {
              encoding: 'utf-8',
              timeout: 5000,
            });
            pushRows(JSON.parse(raw || '[]'));
          } catch { /* query/table may be absent */ }
        }
        try {
          const raw = execFileSync('sqlite3', ['-json', dbPath,
            `SELECT main_repo_path, github_owner, github_repo
             FROM projects
             WHERE main_repo_path IS NOT NULL
               AND github_owner IS NOT NULL
               AND github_repo IS NOT NULL;`
          ], { encoding: 'utf-8', timeout: 5000 });
          pushProjectRows(JSON.parse(raw || '[]'));
        } catch { /* query/columns may be absent */ }
        try {
          const raw = execFileSync('sqlite3', ['-json', dbPath,
            `SELECT w.id AS workspace_id, p.container_kind, p.main_repo_path,
                    b.checkout_path
             FROM workspaces w
             JOIN projects p ON p.id = w.project_id
             JOIN workspace_checkout_bindings b ON b.workspace_id = w.id
             WHERE p.container_kind = 'collection'
               AND p.main_repo_path IS NOT NULL
               AND b.checkout_path IS NOT NULL;`
          ], { encoding: 'utf-8', timeout: 5000 });
          pushCollectionRows(JSON.parse(raw || '[]'));
        } catch { /* query/columns may be absent */ }
      } catch { /* sqlite3 binary missing */ }
    }

    for (const row of rows) {
      const workspaceRaw = typeof row.workspace_path === 'string'
        ? row.workspace_path
        : (typeof row.worktree_path === 'string' ? row.worktree_path : '');
      const mainRepoRaw = typeof row.main_repo_path === 'string' ? row.main_repo_path : '';
      if (!workspaceRaw || !mainRepoRaw) continue;

      const workspacePath = normalizeRemapCwd(path.resolve(workspaceRaw));
      const canonicalProjectPath = normalizeRemapCwd(path.resolve(mainRepoRaw));
      if (!workspacePath || !canonicalProjectPath) continue;

      mapping.set(workspacePath, { canonicalPath: canonicalProjectPath });
    }

    for (const [container, collectionMapping] of deriveCopilotCollectionProjectMappings(collectionRows)) {
      mapping.set(normalizeRemapCwd(container), {
        ...collectionMapping,
        canonicalPath: normalizeRemapCwd(collectionMapping.canonicalPath),
      });
    }

    const projectsByRepository = new Map<string, string[]>();
    for (const row of projectRows) {
      const owner = typeof row.github_owner === 'string' ? row.github_owner.trim() : '';
      const repo = typeof row.github_repo === 'string' ? row.github_repo.trim() : '';
      const mainRepoRaw = typeof row.main_repo_path === 'string' ? row.main_repo_path : '';
      if (!owner || !repo || !mainRepoRaw) continue;
      const repository = `${owner}/${repo}`.toLowerCase();
      const canonicalPath = normalizeRemapCwd(path.resolve(mainRepoRaw));
      if (!canonicalPath) continue;
      const matches = projectsByRepository.get(repository) || [];
      matches.push(canonicalPath);
      projectsByRepository.set(repository, matches);
    }

    for (const session of copilotSessions) {
      if (!session.cwd || !session.repository) continue;
      const matches = projectsByRepository.get(session.repository.trim().toLowerCase());
      if (!matches || matches.length !== 1) continue;
      const sessionPath = normalizeRemapCwd(path.resolve(session.cwd));
      if (sessionPath && !mapping.has(sessionPath)) {
        mapping.set(sessionPath, { canonicalPath: matches[0] });
      }
    }
  } catch { /* never throw - mapping is optional enhancement */ }
  return mapping;
}

// --- Devin: ~/.local/share/devin/cli/sessions.db (+ cli-next/sessions.db). Best-effort, sqlite. ---
// Schema (verified on-disk):
//   sessions(id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
//            model TEXT, agent_mode TEXT, created_at INTEGER NOT NULL,
//            last_activity_at INTEGER NOT NULL, title TEXT, ..., hidden INTEGER NOT NULL DEFAULT 0, ...)
// Resume CLI: `devin -r <id>` (alias `--resume`). `last_activity_at` is a unix timestamp; older
// Devins stored seconds, newer ones may store ms — coerce so sort times are ms-comparable.
function discoverDevinSessions(): DiscoveredSession[] {
  const out: DiscoveredSession[] = [];
  try {
    const cliDir = path.join(os.homedir(), '.local', 'share', 'devin', 'cli');
    const cliNextDir = path.join(os.homedir(), '.local', 'share', 'devin', 'cli-next');
    const dbPaths = [path.join(cliDir, 'sessions.db'), path.join(cliNextDir, 'sessions.db')];

    type Row = { id?: string; working_directory?: string; title?: string; last_activity_at?: number | string };
    const seenIds = new Set<string>();

    for (const dbPath of dbPaths) {
      try {
        if (!fs.existsSync(dbPath)) continue;

        let rows: Row[] = [];
        let usedNode = false;

        // Try node:sqlite first (Node >= 22.5 with --experimental-sqlite).
        try {
          const sqlite = require('node:sqlite') as {
            DatabaseSync?: new (p: string, opts?: { readOnly?: boolean }) => {
              prepare: (sql: string) => { all: () => unknown[] };
              close: () => void;
            };
          };
          if (sqlite?.DatabaseSync) {
            const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
            try {
              rows = db.prepare(
                'SELECT id, working_directory, title, last_activity_at, hidden FROM sessions WHERE hidden=0 ORDER BY last_activity_at DESC LIMIT 100'
              ).all() as Row[];
              usedNode = true;
            } finally {
              db.close();
            }
          }
        } catch { /* node:sqlite unavailable -> fall through to binary */ }

        if (!usedNode) {
          try {
            const { execFileSync } = require('child_process') as typeof import('child_process');
            const raw = execFileSync(
              'sqlite3',
              ['-json', dbPath, 'SELECT id, working_directory, title, last_activity_at, hidden FROM sessions WHERE hidden=0 ORDER BY last_activity_at DESC LIMIT 100;'],
              { encoding: 'utf-8', timeout: 5000 }
            );
            const parsed = JSON.parse(raw || '[]') as Row[];
            if (Array.isArray(parsed)) rows = parsed;
          } catch { /* sqlite3 binary missing / query failed -> degrade to empty */ }
        }

        for (const r of rows) {
          const id = String(r.id || '');
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);

          const cwdRaw = String(r.working_directory || '');
          // Skip empty / synthetic cwds (Devin sometimes reports '/' or a internal path).
          const isRealFolder = cwdRaw && cwdRaw !== '/' && !cwdRaw.startsWith(path.join(os.homedir(), '.local', 'share', 'devin'));
          const cwd = isRealFolder ? path.resolve(cwdRaw) : '';

          // ms-coerce: if value > 1e12 treat as ms, else seconds -> ms.
          const rawTs = typeof r.last_activity_at === 'number' ? r.last_activity_at : Number(r.last_activity_at);
          const mtimeMs = Number.isFinite(rawTs) && rawTs > 0
            ? (rawTs > 1e12 ? rawTs : rawTs * 1000)
            : 0;

          const titleRaw = typeof r.title === 'string' ? r.title.trim() : '';
          const title = titleRaw ? titleRaw.slice(0, 60) : id;

          out.push({
            agent: 'devin',
            cwd,
            id,
            title,
            mtimeMs,
            resumeCommand: `devin -r ${id}`,
            sourcePath: '', // sqlite-backed: delete routes by id, not a file path
          });
        }
      } catch { /* per-DB best-effort: never throw */ }
    }
  } catch { /* never throw - Devin is best-effort */ }
  return out;
}

// Bucket all discovered sessions by project cwd. Sessions with no usable folder
// are grouped under a synthetic project (e.g. Copilot without a real cwd).
async function buildProjectsList(
  extraFolders: string[] = [],
  liveFolders: string[] = [],
): Promise<ProjectsListResponse> {
  const discovered: DiscoveredSession[] = [
    ...discoverClaudeSessions(),
    ...discoverCodexSessions(),
    ...discoverKiroSessions(),
    ...discoverCopilotSessions(),
    ...discoverDevinSessions(),
  ];

  const archivedIds = loadArchivedSessionIds();
  const pathRemaps = loadPathRemaps();
  const copilotWorktreeProjectMap = discoverCopilotWorktreeProjectMap(
    discovered.filter((session) => session.agent === 'copilot'),
  );
  const effectiveSessionCwds = new Map<DiscoveredSession, string>();
  const groupingSessionCwds = new Map<DiscoveredSession, string>();
  for (const session of discovered) {
    if (!session.cwd) continue;
    const effectiveCwd = resolveRemappedCwd(session.cwd, pathRemaps);
    effectiveSessionCwds.set(session, effectiveCwd);
    groupingSessionCwds.set(session, effectiveCwd);
  }
  const effectiveExtraFolders = extraFolders
    .map((folder) => String(folder || '').trim())
    .filter(Boolean)
    .map((folder) => path.resolve(folder))
    .map((folder) => resolveRemappedCwd(folder, pathRemaps));
  const pathsToResolve = [
    ...groupingSessionCwds.values(),
    ...effectiveExtraFolders,
  ];
  const explicitFallbacks = new Map<string, ExplicitProjectPathMapping>();
  for (const inputPath of pathsToResolve) {
    const metadataFallback = copilotWorktreeProjectMap.get(normalizeRemapCwd(inputPath));
    if (metadataFallback) explicitFallbacks.set(inputPath, metadataFallback);
  }
  const gitResolvedRoots = await resolveGitProjectRoots(pathsToResolve);
  const resolvedRoots = applyExplicitProjectPathFallbacks(
    gitResolvedRoots,
    explicitFallbacks,
    fs.existsSync,
  );
  const canonicalByPath = new Map(resolvedRoots.map((item) => [item.cwd, item.canonicalPath]));
  const staleEphemeralPaths = new Set<string>();
  const liveFolderKeys = new Set(liveFolders.map((folder) => normalizeRemapCwd(folder)).filter(Boolean));
  for (const session of discovered) {
    if (!session.cwd) continue;
    const effectiveCwd = effectiveSessionCwds.get(session) || session.cwd;
    const normalizedCwd = normalizeRemapCwd(effectiveCwd);
    if (isStaleEphemeralCopilotHistoryPath({
      cwd: normalizedCwd,
      agent: session.agent,
      inputExists: fs.existsSync(normalizedCwd),
      hasExplicitMapping: copilotWorktreeProjectMap.has(normalizedCwd),
      tempRoot: os.tmpdir(),
    }) && !liveFolderKeys.has(normalizedCwd)) {
      staleEphemeralPaths.add(normalizedCwd);
    }
  }

  const COPILOT_NO_FOLDER = '__copilot_no_folder__';
  // bucketKey -> { path, name, agentMap }
  const buckets = new Map<string, {
    path: string;
    name: string;
    aliases: Set<string>;
    agentMap: Map<ProjectsAgentId, ProjectSession[]>;
  }>();

  const getBucket = (key: string, displayPath: string, name: string) => {
    let b = buckets.get(key);
    if (!b) {
      b = { path: displayPath, name, aliases: new Set(displayPath ? [displayPath] : []), agentMap: new Map() };
      buckets.set(key, b);
    }
    return b;
  };

  for (const s of discovered) {
    let key: string;
    let displayPath: string;
    let name: string;
    if (s.cwd) {
      const effectiveCwd = effectiveSessionCwds.get(s) || s.cwd;
      const groupingCwd = groupingSessionCwds.get(s) || effectiveCwd;
      if (staleEphemeralPaths.has(normalizeRemapCwd(groupingCwd))) continue;
      const canonicalCwd = canonicalByPath.get(groupingCwd) || groupingCwd;
      key = canonicalCwd;
      displayPath = canonicalCwd;
      name = path.basename(canonicalCwd) || canonicalCwd;
    } else if (s.agent === 'copilot') {
      key = COPILOT_NO_FOLDER;
      displayPath = '';
      name = 'Copilot (no folder)';
    } else {
      continue; // unknown-folder non-copilot sessions are skipped
    }
    const bucket = getBucket(key, displayPath, name);
    if (s.cwd) {
      bucket.aliases.add(s.cwd);
      bucket.aliases.add(effectiveSessionCwds.get(s) || s.cwd);
      bucket.aliases.add(groupingSessionCwds.get(s) || s.cwd);
    }
    let arr = bucket.agentMap.get(s.agent);
    if (!arr) { arr = []; bucket.agentMap.set(s.agent, arr); }
    arr.push({
      id: s.id,
      title: s.title,
      mtimeMs: s.mtimeMs,
      resumeCommand: s.resumeCommand,
      agent: s.agent,
      sourcePath: s.sourcePath,
      archived: archivedIds.has(s.id),
      cwd: s.cwd ? (effectiveSessionCwds.get(s) || s.cwd) : undefined,
      parentSessionId: s.parentSessionId,
      subagentRole: s.subagentRole,
      subagentPath: s.subagentPath,
      completed: s.completed,
    });
  }

  // Ensure explicitly-added folders appear even with no sessions, and FILL IN their
  // Claude + Codex sessions via a targeted per-folder scan. The global discovery above
  // only keeps the newest 300 files GLOBALLY, so a tracked folder whose sessions are
  // older than that cap would otherwise render empty. This pass pulls that folder's own
  // sessions directly, deduping (agent + id) against anything already discovered globally.
  for (const folder of extraFolders) {
    try {
      const rawFolder = String(folder || '').trim();
      if (!rawFolder) continue;
      const rawAbs = path.resolve(rawFolder);
      // If this tracked folder's path was remapped (renamed/moved), fold it into the new path
      // so we don't resurrect the dead old bucket. The per-folder scan still reads the OLD
      // on-disk location (rawAbs) where the sessions physically live.
      const abs = resolveRemappedCwd(rawAbs, pathRemaps);
      if (staleEphemeralPaths.has(normalizeRemapCwd(abs))) continue;
      const canonicalAbs = canonicalByPath.get(abs) || abs;
      const bucket = getBucket(canonicalAbs, canonicalAbs, path.basename(canonicalAbs) || canonicalAbs);
      bucket.aliases.add(rawAbs);
      bucket.aliases.add(abs);

      const mergeIntoBucket = (sessions: DiscoveredSession[]) => {
        for (const s of sessions) {
          let arr = bucket.agentMap.get(s.agent);
          if (!arr) { arr = []; bucket.agentMap.set(s.agent, arr); }
          // Dedupe by agent + id: a session already added by the global pass for this
          // bucket must not produce a duplicate row.
          if (arr.some((existing) => existing.id === s.id)) continue;
          arr.push({
            id: s.id,
            title: s.title,
            mtimeMs: s.mtimeMs,
            resumeCommand: s.resumeCommand,
            agent: s.agent,
            sourcePath: s.sourcePath,
            archived: archivedIds.has(s.id),
            cwd: s.cwd || abs,
            parentSessionId: s.parentSessionId,
            subagentRole: s.subagentRole,
            subagentPath: s.subagentPath,
            completed: s.completed,
          });
        }
      };

      // Scan the physical on-disk session stores. After a remap, historical sessions still live
      // under the OLD path (rawAbs); the renamed folder on disk is the NEW path (abs). Scan both
      // (deduped by mergeIntoBucket) so old + new sessions all land in this single bucket.
      const scanPaths = abs === rawAbs ? [abs] : [rawAbs, abs];
      for (const scanPath of scanPaths) {
        // Claude: scan ~/.claude/projects/<encoded>/ directly, bucketed under this folder.
        mergeIntoBucket(scanClaudeSessionsForFolder(scanPath, PROJECTS_MAX_SESSIONS_PER_AGENT));

        // Codex: reuse the per-cwd reader (cwd matched from session_meta; uncapped at 300).
        const codex = listCodexSessions(scanPath);
        mergeIntoBucket(codex.slice(0, PROJECTS_MAX_SESSIONS_PER_AGENT).map((c) => ({
          agent: 'codex' as ProjectsAgentId,
          cwd: abs,
          id: c.id,
          title: c.title,
          mtimeMs: c.mtimeMs,
          resumeCommand: c.resumeCommand,
          sourcePath: c.sourcePath || '',
          parentSessionId: c.parentSessionId,
          subagentRole: c.subagentRole,
          subagentPath: c.subagentPath,
          completed: c.completed,
        })));
      }
    } catch { /* ignore bad folder */ }
  }

  // Codex ACP writes each spawned agent as its own rollout file. Keep those files
  // resumable, but expose them as children of the parent instead of flooding the
  // project's top-level session list. If a parent rollout is unavailable, retain
  // the child at top level so no session becomes unreachable.
  for (const bucket of buckets.values()) {
    const codex = bucket.agentMap.get('codex')?.filter((session) => !session.parentSessionId || !session.completed);
    if (!codex || codex.length < 2) continue;
    const byId = new Map(codex.map((session) => [session.id.toLowerCase(), session]));
    const topLevel: ProjectSession[] = [];
    for (const session of codex) {
      const parentId = session.parentSessionId?.toLowerCase();
      const parent = parentId ? byId.get(parentId) : undefined;
      if (!parent || parent === session) {
        topLevel.push(session);
        continue;
      }
      (parent.children ||= []).push(session);
      // Surface the newest child activity on the parent row for project sorting.
      parent.mtimeMs = Math.max(parent.mtimeMs, session.mtimeMs);
    }
    for (const session of topLevel) {
      session.children?.sort((a, b) => b.mtimeMs - a.mtimeMs);
    }
    bucket.agentMap.set('codex', topLevel);
  }

  const presence = await checkPathsPresence(Array.from(buckets.values(), (b) => b.path));
  const projects: ProjectEntry[] = [];
  for (const b of buckets.values()) {
    const agents: ProjectEntry['agents'] = [];
    let lastActiveMs = 0;
    for (const [agent, sessions] of b.agentMap) {
      sessions.sort((a, b2) => b2.mtimeMs - a.mtimeMs);
      const capped = sessions.slice(0, PROJECTS_MAX_SESSIONS_PER_AGENT);
      // Merge Posse-local title overrides (Copilot/Kiro etc.) so durable renames win
      // over the agent store's own (often unwritable) title.
      applyHistoryTitleOverrides(capped);
      if (capped.length > 0) lastActiveMs = Math.max(lastActiveMs, capped[0].mtimeMs);
      agents.push({ agent, sessions: capped });
    }
    projects.push({
      path: b.path, name: b.name, aliases: Array.from(b.aliases), agents, lastActiveMs,
      missing: presence.get(b.path) === 'missing',
      presenceUnknown: presence.get(b.path) === 'unknown',
    });
  }
  projects.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  return { projects, staleProjectPaths: Array.from(staleEphemeralPaths) };
}


/**
 * The active connection's backend IFF it is a remote one, else null. Lets navigator/file IPC
 * branch "remote vs local fs" without leaking the registry into every handler.
 */
function activeRemoteBackend(connectionId: string = activeConnectionId): RemoteServerBackend | null {
  const conn = connectionRegistry.get(connectionId);
  if (conn && conn.kind === 'remote') return conn.backend as RemoteServerBackend;
  return null;
}

/** The remote backend (or null) for the window that sent an IPC event (primary fallback). */
function remoteBackendForEvent(event?: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): RemoteServerBackend | null {
  return activeRemoteBackend(connectionIdForEvent(event));
}

/**
 * Shape a remote backend's live + resumable sessions into the SAME ProjectEntry[] the local
 * `projects:list` returns. Live sessions bucket by their reported cwd (matching local grouping);
 * resumable sessions bucket by their own cwd. Sessions with no cwd fall under one "<label>"
 * node so they stay visible + clickable (acceptable MVP per the task).
 */
async function buildRemoteProjectsList(
  remote: RemoteServerBackend,
  connectionId: string,
  extraFolders: string[] = [],
): Promise<ProjectEntry[]> {
  const conn = connectionRegistry.get(connectionId);
  const label = conn?.label || 'Remote';
  const FALLBACK_KEY = `__remote_${connectionId}__`;

  const buckets = new Map<string, { path: string; name: string; aliases: Set<string>; agentMap: Map<ProjectsAgentId, ProjectSession[]> }>();
  const getBucket = (key: string, displayPath: string, name: string) => {
    let b = buckets.get(key);
    if (!b) { b = { path: displayPath, name, aliases: new Set(displayPath ? [displayPath] : []), agentMap: new Map() }; buckets.set(key, b); }
    return b;
  };
  const normAgent = (a: string): ProjectsAgentId => {
    const v = (a || '').toLowerCase();
    return v === 'codex' || v === 'kiro' || v === 'copilot' || v === 'devin' ? (v as ProjectsAgentId) : 'claude';
  };
  const pending: Array<{ cwd: string; session: ProjectSession }> = [];
  const addSession = (cwd: string, s: ProjectSession) => {
    pending.push({ cwd, session: { ...s, cwd: cwd || undefined } });
  };
  const bucketSession = (cwd: string, canonicalCwd: string, s: ProjectSession) => {
    let key: string; let displayPath: string; let name: string;
    if (cwd) { key = canonicalCwd; displayPath = canonicalCwd; name = path.basename(canonicalCwd) || canonicalCwd; }
    else { key = FALLBACK_KEY; displayPath = ''; name = label; }
    const bucket = getBucket(key, displayPath, name);
    if (cwd) bucket.aliases.add(cwd);
    let arr = bucket.agentMap.get(s.agent);
    if (!arr) { arr = []; bucket.agentMap.set(s.agent, arr); }
    arr.push(s);
  };

  // Live sessions (running on the remote right now).
  try {
    await remote.refreshSessions().catch(() => undefined);
    for (const live of remote.getAllSessions()) {
      addSession(live.cwd, {
        id: live.id,
        title: live.title || live.presetCommand || 'Session',
        mtimeMs: live.lastActivityMs || live.createdAt || Date.now(),
        resumeCommand: live.resumeCommand || '',
        agent: normAgent(live.provider || 'claude'),
        sourcePath: '',
      });
    }
  } catch { /* ignore */ }

  // Resumable history from the remote.
  try {
    const resumable = await remote.listResumable('');
    for (const r of resumable) {
      addSession(r.cwd || '', {
        id: r.id,
        title: r.title || 'Session',
        mtimeMs: r.mtimeMs || Date.now(),
        resumeCommand: r.resumeCommand || '',
        agent: normAgent(r.agent),
        sourcePath: '',
        parentSessionId: (r as { parentSessionId?: string }).parentSessionId,
        subagentRole: (r as { subagentRole?: string }).subagentRole,
        subagentPath: (r as { subagentPath?: string }).subagentPath,
        completed: (r as { completed?: boolean }).completed,
      });
    }
  } catch { /* ignore */ }

  const remoteExtraFolders = extraFolders.map((folder) => String(folder || '').trim()).filter(Boolean);
  const allCwds = [...pending.map((item) => item.cwd), ...remoteExtraFolders].filter(Boolean);
  const resolvedRoots = await remote.resolveGitProjectRoots(Array.from(new Set(allCwds)));
  const canonicalByPath = new Map(resolvedRoots.map((item) => [item.cwd, item.canonicalPath]));
  for (const item of pending) {
    bucketSession(item.cwd, canonicalByPath.get(item.cwd) || item.cwd, item.session);
  }
  for (const folder of remoteExtraFolders) {
    const canonical = canonicalByPath.get(folder) || folder;
    const bucket = getBucket(canonical, canonical, path.basename(canonical) || canonical);
    bucket.aliases.add(folder);
  }

  // Keep remote Codex subagents nested using the same shape as local projects.
  for (const bucket of buckets.values()) {
    const codex = bucket.agentMap.get('codex')?.filter((session) => !session.parentSessionId || !session.completed);
    if (!codex || codex.length < 2) continue;
    const byId = new Map(codex.map((session) => [session.id.toLowerCase(), session]));
    const topLevel: ProjectSession[] = [];
    for (const session of codex) {
      const parent = session.parentSessionId ? byId.get(session.parentSessionId.toLowerCase()) : undefined;
      if (!parent || parent === session) topLevel.push(session);
      else {
        (parent.children ||= []).push(session);
        parent.mtimeMs = Math.max(parent.mtimeMs, session.mtimeMs);
      }
    }
    for (const session of topLevel) session.children?.sort((a, b2) => b2.mtimeMs - a.mtimeMs);
    bucket.agentMap.set('codex', topLevel);
  }

  const projects: ProjectEntry[] = [];
  for (const b of buckets.values()) {
    const agents: ProjectEntry['agents'] = [];
    let lastActiveMs = 0;
    for (const [agent, sessions] of b.agentMap) {
      sessions.sort((a, b2) => b2.mtimeMs - a.mtimeMs);
      const capped = sessions.slice(0, PROJECTS_MAX_SESSIONS_PER_AGENT);
      if (capped.length > 0) lastActiveMs = Math.max(lastActiveMs, capped[0].mtimeMs);
      agents.push({ agent, sessions: capped });
    }
    projects.push({ path: b.path, name: b.name, aliases: Array.from(b.aliases), agents, lastActiveMs, missing: false });
  }
  projects.sort((a, b) => b.lastActiveMs - a.lastActiveMs);
  return projects;
}

function registerIPC(): void {
  // Set window title — for the CALLING window (each window titles itself with its own host/branch).
  ipcMain.on('window:set-title', (event, title: string) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) win.setTitle(title);
    else if (mainWindow) mainWindow.setTitle(title);
  });

  const browserForEvent = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed() || !embeddedBrowserManager) return null;
    return { owner, controller: embeddedBrowserManager.controllerFor(owner) };
  };

  ipcMain.on('browser:set-bounds', (event, rawBounds: EmbeddedBrowserBounds) => {
    const browser = browserForEvent(event);
    if (!browser || !rawBounds || typeof rawBounds !== 'object') return;
    const values = [rawBounds.x, rawBounds.y, rawBounds.width, rawBounds.height];
    if (!values.every(value => Number.isFinite(value))) return;
    browser.controller.setBounds({
      x: rawBounds.x,
      y: rawBounds.y,
      width: rawBounds.width,
      height: rawBounds.height,
      visible: rawBounds.visible === true,
    });
  });
  ipcMain.handle('browser:get-state', (event): EmbeddedBrowserState | null => {
    return browserForEvent(event)?.controller.currentState() ?? null;
  });
  ipcMain.handle('browser:get-tabs', (event): BrowserTabsState | null => {
    return browserForEvent(event)?.controller.tabsSnapshot() ?? null;
  });
  ipcMain.handle('browser:create-tab', (event, input?: string, profileId?: string) => {
    const browser = browserForEvent(event);
    if (!browser || (input !== undefined && typeof input !== 'string') || (profileId !== undefined && typeof profileId !== 'string')) {
      return { ok: false, error: 'Browser is unavailable.' };
    }
    browser.controller.createTab({ url: input ?? '', profileId });
    return { ok: true, tabs: browser.controller.tabsSnapshot(), state: browser.controller.currentState() };
  });
  ipcMain.handle('browser:activate-tab', (event, tabId: string) => {
    const browser = browserForEvent(event);
    if (!browser || typeof tabId !== 'string') return false;
    return browser.controller.activateTab(tabId);
  });
  ipcMain.handle('browser:close-tab', async (event, tabId: string, force = false): Promise<BrowserCloseTabResult> => {
    const browser = browserForEvent(event);
    if (!browser || typeof tabId !== 'string' || typeof force !== 'boolean') return { ok: false, error: 'Browser is unavailable.' };
    return browser.controller.closeTab(tabId, force);
  });
  ipcMain.handle('browser:duplicate-tab', (event, tabId: string) => {
    const browser = browserForEvent(event);
    if (!browser || typeof tabId !== 'string') return { ok: false };
    return { ok: Boolean(browser.controller.duplicateTab(tabId)), tabs: browser.controller.tabsSnapshot() };
  });
  ipcMain.handle('browser:reorder-tab', (event, tabId: string, toIndex: number) => {
    const browser = browserForEvent(event);
    if (!browser || typeof tabId !== 'string' || !Number.isFinite(toIndex)) return false;
    return browser.controller.reorderTab(tabId, toIndex);
  });
  ipcMain.handle('browser:reopen-tab', (event) => {
    const browser = browserForEvent(event);
    if (!browser) return { ok: false, error: 'Browser is unavailable.' };
    return { ok: Boolean(browser.controller.reopenClosedTab()), tabs: browser.controller.tabsSnapshot() };
  });
  ipcMain.handle('browser:history-list', (event, profileId?: string, query?: string): BrowserHistoryEntry[] => {
    const browser = browserForEvent(event);
    if (!browser || !embeddedBrowserManager) return [];
    if (profileId !== undefined && typeof profileId !== 'string') return [];
    if (query !== undefined && typeof query !== 'string') return [];
    return embeddedBrowserManager.listHistory(profileId || 'default', query || '');
  });
  ipcMain.handle('browser:history-delete', (event, profileId: string, entryId: string) => {
    if (!browserForEvent(event) || !embeddedBrowserManager) return false;
    if (typeof profileId !== 'string' || typeof entryId !== 'string') return false;
    return embeddedBrowserManager.deleteHistory(profileId, entryId);
  });
  ipcMain.handle('browser:history-clear-range', (event, profileId: string, from?: number, to?: number) => {
    if (!browserForEvent(event) || !embeddedBrowserManager) return 0;
    if (typeof profileId !== 'string') return 0;
    const range: { from?: number; to?: number } = {};
    if (typeof from === 'number' && Number.isFinite(from)) range.from = from;
    if (typeof to === 'number' && Number.isFinite(to)) range.to = to;
    return embeddedBrowserManager.clearHistoryRange(profileId, range);
  });
  ipcMain.handle('browser:history-clear-all', (event, profileId: string) => {
    if (!browserForEvent(event) || !embeddedBrowserManager) return 0;
    if (typeof profileId !== 'string') return 0;
    return embeddedBrowserManager.clearAllHistory(profileId);
  });
  ipcMain.handle('browser:navigate', async (event, input: string) => {
    const browser = browserForEvent(event);
    if (!browser || typeof input !== 'string') return { ok: false, error: 'Browser is unavailable.' };
    return browser.controller.navigate(input);
  });
  ipcMain.handle('browser:credential-candidates', async (event): Promise<EmbeddedBrowserCredentialList> => {
    const browser = browserForEvent(event);
    if (!browser) return { ok: false, code: 'failed' };
    return browser.controller.listCredentialCandidates();
  });
  ipcMain.handle('browser:credential-fill-login', async (event, token: string): Promise<EmbeddedBrowserCredentialAction> => {
    const browser = browserForEvent(event);
    if (!browser || typeof token !== 'string') return { ok: false, code: 'no-match' };
    return browser.controller.fillLogin(token);
  });
  ipcMain.handle('browser:credential-fill-totp', async (event, token: string, autoSubmit: boolean): Promise<EmbeddedBrowserCredentialAction> => {
    const browser = browserForEvent(event);
    if (!browser || typeof token !== 'string' || typeof autoSubmit !== 'boolean') return { ok: false, code: 'no-match' };
    return browser.controller.fillTotp(token, autoSubmit);
  });
  ipcMain.handle('browser:credential-search', async (event, query: string): Promise<EmbeddedBrowserCredentialList> => {
    const browser = browserForEvent(event);
    if (!browser || typeof query !== 'string') return { ok: false, code: 'no-match' };
    return browser.controller.searchCredentialCandidates(query);
  });
  ipcMain.handle('browser:credential-acknowledge-off-origin', async (event, token: string): Promise<EmbeddedBrowserCredentialAction> => {
    const browser = browserForEvent(event);
    if (!browser || typeof token !== 'string') return { ok: false, code: 'no-match' };
    return browser.controller.acknowledgeOffOrigin(token);
  });
  ipcMain.handle('browser:credential-remember', async (event, token: string): Promise<EmbeddedBrowserCredentialAction> => {
    const browser = browserForEvent(event);
    if (!browser || typeof token !== 'string') return { ok: false, code: 'no-match' };
    return browser.controller.rememberCredential(token);
  });
  ipcMain.handle('browser:credential-mappings-list', (): EmbeddedBrowserCredentialMappings => {
    if (!embeddedBrowserManager) return { ok: false, code: 'failed' };
    // Mappings are per-app (not per-window); use the first available controller.
    const controller = embeddedBrowserManager.anyController();
    return controller ? controller.listCredentialMappings() : { ok: true, mappings: [] };
  });
  ipcMain.handle('browser:credential-mapping-remove', (event, origin: string): EmbeddedBrowserCredentialAction => {
    const browser = browserForEvent(event);
    if (!browser || typeof origin !== 'string') return { ok: false, code: 'no-match' };
    return browser.controller.removeCredentialMapping(origin);
  });
  ipcMain.on('browser:back', (event) => { browserForEvent(event)?.controller.goBack(); });
  ipcMain.on('browser:forward', (event) => { browserForEvent(event)?.controller.goForward(); });
  ipcMain.on('browser:reload-or-stop', (event) => { browserForEvent(event)?.controller.reloadOrStop(); });
  ipcMain.on('browser:devtools', (event) => { browserForEvent(event)?.controller.openDevTools(); });
  ipcMain.handle('browser:open-external', async (event, input?: string) => {
    const browser = browserForEvent(event);
    if (!browser || (input !== undefined && typeof input !== 'string')) {
      return { ok: false, error: 'Browser is unavailable.' };
    }
    return browser.controller.openExternal(input);
  });
  ipcMain.handle('browser:clear-profile', async (event) => {
    if (!BrowserWindow.fromWebContents(event.sender) || !embeddedBrowserManager) {
      return { ok: false, error: 'Browser is unavailable.' };
    }
    try {
      await embeddedBrowserManager.clearProfile();
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Could not clear the browser profile.' };
    }
  });
  ipcMain.handle('browser:resolve-permission', (event, requestId: string, allow: boolean) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || !embeddedBrowserManager || typeof requestId !== 'string' || typeof allow !== 'boolean') return false;
    return embeddedBrowserManager.resolvePermission(owner, requestId, allow);
  });

  // ========== Status-dot debug logger IPC (permanent, default-OFF) ==========
  // Renderer reads this ONCE at startup → its module-level STATUS_DBG boolean.
  // (Toggling ON requires reopening the window so the renderer re-fetches.)
  ipcMain.handle('debug:status-enabled', () => statusDebugEnabled());
  // Fire-and-forget write path: never throws, no-op when disabled.
  ipcMain.on('debug:status-log', (_e, line: string) => {
    try {
      if (!statusDebugEnabled()) return;
      fs.mkdirSync(POSSE_DEBUG_DIR, { recursive: true });
      fs.appendFileSync(POSSE_DEBUG_LOG, String(line) + '\n');
    } catch {
      // never throw — debug logging must not affect app behavior
    }
  });

  // Create terminal
  ipcMain.handle('pty:create', async (_e, cwd: string, presetCommand: string, themeId: string, providerEnv?: Record<string, string>, useSubscription?: boolean) => {
    const backend = backendForEvent(_e);
    // "Use my Claude subscription" (chunk F): for a REMOTE connection only, inject the
    // stored CLAUDE_CODE_OAUTH_TOKEN so the remote claude agent uses the user's Claude
    // subscription (truly 24/7, independent of the Mac). Skipped for LOCAL (the Mac already
    // has the login) and for remote-native sessions (the default — inject nothing LLM-related).
    let effectiveProviderEnv = providerEnv;
    if (useSubscription && remoteBackendForEvent(_e)) {
      const subToken = loadSubscriptionToken();
      if (subToken) {
        effectiveProviderEnv = { ...(providerEnv || {}), CLAUDE_CODE_OAUTH_TOKEN: subToken };
      }
    }
    const launchCommand = remoteBackendForEvent(_e) ? presetCommand : withDefaultClaude1mContext(presetCommand);
    const session = await backend.create(cwd, launchCommand, themeId, effectiveProviderEnv);
    // If providerEnv is present, infer the provider name from baseUrl
    let provider: string | null = null;
    if (providerEnv && providerEnv.ANTHROPIC_BASE_URL) {
      const baseUrl = providerEnv.ANTHROPIC_BASE_URL;
      if (baseUrl.includes('minimaxi')) provider = 'MiniMax';
      else if (baseUrl.includes('deepseek')) provider = 'DeepSeek';
      else if (baseUrl.includes('zhipu') || baseUrl.includes('bigmodel')) provider = 'GLM';
      else if (baseUrl.includes('anthropic') && !baseUrl.includes('minimaxi')) provider = 'Anthropic';
      else {
        // Try extracting from the domain
        try {
          const url = new URL(baseUrl);
          provider = url.hostname.replace(/^(api|code)\./, '').split('.')[0];
          // Capitalize the first letter
          provider = provider.charAt(0).toUpperCase() + provider.slice(1);
        } catch { provider = 'Custom'; }
      }
    } else {
      provider = getCliProvider(presetCommand);
    }
    await backend.setProvider(session.id, provider);
    return {
      id: session.id,
      title: session.title,
      themeId: session.themeId,
      cwd: session.cwd,
      displayName: getDisplayName(session.presetCommand),
      provider,
      agentSessionId: session.agentSessionId,
      resumeId: session.resumeId,
      lastActivityMs: session.lastActivityMs,
    };
  });

  // Write data
  ipcMain.handle('pty:write', async (_e, id: string, data: string) => {
    console.log(`[Main] pty:write received, id=${id}, data="${data}"`);
    await backendForEvent(_e).write(id, data);
    return true;
  });

  // Resize
  ipcMain.handle('pty:resize', async (_e, id: string, cols: number, rows: number) => {
    await backendForEvent(_e).resize(id, cols, rows, 'local');
    return true;
  });

  // Destroy terminal
  ipcMain.on('pty:destroy', async (_e, id: string) => {
    const backend = backendForEvent(_e);
    // Fallback: extract the resume ID from the buffer and save to the closed list
    await backend.captureResumeFromBuffer(id);
    const session = backend.getSession(id);
    if (session?.resumeId) {
      addClosedSession({
        title: session.title,
        cwd: session.cwd,
        presetCommand: session.presetCommand,
        resumeId: session.resumeId,
        resumeCommand: session.resumeCommand || '',
      });
    }

    sessionUserClosed.add(id);
    await backend.destroy(id);
    sessionOutputTail.delete(id);
    sessionLastInputAt.delete(id);
    sessionArmedForNotify.delete(id);
    sessionLastNotifyAt.delete(id);
    sessionUserClosed.delete(id);
  });

  ipcMain.handle('pty:delete', async (_e, id: string): Promise<{ ok: boolean; terminated: boolean; error?: string }> => {
    const backend = backendForEvent(_e);
    const deletionKey = connectionSessionKey(connectionIdForEvent(_e), id);
    const session = backend.getSession(id);
    if (!session) return { ok: true, terminated: true };
    const nativeSessionId = session.agentSessionId || session.resumeId || '';
    const agent = deletableAgentFromCommand(session.presetCommand);
    sessionUserDeleted.add(deletionKey);
    sessionUserClosed.add(id);
    try {
      await backend.destroy(id);
    } catch (error) {
      sessionUserDeleted.delete(deletionKey);
      sessionUserClosed.delete(id);
      return { ok: false, terminated: false, error: error instanceof Error ? error.message : String(error) };
    }
    sessionOutputTail.delete(id);
    sessionLastInputAt.delete(id);
    sessionArmedForNotify.delete(id);
    sessionLastNotifyAt.delete(id);
    setTimeout(() => sessionUserDeleted.delete(deletionKey), 30_000);
    if (!nativeSessionId || !agent || remoteBackendForEvent(_e)) {
      return { ok: true, terminated: true };
    }
    const deleted = deleteSessionFromStore(agent, nativeSessionId, '');
    if (deleted.ok) {
      removeClosedSessionsByResumeId(nativeSessionId);
      try { setSessionArchived(nativeSessionId, false); } catch { /* ignore */ }
    }
    return { ...deleted, terminated: true };
  });

  // Rename terminal
  ipcMain.on('pty:rename', (_e, id: string, title: string) => {
    backendForEvent(_e).rename(id, title).catch((error) => {
      console.error('[Main] Failed to rename PTY session:', error);
    });
  });

  // Regenerate title with AI
  ipcMain.handle('pty:regenerate-title', async (_e, id: string) => {
    await backendForEvent(_e).regenerateTitle(id);
  });

  // Get info for all sessions
  ipcMain.handle('pty:sessions', async (_e) => {
    const sessions = await backendForEvent(_e).refreshSessions();
    return sessions.map((s) => ({
      id: s.id,
      title: s.title,
      themeId: s.themeId,
      cwd: s.cwd,
      displayName: getDisplayName(s.presetCommand),
      provider: s.provider,
      rawBuffer: s.rawBuffer,
      agentSessionId: s.agentSessionId,
      resumeId: s.resumeId,
      lastActivityMs: s.lastActivityMs,
    }));
  });

  // ========== ACP (Agent Client Protocol) handlers ==========
  // Check if a preset command is ACP-compatible (renderer uses this to decide ACP vs PTY).
  // ACP is LOCAL-ONLY: remote connections always use PTY (the agent must run on the
  // local machine where the cwd exists). The renderer also checks, but this is the
  // authoritative gate.
  ipcMain.handle('acp:check', (_e, presetCommand: string) => {
    if (remoteBackendForEvent(_e)) return false;
    return isAcpEligible(presetCommand);
  });

  // Create an ACP session (local connections only)
  ipcMain.handle('acp:create', async (_e, id: string, agentLabel: string, cwd: string, providerEnv?: Record<string, string>) => {
    if (remoteBackendForEvent(_e)) {
      throw new Error('ACP sessions are not supported on remote connections');
    }
    acpOwners.set(id, _e.sender);
    try {
      return await acpManager.create(id, agentLabel, cwd, withDefaultClaude1mEnv(agentLabel, providerEnv));
    } catch (error) {
      if (acpOwners.get(id) === _e.sender) acpOwners.delete(id);
      throw error;
    }
  });

  // Send a prompt to an ACP session
  ipcMain.handle('acp:prompt', async (_e, id: string, content: string | ContentBlock[]) => {
    await acpManager.prompt(id, content);
    return true;
  });

  // Cancel an ongoing ACP prompt
  ipcMain.handle('acp:cancel', async (_e, id: string) => {
    await acpManager.cancel(id);
    return true;
  });

  // Set a config option (model, mode, etc.)
  ipcMain.handle('acp:set-config-option', async (_e, id: string, configId: string, value: string | boolean) => {
    return acpManager.setConfigOption(id, configId, value);
  });

  // Get ACP session info
  ipcMain.handle('acp:info', (_e, id: string) => {
    return acpManager.getSession(id) ?? null;
  });

  // Destroy an ACP session
  ipcMain.handle('acp:destroy', async (_e, id: string, closedSession?: unknown) => {
    if (closedSession && typeof closedSession === 'object') {
      const candidate = closedSession as Partial<ClosedSession>;
      if (typeof candidate.title === 'string'
        && typeof candidate.cwd === 'string' && candidate.cwd
        && typeof candidate.presetCommand === 'string' && candidate.presetCommand
        && typeof candidate.resumeId === 'string' && candidate.resumeId) {
        addClosedSession({
          title: candidate.title.slice(0, 200),
          cwd: candidate.cwd,
          presetCommand: candidate.presetCommand,
          resumeId: candidate.resumeId,
          resumeCommand: typeof candidate.resumeCommand === 'string' ? candidate.resumeCommand : '',
        });
      }
    }
    await acpManager.destroyAndWait(id);
    acpOwners.delete(id);
    return true;
  });

  ipcMain.handle('acp:delete', (_e, id: string): { ok: boolean; terminated: boolean; error?: string } => {
    const session = acpManager.getSession(id);
    const nativeSessionId = session?.sessionId || '';
    const agent = deletableAgentFromCommand(session?.agentLabel || '');
    acpManager.destroy(id);
    acpOwners.delete(id);
    if (!nativeSessionId || !agent) return { ok: true, terminated: true };
    const deleted = deleteSessionFromStore(agent, nativeSessionId, '');
    if (deleted.ok) {
      removeClosedSessionsByResumeId(nativeSessionId);
      try { setSessionArchived(nativeSessionId, false); } catch { /* ignore */ }
    }
    return { ...deleted, terminated: true };
  });

  // Load (resume) an existing ACP session by sessionId
  ipcMain.handle('acp:load', async (_e, id: string, agentLabel: string, cwd: string, acpSessionId: string, providerEnv?: Record<string, string>) => {
    if (remoteBackendForEvent(_e)) {
      throw new Error('ACP sessions are not supported on remote connections');
    }
    acpOwners.set(id, _e.sender);
    try {
      return await acpManager.load(id, agentLabel, cwd, acpSessionId, providerEnv);
    } catch (error) {
      if (acpOwners.get(id) === _e.sender) acpOwners.delete(id);
      throw error;
    }
  });

  ipcMain.handle('acp:drain-replay', (_e, id: string) => {
    if (acpOwners.get(id) !== _e.sender) return [];
    return acpManager.drainReplay(id);
  });

  // Resolve a permission prompt from the renderer
  ipcMain.handle('acp:resolve-permission', async (_e, id: string, toolCallId: string, outcome: string, optionId?: string) => {
    return acpManager.resolvePermission(id, toolCallId, outcome, optionId);
  });

  // Gracefully restart the background PTY daemon.
  // Saves every live session as resumable FIRST so nothing is lost, then
  // stops the old daemon and starts a fresh one (picks up new daemon code).
  ipcMain.handle('daemon:restart', async (_e): Promise<{ ok: boolean; error?: string }> => {
    try {
      const backend = backendForEvent(_e);
      const connId = connectionIdForEvent(_e);
      // 1. Persist every live session as resumable before stopping the daemon.
      const liveSessions = backend.getAllSessions();
      for (const live of liveSessions) {
        try {
          await backend.captureResumeFromBuffer(live.id);
        } catch {
          // Best-effort: keep going even if one capture fails.
        }
        const session = backend.getSession(live.id) || live;
        // Persist EVERY live session, even without a captured resumeId. Entries
        // without a resume id are re-opened as a fresh terminal in the original
        // cwd running the original command (handled in restoreClosedSession).
        addClosedSession({
          title: session.title,
          cwd: session.cwd,
          presetCommand: session.presetCommand,
          resumeId: session.resumeId || '',
          resumeCommand: session.resumeCommand || '',
        });
      }

      // 2-3. Stop the old daemon and start a fresh one, reconnecting events.
      await backend.restart();

      // 5. Tell the window(s) bound to this connection the live list is now empty so they refresh.
      sendToConnection(connId, 'daemon:restarted');
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[Main] Failed to restart PTY daemon:', message);
      return { ok: false, error: message };
    }
  });

  // ========== Closed session IPC ==========
  ipcMain.handle('closed-sessions:list', () => loadClosedSessions());
  ipcMain.handle('closed-sessions:remove', (_e, id: string) => {
    const sessions = saveClosedSessions(loadClosedSessions().filter(s => s.id !== id));
    safeSend('closed-sessions:update', sessions);
    return sessions;
  });
  ipcMain.handle('closed-sessions:clear', () => {
    const sessions = saveClosedSessions([]);
    safeSend('closed-sessions:update', sessions);
    return sessions;
  });
  ipcMain.handle('closed-sessions:rename', (_e, id: string, title: string) => {
    const newTitle = String(title || '').slice(0, 200);
    const sessions = saveClosedSessions(loadClosedSessions().map(s =>
      s.id === id ? { ...s, title: newTitle } : s
    ));
    safeSend('closed-sessions:update', sessions);
    // Propagate into the agent's own session file for closed Claude / Codex sessions.
    const target = sessions.find(s => s.id === id);
    const cmd = (target?.presetCommand || '').trim();
    if (target && target.resumeId) {
      if (/^claude\b/i.test(cmd)) {
        writeClaudeSessionTitle(target.resumeId, newTitle);
      } else if (/^codex\b/i.test(cmd)) {
        writeCodexSessionTitle(target.resumeId, newTitle);
      } else if (/^devin\b/i.test(cmd)) {
        writeDevinSessionTitle(target.resumeId, newTitle);
      }
    }
    return sessions;
  });

  // Select working directory
  ipcMain.handle('dialog:select-folder', async (_e, currentPath?: string) => {
    const defaultPath = currentPath && fs.existsSync(currentPath) ? currentPath : os.homedir();
    const dialogOptions: Electron.OpenDialogOptions = {
      title: 'Select working directory',
      buttonLabel: 'Select this folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath,
    };
    const ownerWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    const result = ownerWindow
      ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });

  // Create a NEW GitHub repo via the `gh` CLI and clone it locally ("Start from scratch").
  // Returns { ok, path? , error? } — never throws across IPC.
  // gh may not be on the GUI app's PATH (Electron inherits a minimal launchd env), so we probe
  // common install locations before giving up.
  ipcMain.handle(
    'project:create-github-repo',
    async (
      _e,
      opts: { name: string; visibility: 'private' | 'public'; parentDir: string }
    ): Promise<{ ok: boolean; path?: string; error?: string }> => {
      try {
        const name = String(opts?.name || '').trim();
        const visibility = opts?.visibility === 'public' ? 'public' : 'private';
        const parentDir = String(opts?.parentDir || '').trim();

        // Light validation — gh does the authoritative check, but reject obvious breakage early.
        if (!name) return { ok: false, error: 'Repository name is required' };
        if (/[\s/\\]/.test(name)) {
          return { ok: false, error: 'Repository name cannot contain spaces or slashes' };
        }
        if (!parentDir || !fs.existsSync(parentDir)) {
          return { ok: false, error: 'Parent folder does not exist' };
        }
        const clonePath = path.join(parentDir, name);
        if (fs.existsSync(clonePath)) {
          return { ok: false, error: `"${name}" already exists in this folder` };
        }

        // Resolve the gh binary: prefer existing absolute paths (GUI apps don't
        // inherit the shell PATH), fall back to bare `gh` last.
        const augmentedPath = `${process.env.PATH || ''}:/opt/homebrew/bin:/usr/local/bin`;
        const ghBin =
          ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'].find((c) => fs.existsSync(c)) || 'gh';

        const { execFile } = require('child_process') as typeof import('child_process');
        const result = await new Promise<{ ok: boolean; path?: string; error?: string }>(
          (resolve) => {
            execFile(
              ghBin,
              ['repo', 'create', name, `--${visibility}`, '--clone'],
              {
                cwd: parentDir,
                timeout: 60000,
                windowsHide: true,
                env: { ...process.env, PATH: augmentedPath },
              },
              (err, _stdout, stderr) => {
                if (err) {
                  // gh exits non-zero on auth failure / name conflict / etc. Surface its message
                  // so the UI can show hints like "run gh auth login".
                  const msg = String(stderr || (err as Error).message || '').trim();
                  if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
                    return resolve({ ok: false, error: 'gh CLI not found — install GitHub CLI' });
                  }
                  return resolve({ ok: false, error: msg || 'gh repo create failed' });
                }
                resolve({ ok: true });
              }
            );
          }
        );
        if (!result.ok) return result;

        if (!fs.existsSync(clonePath)) {
          return { ok: false, error: 'Repo created but clone not found locally' };
        }
        return { ok: true, path: clonePath };
      } catch (e) {
        return { ok: false, error: (e as Error).message || 'Failed to create repository' };
      }
    }
  );

  // List SSH hosts from ~/.ssh/config (Phase 1: SSH terminal host picker).
  // Returns connectable Host aliases (wildcard-only patterns excluded). HostName/User
  // are display-only hints. Never throws across IPC: returns [] on any failure.
  ipcMain.handle('ssh:list-hosts', () => {
    return listSshHosts();
  });

  // Read directory (left-side file tree)
  ipcMain.handle('file-tree:list-dir', async (_e, dirPath: string) => {
    const remote = remoteBackendForEvent(_e);
    if (remote) {
      try { return await remote.fsList(String(dirPath || '')); } catch { return []; }
    }
    try {
      const abs = path.resolve(String(dirPath || ''));
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return [];

      const names = fs.readdirSync(abs);
      const items = names
        .filter((name) => name !== '.DS_Store')
        .map((name) => {
          const fullPath = path.join(abs, name);
          let isDir = false;
          try { isDir = fs.statSync(fullPath).isDirectory(); } catch { /* ignore */ }
          return { name, path: fullPath, isDir };
        })
        .sort((a, b) => {
          if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
          return a.name.localeCompare(b.name, 'zh-CN');
        })
        .slice(0, 500);

      return items;
    } catch {
      return [];
    }
  });

  ipcMain.handle('inspector:register-project-root', (event, rootPath: string) => {
    if (remoteBackendForEvent(event)) return { ok: false, error: 'remote-unsupported' };
    return registerProjectPreviewRoot(event.sender.id, rootPath);
  });

  ipcMain.handle('inspector:project-preview-url', (event, token: string, relativePath: string) => {
    if (remoteBackendForEvent(event)) return { ok: false, error: 'remote-unsupported' };
    return createProjectPreviewUrl(event.sender.id, token, relativePath);
  });

  // ========== Read-only Git inspector (workspace UX Phase 4) ==========
  // Local-only for now: remote projects report remote-unsupported until a remote git
  // gateway exists. Authorization reuses the inspector's root-token boundary: the renderer
  // must register the project root (inspector:register-project-root) before git calls, and
  // the root must be registered for the CALLING webContents — not an arbitrary-fs oracle.
  const gitRootAllowed = (event: Electron.IpcMainInvokeEvent, rootPath: string): boolean => {
    const abs = String(rootPath || '').trim();
    if (!abs) return false;
    return isRegisteredProjectRoot(event.sender.id, abs);
  };

  ipcMain.handle('inspector:git-status', async (event, rootPath: string) => {
    if (remoteBackendForEvent(event)) return { ok: false, error: 'remote-unsupported' };
    if (!gitRootAllowed(event, rootPath)) return { ok: false, error: 'path-not-allowed' };
    return gitStatus(rootPath);
  });

  ipcMain.handle('inspector:git-diff', async (event, rootPath: string, relPath: string, staged: boolean, untracked: boolean) => {
    if (remoteBackendForEvent(event)) return { ok: false, error: 'remote-unsupported' };
    if (!gitRootAllowed(event, rootPath)) return { ok: false, error: 'path-not-allowed' };
    const rel = String(relPath || '').replace(/\\/g, '/');
    if (!rel || rel.startsWith('/') || rel.includes('..')) return { ok: false, error: 'invalid-path' };
    if (untracked) return gitDiffUntracked(rootPath, rel);
    return gitDiff(rootPath, rel, !!staged);
  });

  // Move a file/folder to the OS trash (recoverable). Used by the file-tree context menu.
  ipcMain.handle('file-tree:trash', async (_e, targetPath: string) => {
    try {
      if (typeof targetPath !== 'string' || !targetPath.trim()) {
        return { ok: false, error: 'invalid-path' };
      }
      const abs = path.resolve(targetPath);
      await shell.trashItem(abs);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // Read file contents for the right-side preview panel (read-only, with size/binary guards)
  ipcMain.handle('fs:read-file', async (_e, filePath: string) => {
    const remote = remoteBackendForEvent(_e);
    if (remote) return remote.fsRead(String(filePath || ''));
    const MAX_PREVIEW_BYTES = 1024 * 1024; // 1MB cap to avoid lag
    try {
      const abs = path.resolve(String(filePath || ''));
      const st = fs.statSync(abs);
      if (!st.isFile()) return { ok: false, error: 'not-a-file' };
      if (st.size > MAX_PREVIEW_BYTES) {
        return { ok: false, error: 'too-large', size: st.size };
      }
      const buf = fs.readFileSync(abs);
      // Simple binary detection: treat NUL in the first 8000 bytes as binary
      const sniff = buf.subarray(0, 8000);
      if (sniff.includes(0)) {
        return { ok: false, error: 'binary', size: st.size };
      }
      return {
        ok: true,
        content: buf.toString('utf-8'),
        size: st.size,
        ext: path.extname(abs).slice(1).toLowerCase(),
        mtimeMs: st.mtimeMs,
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Write a text file (utf8) for the in-app editable preview. Never throws across IPC.
  ipcMain.handle('fs:write-file', async (_e, filePath: string, content: string, expectedMtimeMs?: number) => {
    const remote = remoteBackendForEvent(_e);
    if (remote) {
      if (typeof filePath !== 'string' || filePath.trim() === '') return { ok: false, error: 'invalid-path' };
      if (typeof content !== 'string') return { ok: false, error: 'invalid-content' };
      return remote.fsWrite(filePath, content, expectedMtimeMs);
    }
    try {
      if (typeof filePath !== 'string' || filePath.trim() === '') {
        return { ok: false, error: 'invalid-path' };
      }
      if (typeof content !== 'string') {
        return { ok: false, error: 'invalid-content' };
      }
      const abs = path.resolve(filePath);
      const before = fs.statSync(abs);
      if (!before.isFile()) return { ok: false, error: 'not-a-file' };
      if (typeof expectedMtimeMs === 'number' && Math.abs(before.mtimeMs - expectedMtimeMs) > 1) {
        return { ok: false, error: 'conflict', mtimeMs: before.mtimeMs };
      }
      fs.writeFileSync(abs, content, 'utf-8');
      const after = fs.statSync(abs);
      return { ok: true, mtimeMs: after.mtimeMs };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // ===== Desktop <-> remote file transfer (issue #74) =====
  // Both honor the calling window's active connection via remoteBackendForEvent(): when a
  // remote backend is active the bytes flow over HTTP (base64); on a local connection they
  // are a plain local FS copy/save. 50MB/file cap (no chunking). Never throw across IPC.
  const TRANSFER_MAX_BYTES = 50 * 1024 * 1024;

  // Upload local file(s) to the active connection's destDir. Opens a native multi-select
  // OPEN dialog; for each picked file: read -> (remote ? fsWriteBase64 : local copy) to
  // destDir/<basename>. Files over 50MB are skipped + reported.
  ipcMain.handle(
    'remote:upload-files',
    async (
      _e,
      args: { destDir?: string }
    ): Promise<{ ok: boolean; uploaded: string[]; skipped?: string[]; error?: string }> => {
      try {
        const destDir = String(args?.destDir || '').trim();
        if (!destDir) return { ok: false, uploaded: [], error: 'no-dest-dir' };
        const remote = remoteBackendForEvent(_e);
        const ownerWindow = BrowserWindow.fromWebContents(_e.sender) || (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
        const dialogOptions: Electron.OpenDialogOptions = {
          title: 'Select file(s) to upload',
          buttonLabel: 'Upload',
          properties: ['openFile', 'multiSelections'],
        };
        const result = ownerWindow
          ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
        if (result.canceled || result.filePaths.length === 0) {
          return { ok: false, uploaded: [], error: 'canceled' };
        }

        const uploaded: string[] = [];
        const skipped: string[] = [];
        for (const localPath of result.filePaths) {
          const base = path.basename(localPath);
          try {
            const st = fs.statSync(localPath);
            if (!st.isFile()) { skipped.push(base); continue; }
            if (st.size > TRANSFER_MAX_BYTES) { skipped.push(base); continue; }
            const buf = fs.readFileSync(localPath);
            // Remote destinations use POSIX joins (the remote may be Linux); local copies
            // use the host path module.
            if (remote) {
              const destPath = `${destDir.replace(/\/+$/, '')}/${base}`;
              const r = await remote.fsWriteBase64(destPath, buf.toString('base64'));
              if (!r.ok) { skipped.push(base); continue; }
            } else {
              const destPath = path.join(destDir, base);
              fs.mkdirSync(path.dirname(destPath), { recursive: true });
              fs.writeFileSync(destPath, buf);
            }
            uploaded.push(base);
          } catch {
            skipped.push(base);
          }
        }
        return { ok: uploaded.length > 0, uploaded, skipped };
      } catch (err) {
        return { ok: false, uploaded: [], error: (err as Error).message };
      }
    }
  );

  // Download a file from the active connection to a local path. Reads it as base64
  // (remote ? fsReadBase64 : local read), opens a native SAVE dialog defaulting to the
  // basename, writes the decoded bytes to the chosen path.
  ipcMain.handle(
    'remote:download-file',
    async (
      _e,
      args: { remotePath?: string }
    ): Promise<{ ok: boolean; savedTo?: string; error?: string }> => {
      try {
        const remotePath = String(args?.remotePath || '').trim();
        if (!remotePath) return { ok: false, error: 'no-path' };
        const remote = remoteBackendForEvent(_e);
        const base = remotePath.split(/[/\\]/).pop() || 'download';

        // Resolve file bytes as a Buffer.
        let buf: Buffer;
        if (remote) {
          const r = await remote.fsReadBase64(remotePath);
          if (!r.ok || !r.dataUrl) return { ok: false, error: r.error || 'read-failed' };
          const comma = r.dataUrl.indexOf(',');
          const b64 = comma >= 0 ? r.dataUrl.slice(comma + 1) : r.dataUrl;
          buf = Buffer.from(b64, 'base64');
        } else {
          const abs = path.resolve(remotePath);
          const st = fs.statSync(abs);
          if (!st.isFile()) return { ok: false, error: 'not-a-file' };
          if (st.size > TRANSFER_MAX_BYTES) return { ok: false, error: 'too-large' };
          buf = fs.readFileSync(abs);
        }

        const ownerWindow = BrowserWindow.fromWebContents(_e.sender) || (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
        const saveOptions: Electron.SaveDialogOptions = {
          title: 'Save downloaded file',
          defaultPath: path.join(os.homedir(), base),
        };
        const result = ownerWindow
          ? await dialog.showSaveDialog(ownerWindow, saveOptions)
          : await dialog.showSaveDialog(saveOptions);
        if (result.canceled || !result.filePath) return { ok: false, error: 'canceled' };
        fs.writeFileSync(result.filePath, buf);
        return { ok: true, savedTo: result.filePath };
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
  );

  // Resolve the git branch for a cwd (for the macOS window title). Fast + cheap.
  // Returns the branch name string, or '' for: empty/non-string cwd, not a git repo,
  // detached HEAD (git prints 'HEAD'), or any error. Never throws across IPC.
  ipcMain.handle('git:branch', async (_e, cwd: string) => {
    if (typeof cwd !== 'string' || cwd.trim() === '') return '';
    try {
      const { execFile } = require('child_process') as typeof import('child_process');
      const branch = await new Promise<string>((resolve) => {
        execFile(
          'git',
          ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'],
          { timeout: 2000, windowsHide: true },
          (err, stdout) => {
            if (err) return resolve('');
            resolve(String(stdout || '').trim());
          }
        );
      });
      // Detached HEAD reports 'HEAD' — treat as no branch name.
      return branch === 'HEAD' ? '' : branch;
    } catch {
      return '';
    }
  });

  // Report whether a cwd's git working tree is dirty (has uncommitted changes).
  // Returns true when `git status --porcelain` prints any line; false for an empty
  // tree, a non-repo, an empty/non-string cwd, or any error. Never throws across IPC.
  ipcMain.handle('git:dirty', async (_e, cwd: string) => {
    if (typeof cwd !== 'string' || cwd.trim() === '') return false;
    try {
      const { execFile } = require('child_process') as typeof import('child_process');
      return await new Promise<boolean>((resolve) => {
        execFile(
          'git',
          ['-C', cwd, 'status', '--porcelain'],
          { timeout: 2000, windowsHide: true },
          (err, stdout) => {
            if (err) return resolve(false);
            resolve(String(stdout || '').trim().length > 0);
          }
        );
      });
    } catch {
      return false;
    }
  });

  // Read a bounded binary file as a base64 data URL (for image and PDF previews). Never throws.
  ipcMain.handle('fs:read-file-base64', async (_e, filePath: string) => {
    const remote = remoteBackendForEvent(_e);
    if (remote) return remote.fsReadBase64(String(filePath || ''));
    const MAX_IMAGE_BYTES = 16 * 1024 * 1024; // 16MB cap
    try {
      const abs = path.resolve(String(filePath || ''));
      const st = fs.statSync(abs);
      if (!st.isFile()) return { ok: false, error: 'not-a-file' };
      if (st.size > MAX_IMAGE_BYTES) return { ok: false, error: 'too-large', size: st.size };
      const ext = path.extname(abs).slice(1).toLowerCase();
      const mimeByExt: Record<string, string> = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
        svg: 'image/svg+xml', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon',
        pdf: 'application/pdf',
      };
      const mime = mimeByExt[ext] || 'application/octet-stream';
      const buf = fs.readFileSync(abs);
      return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, size: st.size, ext };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // List a directory's native session history in Claude Code (~/.claude/projects/<encoded>/<uuid>.jsonl)
  ipcMain.handle('claude-sessions:list', (_e, cwd: string) => listResumableSessions(cwd));

  // Verify a session id is actually resumable in the given cwd. Agents store
  // sessions per-cwd (claude/kiro) — resuming in the wrong folder silently
  // starts a FRESH empty session, so the renderer pre-validates and warns.
  // Fail-open: on any error / unknown agent return { exists: true }.
  ipcMain.handle('session:verify-resumable', (_e, agent: string, cwd: string, sessionId: string): { exists: boolean } => {
    try {
      const id = String(sessionId || '').trim();
      if (!id) return { exists: true };
      const a = String(agent || '').trim().toLowerCase();
      console.log(`[verify-resumable] agent=${a} cwd=${cwd} id=${id}`);

      if (a === 'claude') {
        const abs = path.resolve(String(cwd || ''));
        const encoded = abs.replace(/[^a-zA-Z0-9]/g, '-');
        const dir = path.join(os.homedir(), '.claude', 'projects', encoded);
        // If the projects dir for this cwd doesn't exist at all, fail-open:
        // the session may have been discovered via a different path (e.g. kiro).
        if (!fs.existsSync(path.join(os.homedir(), '.claude', 'projects'))) return { exists: true };
        const direct = path.join(dir, `${id}.jsonl`);
        if (fs.existsSync(direct)) return { exists: true };
        if (fs.existsSync(dir)) {
          const found = fs.readdirSync(dir).some((name) => name.includes(id) && name.endsWith('.jsonl'));
          return { exists: found };
        }
        return { exists: false };
      }

      if (a === 'codex') {
        const sessionsRoot = path.join(os.homedir(), '.codex', 'sessions');
        if (!fs.existsSync(sessionsRoot)) return { exists: true };
        const found = (function scan(dir: string, depth: number): boolean {
          if (depth > 5) return false;
          let entries: fs.Dirent[];
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return false; }
          for (const ent of entries) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              if (scan(full, depth + 1)) return true;
            } else if (ent.name.includes(id) && ent.name.endsWith('.jsonl')) {
              return true;
            }
          }
          return false;
        })(sessionsRoot, 0);
        return { exists: found };
      }

      if (a === 'kiro') {
        const file = path.join(os.homedir(), '.kiro', 'sessions', 'cli', `${id}.json`);
        const dir = path.join(os.homedir(), '.kiro', 'sessions', 'cli', id);
        const exists = fs.existsSync(file) || fs.existsSync(dir);
        console.log(`[verify-resumable] kiro: file=${file} fileExists=${fs.existsSync(file)} dir=${dir} dirExists=${fs.existsSync(dir)} → ${exists}`);
        return { exists };
      }

      // copilot / unknown: can't reliably verify — don't block.
      return { exists: true };
    } catch {
      return { exists: true };
    }
  });

  // Projects-first discovery: bucket every AI-CLI session by project folder.
  // LOCAL active connection -> scan local AI-CLI stores (unchanged). REMOTE active connection ->
  // fetch the remote's live + resumable sessions and shape them into the same ProjectEntry[] so
  // the renderer's navigator renders them unchanged (see buildRemoteProjectsList()).
  ipcMain.handle('projects:list', async (
    _e,
    opts?: { extraFolders?: string[]; liveFolders?: string[] },
  ): Promise<ProjectsListResponse> => {
    try {
      const remote = remoteBackendForEvent(_e);
      if (remote) {
        return {
          projects: await buildRemoteProjectsList(remote, connectionIdForEvent(_e), opts?.extraFolders ?? []),
          staleProjectPaths: [],
        };
      }
      return await buildProjectsList(opts?.extraFolders ?? [], opts?.liveFolders ?? []);
    } catch {
      return { projects: [], staleProjectPaths: [] };
    }
  });

  // Archive (soft-hide, reversible, does NOT touch agent data).
  // ========== Connection registry (D2: add/switch remote hosts) ==========
  // All wrapped to never throw across IPC.
  // `active` is reported relative to the CALLING window's binding, so each window's host switcher
  // highlights the host THAT window is viewing (not a single global active host).
  ipcMain.handle('connections:list', (event) => {
    try {
      const boundId = connectionIdForEvent(event);
      return connectionRegistry.list().map((c) => ({
        id: c.id,
        label: c.label,
        kind: c.kind,
        active: c.id === boundId,
      }));
    } catch {
      return [{ id: LOCAL_CONNECTION_ID, label: 'Local', kind: 'local', active: true }];
    }
  });

  ipcMain.handle('connections:add', async (event, opts: { label?: string; baseUrl?: string; token?: string }) => {
    try {
      const { id, label } = await addRemoteConnection({
        label: String(opts?.label || ''),
        baseUrl: String(opts?.baseUrl || ''),
        token: String(opts?.token || ''),
      });
      // Bind the CALLING window to the newly added host (in-place switch).
      bindConnectionToWindow(id, BrowserWindow.fromWebContents(event.sender));
      return { ok: true, id, label };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Bootstrap a remote SSH host: deploy + start the headless backend, then connect to it.
  // Reuses addRemoteConnection so the resulting connection behaves identically to a manual add.
  // The sshHost is stored on the connection so a later version mismatch can trigger a
  // re-bootstrap (re-runs the same script with the current app version).
  ipcMain.handle('connections:bootstrap-ssh-host', async (event, host: string) => {
    try {
      const sshHost = String(host || '').trim();
      if (!sshHost) return { ok: false, error: 'ssh host is required' };
      // Always pin the version (packaged Resources has no derive-version.js fallback).
      // Pass sourceDir only when the resolved remote-bundle dir actually exists, so a dev
      // checkout without a built bundle still falls back to the script's default behavior.
      const bundleDir = resolveRemoteBundleDir();
      const sourceDir = fs.existsSync(bundleDir) ? bundleDir : undefined;
      // Pre-compute the connection id so the ssh -L tunnel (if needed) can be keyed to it.
      // The id is derived from baseUrl, but baseUrl isn't known until after bootstrap. Use a
      // provisional id keyed to the sshHost; addRemoteConnection will re-derive from baseUrl.
      const provisionalId = `remote:ssh:${sshHost.replace(/[^a-zA-Z0-9.:_-]/g, '_')}`;
      const { baseUrl, token } = await bootstrapRemoteHost(sshHost, {
        version: app.getVersion(),
        sourceDir,
        connectionId: provisionalId,
      });
      const { id, label } = await addRemoteConnection({ label: sshHost, baseUrl, token, sshHost });
      // If a tunnel was started under the provisional id, re-key it to the real id.
      if (provisionalId !== id) {
        // The tunnel manager keys by id; since we used a provisional id, the tunnel is under
        // that key. Re-keying isn't supported (the tunnel child is opaque), so just leave it
        // under the provisional id — stopAllSshTunnels() on app quit still cleans it up, and
        // connection removal uses the real id (no tunnel to stop in that case, which is fine).
      }
      bindConnectionToWindow(id, BrowserWindow.fromWebContents(event.sender));
      return { ok: true, id, label, baseUrl };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Re-bootstrap an existing remote connection: re-runs posse-remote-bootstrap.sh with the
  // current app version, then re-pairs. Used when version handshake detects the remote backend
  // is running an older version (or no backend at all). The remote's live 24/7 sessions on the
  // old version keep running (coexist-drain); new sessions land on the new version.
  ipcMain.handle('connections:rebootstrap', async (event, id: string) => {
    try {
      const target = String(id || '');
      const conn = connectionRegistry.get(target);
      if (!conn || conn.kind !== 'remote') return { ok: false, error: 'no-such-remote-connection' };
      if (!conn.sshHost) return { ok: false, error: 'connection has no sshHost (manual add cannot re-bootstrap)' };
      const bundleDir = resolveRemoteBundleDir();
      const sourceDir = fs.existsSync(bundleDir) ? bundleDir : undefined;
      // Stop any existing tunnel for this connection before re-bootstrapping (the new bootstrap
      // may start a fresh tunnel under a new provisional id).
      stopSshTunnel(target);
      const { baseUrl, token } = await bootstrapRemoteHost(conn.sshHost, {
        version: app.getVersion(),
        sourceDir,
        connectionId: target,
      });
      // Re-pair: dispose the old backend client and register a fresh one. The remote daemon
      // keeps running 24/7; this only re-attaches the viewer with the new token (if it changed).
      try { (conn.backend as RemoteServerBackend).dispose?.(); } catch { /* ignore */ }
      connectionRegistry.unregister(target);
      const { id: newId, label } = await addRemoteConnection({ label: conn.label, baseUrl, token, sshHost: conn.sshHost });
      bindConnectionToWindow(newId, BrowserWindow.fromWebContents(event.sender));
      return { ok: true, id: newId, label, baseUrl };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Version handshake: fetch the remote backend's /api/server-info and compare its version to
  // the app's version. Returns { matched: true } or { matched: false, remoteVersion, appVersion,
  // canRebootstrap } so the renderer can prompt the user to re-bootstrap.
  ipcMain.handle('connections:check-version', async (_e, id: string) => {
    try {
      const conn = connectionRegistry.get(String(id || ''));
      if (!conn || conn.kind !== 'remote') return { ok: false, error: 'no-such-remote-connection' };
      const backend = conn.backend as RemoteServerBackend;
      const info = await backend.fetchServerInfo();
      const appVersion = app.getVersion();
      const matched = !!info.version && info.version === appVersion;
      return { ok: true, matched, remoteVersion: info.version || 'unknown', appVersion, canRebootstrap: !!conn.sshHost };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('connections:remove', (_e, id: string) => {
    try {
      removeConnection(String(id || ''));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Bind the CALLING window to a connection (the in-window host switch). Replaces the global
  // "set active" for that window; other windows keep their own binding untouched.
  ipcMain.handle('connections:bind-window', (event, id: string) => {
    try {
      const target = String(id || '');
      if (!connectionRegistry.get(target)) return { ok: false, error: 'no-such-connection' };
      bindConnectionToWindow(target, BrowserWindow.fromWebContents(event.sender));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Back-compat alias: behaves like bind-window (binds the calling window).
  ipcMain.handle('connections:set-active', (event, id: string) => {
    try {
      const target = String(id || '');
      if (!connectionRegistry.get(target)) return { ok: false, error: 'no-such-connection' };
      bindConnectionToWindow(target, BrowserWindow.fromWebContents(event.sender));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Open a NEW window bound to the given connection ("open host in new window"). The remote keeps
  // running 24/7; the new window resolves its sessions/file tree from that connection.
  ipcMain.handle('window:open-with-connection', (_e, id: string) => {
    try {
      const target = String(id || '') || LOCAL_CONNECTION_ID;
      if (!connectionRegistry.get(target)) return { ok: false, error: 'no-such-connection' };
      openWindowWithConnection(target);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Claude subscription OAuth token (chunk F: "use my subscription" for remote agents).
  // status returns ONLY { set, maskedSuffix } — never the full token to the renderer.
  ipcMain.handle('subscription-token:status', () => {
    return subscriptionTokenStatus();
  });

  ipcMain.handle('subscription-token:set', (_e, token: string) => {
    const trimmed = String(token || '').trim();
    if (!trimmed) return { ok: false, error: 'empty-token' };
    try {
      saveSubscriptionToken(trimmed);
      return { ok: true, status: subscriptionTokenStatus() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('subscription-token:clear', () => {
    try {
      clearSubscriptionToken();
      return { ok: true, status: subscriptionTokenStatus() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('session:set-archived', (_e, id: string, archived: boolean) => {
    try {
      setSessionArchived(id, !!archived);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // List currently-archived session ids (for renderer filtering on demand).
  ipcMain.handle('session:list-archived', () => {
    try { return [...loadArchivedSessionIds()]; } catch { return []; }
  });

  // PERMANENT delete: routes to the agent's own backing store. Never throws.
  ipcMain.handle('session:delete', (_e, meta: { id: string; agent: string; sourcePath?: string }) => {
    try {
      const id = String(meta?.id || '');
      const agent = String(meta?.agent || '');
      const sourcePath = String(meta?.sourcePath || '');
      const result = deleteSessionFromStore(agent, id, sourcePath);
      // Once the source is gone, drop any stale archived flag for that id.
      if (result.ok) {
        try { setSessionArchived(id, false); } catch { /* ignore */ }
        removeClosedSessionsByResumeId(id);
        // Also drop any Posse-local history-title override so it cannot re-title a
        // different session that later reuses the same id.
        try { setHistoryTitleOverride(agent, id, ''); } catch { /* ignore */ }
      }
      return result;
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Forward-propagate a sidebar rename of a native history session into the agent's OWN session
  // file, mirroring closed-sessions:rename. Resolves the agent kind from the history row's
  // storeAgent/agent and writes via the shared title writers using the on-disk session id
  // (uuid for Claude / thread id for Codex). Best-effort: never throws across IPC.
  // Copilot/Kiro have no writable session-title format in their own stores, so for those (and any
  // unknown agent) the rename is recorded in Posse's local history-title override map instead —
  // buildProjectsList merges that map onto discovered sessions so the rename survives reloads
  // (the renderer also updates the displayed title immediately).
  ipcMain.handle('history-sessions:rename', (_e, meta: { id: string; agent: string; title: string }) => {
    try {
      const id = String(meta?.id || '').trim();
      const agent = String(meta?.agent || '').trim().toLowerCase();
      const title = String(meta?.title || '').slice(0, 200);
      if (!id || !title) return { ok: false, error: 'missing id or title' };
      if (agent === 'claude') {
        writeClaudeSessionTitle(id, title);
      } else if (agent === 'codex') {
        writeCodexSessionTitle(id, title);
      } else if (agent === 'devin') {
        writeDevinSessionTitle(id, title);
      } else {
        // copilot/kiro/unknown: no agent-store title format to write — persist Posse-local override.
        setHistoryTitleOverride(agent, id, title);
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('remote:add-recent-cwd', (_e, cwd: string) => {
    try { addRemoteRecentCwd(cwd); } catch { /* ignore */ }
    return true;
  });

  // ========== Project path remap (renamed/moved folder → re-attach historical sessions) ==========
  ipcMain.handle('project:remap', (_e, oldPath: string, newPath: string) => {
    try {
      setPathRemap(String(oldPath || ''), String(newPath || ''));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('project:remaps:list', () => {
    try { return loadPathRemaps(); } catch { return {}; }
  });

  ipcMain.handle('project:remap:remove', (_e, oldPath: string) => {
    try {
      removePathRemap(String(oldPath || ''));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // ========== Clipboard image IPC ==========

  ipcMain.handle('clipboard:save-image', async () => {
    const img = clipboard.readImage();
    if (img.isEmpty()) return null;

    if (!fs.existsSync(PASTE_IMAGE_DIR)) {
      fs.mkdirSync(PASTE_IMAGE_DIR, { recursive: true });
    }

    const filename = `paste-${Date.now()}.png`;
    const filePath = path.join(PASTE_IMAGE_DIR, filename);
    fs.writeFileSync(filePath, img.toPNG());
    return filePath;
  });

  // ========== Clipboard file IPC ==========
  ipcMain.handle('clipboard:get-file-path', async () => {
    // Try reading the file URL
    const formats = clipboard.availableFormats();
    if (formats.includes('public.file-url')) {
      const buffer = clipboard.readBuffer('public.file-url');
      const url = buffer.toString('utf8');
      // file-url format: file://localhost/path/to/file or file:///path/to/file
      const match = url.match(/file:\/\/\/?(.+)$/);
      if (match && match[1]) {
        return decodeURIComponent(match[1]);
      }
    }
    return null;
  });

  // ========== File watching IPC ==========

  // Allowlist of common source file extensions
  const SOURCE_FILE_EXTENSIONS = [
    // TypeScript/JavaScript
    '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    // Vue/Uni-app
    '.vue', '.uvue', '.nvue',
    // JSON/YAML
    '.json', '.yaml', '.yml', '.toml',
    // Python
    '.py', '.pyw',
    // Java/Kotlin
    '.java', '.kt', '.kts',
    // Swift/Objective-C
    '.swift', '.m', '.h',
    // Go
    '.go',
    // Rust
    '.rs',
    // HTML/CSS
    '.html', '.htm', '.css', '.scss', '.sass', '.less',
    // Markdown/docs
    '.md', '.mdx', '.txt',
    // Shell
    '.sh', '.bash', '.zsh', '.fish',
    // SQL
    '.sql',
    // Other common source files
    '.xml', '.xaml', '.gradle', '.properties',
  ];

  function isSourceFile(filename: string): boolean {
    const ext = filename.substring(filename.lastIndexOf('.')).toLowerCase();
    return SOURCE_FILE_EXTENSIONS.includes(ext);
  }

  ipcMain.handle('filewatcher:start', (_e, cwd: string) => {
    // Stop the old one
    if (fileWatcher) {
      fileWatcher.close();
      fileWatcher = null;
    }
    watchingCwd = cwd;
    try {
      fileWatcher = fs.watch(cwd, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        // Ignore the .git directory and hidden files
        if (filename.startsWith('.git/') || filename.startsWith('.git\\')) return;
        if (filename.startsWith('.')) return;
        // Ignore common non-source directories
        if (filename.includes('node_modules')) return;
        if (filename.includes('dist/') || filename.includes('dist\\')) return;
        if (filename.includes('build/') || filename.includes('build\\')) return;
        if (filename.includes('out/') || filename.includes('out\\')) return;
        if (filename.includes('__pycache__')) return;
        if (filename.includes('.cache/') || filename.includes('.cache\\')) return;
        // Ignore build artifacts and temporary files
        if (/\.(map|d\.ts|tsbuildinfo|pyc|o|a|dylib|so|class|tmp|temp|swp|swo|bak|log)$/i.test(filename)) return;
        if (/~$/.test(filename)) return;
        // Only show source files (allowlist filtering)
        if (!isSourceFile(filename)) return;
        mainWindow?.webContents.send('filewatcher:change', filename, eventType);
      });
    } catch { /* silently ignore watch failures */ }
  });

  ipcMain.handle('filewatcher:stop', () => {
    if (fileWatcher) {
      fileWatcher.close();
      fileWatcher = null;
      watchingCwd = null;
    }
  });

  ipcMain.handle('filewatcher:open', async (_e, filePath: string): Promise<OpenEditorResult> => {
    return openFileInEditor(filePath);
  });

  ipcMain.handle('filewatcher:select-editor', async () => {
    if (!mainWindow) return null;
    let defaultPath: string;
    let filters: { name: string; extensions: string[] }[];
    if (process.platform === 'win32') {
      defaultPath = 'C:\\Program Files';
      filters = [{ name: 'Executable files', extensions: ['exe'] }];
    } else if (process.platform === 'darwin') {
      defaultPath = '/Applications';
      filters = [{ name: 'Applications', extensions: ['app'] }];
    } else {
      defaultPath = '/usr/bin';
      filters = [];
    }
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Select editor',
      defaultPath,
      filters,
      properties: ['openFile'],
      message: 'Choose the editor to open files with',
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    const editorPath = result.filePaths[0];
    saveEditorPreference(editorPath);
    return editorPath;
  });

  ipcMain.handle('filewatcher:get-editor', () => {
    return loadEditorPreference();
  });

  // Open directory in Finder
  ipcMain.handle('shell:open-folder', (_e, folderPath: string) => {
    shell.showItemInFolder(folderPath);
  });

  // Read directory contents
  ipcMain.handle('fs:read-directory', async (_e, dirPath: string) => {
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      return entries.map(entry => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
      }));
    } catch (error) {
      console.error('Failed to read directory:', error);
      return [];
    }
  });

  // Open file with default app
  ipcMain.handle('shell:open-file', (_e, filePath: string) => {
    shell.openPath(filePath);
  });

  // Open external link
  ipcMain.handle('shell:open-url', (_e, url: string) => {
    shell.openExternal(url);
  });

  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.handle('app:get-build-info', () => ({
    version: app.getVersion(),
    packaged: app.isPackaged,
    sha: buildStamp.sha,
    branch: buildStamp.branch,
    dirty: buildStamp.dirty,
    builtAt: buildStamp.builtAt,
  }));
  ipcMain.handle('terminal-client:get-url', () => getTerminalClientUrl());

  // Check whether the installed build is behind the repo's latest commit.
  // Notify-only: this repo is the source the user builds from, so "behind"
  // means "pull + rebuild". No releases / signing / auto-update involved.
  ipcMain.handle('update:check', async (): Promise<{
    ok: boolean;
    upToDate?: boolean;
    behindBy?: number;
    currentSha?: string;
    latestSha?: string;
    latestUrl?: string;
    error?: string;
  }> => {
    const REPO = 'Fei2-Labs/posse';
    const currentSha = buildStamp.sha;
    const branch = buildStamp.branch || 'main';
    const ghHeaders = { 'User-Agent': 'posse-update-check', Accept: 'application/vnd.github+json' };

    const ghFetch = async (url: string): Promise<Response> => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10000);
      try {
        return await fetch(url, { headers: ghHeaders, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      // 1. Latest commit on the branch.
      const commitRes = await ghFetch(`https://api.github.com/repos/${REPO}/commits/${encodeURIComponent(branch)}`);
      if (!commitRes.ok) {
        return { ok: false, error: `GitHub API error (${commitRes.status})` };
      }
      const commitData = await commitRes.json() as { sha?: string };
      const latestSha = commitData.sha;
      if (!latestSha) {
        return { ok: false, error: 'Could not parse latest commit' };
      }

      const branchUrl = `https://github.com/${REPO}/commits/${branch}`;
      // buildStamp.sha is a SHORT sha — compare via startsWith.
      const shaMatches = latestSha.startsWith(currentSha) || currentSha.startsWith(latestSha);

      // 2. How far behind: compare currentSha...branch → ahead_by.
      try {
        const cmpRes = await ghFetch(
          `https://api.github.com/repos/${REPO}/compare/${encodeURIComponent(currentSha)}...${encodeURIComponent(branch)}`
        );
        if (cmpRes.ok) {
          const cmp = await cmpRes.json() as { ahead_by?: number; html_url?: string };
          const behindBy = typeof cmp.ahead_by === 'number' ? cmp.ahead_by : (shaMatches ? 0 : undefined);
          return {
            ok: true,
            upToDate: behindBy === 0 || shaMatches,
            behindBy,
            currentSha,
            latestSha,
            latestUrl: cmp.html_url || branchUrl,
          };
        }
        // 404 etc: currentSha not on remote (dirty / local-only build).
        // Fall back to a plain sha-equality check.
        return {
          ok: true,
          upToDate: shaMatches,
          behindBy: shaMatches ? 0 : undefined,
          currentSha,
          latestSha,
          latestUrl: branchUrl,
        };
      } catch {
        return {
          ok: true,
          upToDate: shaMatches,
          behindBy: shaMatches ? 0 : undefined,
          currentSha,
          latestSha,
          latestUrl: branchUrl,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    }
  });

  // ========== AI config IPC ==========

  // Apply the manual config directly (saves the preference; no longer calls the removed AI service)
  ipcMain.handle('ai:apply-config', (_e, config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => {
    try {
      fs.writeFileSync(getPreferencePath(), JSON.stringify({
        providerId: '__manual__',
        model: config.model,
        manualConfig: config,
      }));
      invalidateAiPreferenceCache();
    } catch { /* ignore */ }
    return true;
  });

  // Get the currently saved config
  ipcMain.handle('ai:get-current-config', () => {
    const pref = loadAiPreferenceData();
    if (pref.manualConfig) {
      return { ...pref.manualConfig, providerId: pref.providerId };
    }
    return null;
  });

  // Test AI config connectivity
  ipcMain.handle('ai:test-config', async (_e, _config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => {
    return { ok: false, error: 'AI feature has been removed' };
  });

  // ========== Browser-tool policy IPC (issue #109) ==========
  // Global on/off for the agent browser bridge. Read at launch (above) to seed
  // setBrowserBridgeEnabled(); this handler lets the settings UI toggle it live
  // (subsequent ACP sessions pick up the new value, no restart needed).
  ipcMain.handle('browser-bridge:get-enabled', (): boolean => {
    return loadBrowserPolicy().browserBridgeEnabled;
  });

  ipcMain.handle('browser-bridge:set-enabled', (_e, enabled: boolean): boolean => {
    if (typeof enabled !== 'boolean') return false;
    saveBrowserPolicy(enabled);
    setBrowserBridgeEnabled(enabled);
    return true;
  });

  // Get the model provider actually used by the CLI
  ipcMain.handle('cli:get-provider', (_e, presetCommand: string) => {
    return getCliProvider(presetCommand);
  });

  // ========== Claude provider config ==========
  const CLAUDE_PROVIDERS_PATH = path.join(app.getPath('userData'), 'claude-providers.json');

  // Auto-detect custom providers like MiniMax from ~/.claude/settings.json
  function detectClaudeProvidersFromSettings(): any[] {
    const home = os.homedir();
    const settingsPath = path.join(home, '.claude', 'settings.json');
    const detected: any[] = [];

    try {
      if (fs.existsSync(settingsPath)) {
        const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
        const env = settings.env || {};
        const baseUrl = env.ANTHROPIC_BASE_URL || '';
        const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '';
        const model = env.ANTHROPIC_MODEL || env.ANTHROPIC_DEFAULT_SONNET_MODEL || '';

        // If there is a custom baseUrl that is not the default Anthropic, add it as a provider automatically
        if (baseUrl && !baseUrl.includes('api.anthropic.com')) {
          let name = 'Custom';
          let id = 'custom';

          if (baseUrl.includes('minimaxi')) {
            name = 'MiniMax';
            id = 'minimax';
          } else if (baseUrl.includes('deepseek')) {
            name = 'DeepSeek';
            id = 'deepseek';
          } else if (baseUrl.includes('zhipu') || baseUrl.includes('bigmodel')) {
            name = 'GLM (Zhipu)';
            id = 'glm';
          } else if (baseUrl.includes('moonshot')) {
            name = 'Kimi (Moonshot)';
            id = 'kimi';
          } else if (baseUrl.includes('qwen') || baseUrl.includes('dashscope')) {
            name = 'QWEN (Tongyi Qianwen)';
            id = 'qwen';
          } else {
            // Extract the name from the domain
            try {
              const url = new URL(baseUrl);
              const host = url.hostname.replace(/^(api|code)\./, '');
              name = host.split('.')[0].charAt(0).toUpperCase() + host.split('.')[0].slice(1);
              id = name.toLowerCase();
            } catch { /* ignore */ }
          }

          detected.push({
            id,
            name,
            baseUrl,
            apiKey,
            model: model || '',
          });
        }
      }
    } catch { /* ignore */ }

    return detected;
  }

  ipcMain.handle('claude-providers:list', () => {
    try {
      if (fs.existsSync(CLAUDE_PROVIDERS_PATH)) {
        const saved = JSON.parse(fs.readFileSync(CLAUDE_PROVIDERS_PATH, 'utf-8'));
        // Merge auto-detected providers (saved ones take priority)
        const detected = detectClaudeProvidersFromSettings();
        const savedIds = new Set(saved.map((p: any) => p.id));

        // Add detected providers that are not saved
        for (const p of detected) {
          if (!savedIds.has(p.id)) {
            saved.push(p);
          }
        }
        return saved;
      }
    } catch { /* ignore */ }
    // When there is no saved config, return the auto-detected providers
    return detectClaudeProvidersFromSettings();
  });

  ipcMain.handle('claude-providers:save', (_e, providers: any[]) => {
    fs.writeFileSync(CLAUDE_PROVIDERS_PATH, JSON.stringify(providers, null, 2), 'utf-8');
    return true;
  });

  // Renderer proactively fetches remote server info (resolves the race where IPC messages arrive before the renderer loads)
  // Re-fetch Tailscale info each time — Tailscale may come online after the server started,
  // and the cached info from startup would be stale (no tailscaleUrl/tailscaleHttpUrl).
  ipcMain.handle('remote:get-server-info', () => {
    if (cachedRemoteServerInfo) {
      const ts = getTailscaleInfo();
      const tailscaleUrl = ts && ts.dnsName ? `https://${ts.dnsName}` : null;
      const tailscaleHttpUrl = ts && ts.ip ? `http://${ts.ip}:${cachedRemoteServerInfo.port}` : null;
      const updated = {
        ...cachedRemoteServerInfo,
        tailscaleUrl,
        tailscaleHttpUrl,
      };
      // Only update cache + notify if Tailscale info actually changed
      if (tailscaleUrl !== cachedRemoteServerInfo.tailscaleUrl ||
          tailscaleHttpUrl !== cachedRemoteServerInfo.tailscaleHttpUrl) {
        cachedRemoteServerInfo = updated;
        safeSend('remote:server-info', updated);
      }
      return updated;
    }
    return cachedRemoteServerInfo;
  });

  // Called by remote-server: read session status (busy/unread/idle)
  // The renderer syncs status here via IPC
  (global as any).__sessionStatuses = {} as Record<string, string>;
  ipcMain.on('session:sync-status', (_e, statuses: Record<string, string>) => {
    (global as any).__sessionStatuses = statuses;
  });

  // #124: renderer reports the live session it is currently displaying, so main can
  // suppress local desktop alerts when a focused Posse window shows the affected
  // session. Null/clear means no live session is selected (Chat/empty/another host).
  // The signal is one-way (no reply) — it only updates per-window selection state.
  ipcMain.on('notify:selected-session', (event, identity: string | null) => {
    const sender = BrowserWindow.fromWebContents(event.sender);
    if (!sender || sender.isDestroyed()) return;
    const selectedIdentity = typeof identity === 'string' && identity ? identity : null;
    setSelectedSessionForWindow(sender.webContents.id, selectedIdentity);
    // Opening/focusing a session acknowledges its pending Dock attention (#124). A
    // background window's programmatic/tab change is not acknowledgement yet.
    if (sender.isFocused()) acknowledgeSessionAttention(selectedIdentity);
  });

  // #124: local desktop notification/sound policy. Defaults enabled and takes effect
  // immediately. It never gates remote push/iMessage or the macOS Dock attention dot.
  ipcMain.handle('desktop-alerts:get-enabled', (): boolean => {
    return loadDesktopAlertsPolicy().desktopAlertsEnabled;
  });

  ipcMain.handle('desktop-alerts:set-enabled', (_event, enabled: boolean): boolean => {
    if (typeof enabled !== 'boolean') return false;
    saveDesktopAlertsPolicy(enabled);
    return true;
  });

  // ACP mode policy: controls whether ACP-eligible agents open the structured view or a
  // raw PTY terminal on desktop. Mobile always uses ACP for eligible agents.
  ipcMain.handle('acp-mode:get', (): boolean => {
    return loadAcpModePolicy().useAcpForEligibleAgents;
  });

  ipcMain.handle('acp-mode:set', (_event, enabled: boolean): boolean => {
    if (typeof enabled !== 'boolean') return false;
    saveAcpModePolicy(enabled);
    return true;
  });

}

// Auto-update via electron-updater. Reads the GitHub Releases channel files
// (latest-mac.yml / latest.yml) configured in electron-builder.yml's `publish`.
//
// IMPORTANT CAVEAT — macOS signing requirement:
// macOS auto-update (Squirrel.Mac) REQUIRES the app to be code-signed AND
// notarized. An UNSIGNED build (the current state — no certs configured) will
// download the update, but the relaunch fails / Gatekeeper blocks it, so the
// update does not actually apply on mac. The wiring below is correct and is a
// no-op-safe in that case; mac auto-update only becomes functional once
// signing + notarization is set up. Windows (NSIS) auto-update does not need
// signing to function (users just see a SmartScreen prompt).
function initAutoUpdater(): void {
  // Only in packaged builds — dev runs have no release artifacts to update to.
  if (!app.isPackaged) {
    return;
  }
  try {
    autoUpdater.logger = {
      info: (...args: unknown[]) => console.log('[AutoUpdate]', ...args),
      warn: (...args: unknown[]) => console.warn('[AutoUpdate]', ...args),
      error: (...args: unknown[]) => console.error('[AutoUpdate]', ...args),
      debug: () => {},
    } as unknown as typeof autoUpdater.logger;
    // Downloads the update (if any) and notifies the user; never throws into
    // startup — wrapped in try/catch + .catch() so a missing release / offline
    // machine cannot crash or block app launch.
    autoUpdater.checkForUpdatesAndNotify().catch((err) => {
      console.warn('[AutoUpdate] check failed:', err);
    });
  } catch (err) {
    console.warn('[AutoUpdate] init failed:', err);
  }
}

app.whenReady().then(async () => {
  await setupPtyManager();
  installProjectPreviewProtocol();

  // macOS Dock icon — set before creating the window
  const appIcon = loadAppIcon();
  currentAppIcon = appIcon;
  if (appIcon) {
    if (process.platform === 'darwin' && app.dock) {
      app.dock.setIcon(appIcon);
    }
  }
  createTray();

  embeddedBrowserManager = new EmbeddedBrowserManager();
  // Start the agent browser-ops loopback server before any ACP session is created.
  // The ACP client reads this config to build the McpServerStdio entry passed to agents.
  browserOpsServer = await startBrowserOpsServer(embeddedBrowserManager);
  if (browserOpsServer) {
    setBrowserMcpConfig({
      baseUrl: browserOpsServer.baseUrl,
      token: browserOpsServer.token,
    });
    console.info(`[BrowserOps] agent bridge ready on ${browserOpsServer.baseUrl}`);
  } else {
    console.warn('[BrowserOps] agent bridge unavailable (server failed to start)');
  }
  // Start the ChatGPT bridge (#121): a narrow 0600 Unix socket for the `posse chatgpt`
  // CLI. Scoped to ChatGPT ops only — it never exposes general browser control or the
  // POSSE_BROWSER_OPS_TOKEN to the CLI. Shares the #109 ownership lock directly with
  // browserOpsServer (acquireOwner/releaseOwner) so ACP mutations and the CLI conflict fairly.
  if (browserOpsServer) {
    chatgptBridge = await startChatGptBridgeService(embeddedBrowserManager, browserOpsServer);
    if (chatgptBridge) {
      console.info(`[ChatGptBridge] CLI bridge ready on ${chatgptBridge.address}`);
    } else {
      console.warn('[ChatGptBridge] CLI bridge unavailable (server failed to start)');
    }
  } else {
    console.warn('[ChatGptBridge] CLI bridge unavailable (browser ops server not running)');
  }
  // Apply the persisted browser-tool policy (issue #109): gates whether ACP sessions
  // receive the browser MCP server. Default ON; user can disable globally in settings.
  const browserPolicy = loadBrowserPolicy();
  setBrowserBridgeEnabled(browserPolicy.browserBridgeEnabled);
  registerIPC();
  // Broadcast browser ownership changes to every window so the UI can show which
  // agent controls the browser (#109). Null = no agent currently controls it.
  browserOpsServer?.onOwnershipChange((ownerSessionId) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('browser:agent-ownership', ownerSessionId);
    }
  });
  cloudflaredManager = new CloudflaredManager(path.join(__dirname, '../..'));
  createWindow(appIcon);
  // Pre-create the single built-in browser controller so `posse chatgpt` works immediately
  // after app launch, even before the user opens the Inspector Browser tab. The view stays
  // detached/hidden until renderer bounds arrive and reuses persist:posse-browser-default.
  if (mainWindow && !mainWindow.isDestroyed()) embeddedBrowserManager.controllerFor(mainWindow);

  // Check for app updates (packaged builds only; never blocks/crashes startup).
  initAutoUpdater();

  // Start the remote-access server (mobile)
  setAppVersionProvider(() => app.getVersion());
  // The mobile remote-server always serves the LOCAL connection's sessions.
  startRemoteServer(connectionRegistry.local().backend, (sessionInfo) => {
    // The mobile client created a LOCAL session; notify only local-bound desktop windows.
    sendToConnection(LOCAL_CONNECTION_ID, 'pty:remote-created', sessionInfo);
  }, (id) => {
    // The mobile client destroyed a LOCAL session; notify only local-bound desktop windows.
    sendToConnection(LOCAL_CONNECTION_ID, 'pty:exit', id);
  }, (info) => {
    // After the server starts, send the connection info to the renderer for display
    const tunnel = cloudflaredManager?.start();
    const ts = getTailscaleInfo();
    const tailscaleUrl = ts && ts.dnsName ? `https://${ts.dnsName}` : null;
    // Stable Tailscale address: http://<100.x>:<port> (WireGuard-encrypted underneath).
    // Preferred over the dynamic LAN IP and does not depend on `tailscale serve` https.
    const tailscaleHttpUrl = ts && ts.ip ? `http://${ts.ip}:${info.port}` : null;
    const serverInfo: RemoteServerInfoWithTunnel = {
      ...info,
      connectedClients: trayState.connectedClients,
      subscribedSessions: trayState.subscribedSessions,
      publicUrl: tunnel?.url || undefined,
      tunnel,
      tailscaleUrl,
      tailscaleHttpUrl,
    };
    cachedRemoteServerInfo = serverInfo;
    trayState.isOnline = true;
    trayState.lanUrl = serverInfo.lanUrl;
    trayState.publicUrl = serverInfo.publicUrl || null;
    trayState.port = serverInfo.port;
    updateTray();
    safeSend('remote:server-info', serverInfo);
  }, (status) => {
    updateRemoteTrayStatus(status);
    if (cachedRemoteServerInfo) {
      cachedRemoteServerInfo = {
        ...cachedRemoteServerInfo,
        ...status,
      };
    }
  }, listResumableSessions, loadClosedSessions, acpManager);

  // Periodic Tailscale watcher: Tailscale may come online after the server started.
  // Re-check every 10s and push updated server info to the renderer when Tailscale state changes.
  let lastTsUrl: string | null = null;
  let lastTsHttpUrl: string | null = null;
  setInterval(() => {
    if (!cachedRemoteServerInfo) return;
    const ts = getTailscaleInfo();
    const tailscaleUrl = ts && ts.dnsName ? `https://${ts.dnsName}` : null;
    const tailscaleHttpUrl = ts && ts.ip ? `http://${ts.ip}:${cachedRemoteServerInfo.port}` : null;
    if (tailscaleUrl === lastTsUrl && tailscaleHttpUrl === lastTsHttpUrl) return;
    lastTsUrl = tailscaleUrl;
    lastTsHttpUrl = tailscaleHttpUrl;
    cachedRemoteServerInfo = { ...cachedRemoteServerInfo, tailscaleUrl, tailscaleHttpUrl };
    safeSend('remote:server-info', cachedRemoteServerInfo);
  }, 10000);

  // The AI config is already saved in the preference file; no extra restore needed

});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    const win = createWindow(currentAppIcon);
    embeddedBrowserManager?.controllerFor(win);
  }
});

app.on('before-quit', async () => {
  globalShortcut.unregisterAll();
  cloudflaredManager?.stopOwnedProcess();
  // Tear down all ssh -L tunnels so no orphaned ssh processes linger after the app exits.
  stopAllSshTunnels();
  // App shutdown is not a user close: renderer restores these resumable ACP sessions next launch.
  acpManager.destroyAll(false);
  acpOwners.clear();
  windowSelectedSessions.clear();
  attentionSessions.clear();
  refreshDockAttentionBadge();
  browserOpsServer?.close();
  browserOpsServer = null;
  chatgptBridge?.close();
  chatgptBridge = null;
  tray?.destroy();
  tray = null;
});
