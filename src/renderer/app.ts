import { TerminalManager } from './terminal-manager';
import { ChatView } from './chat-view';
import { AcpSessionView, type AcpSessionInfo } from './acp-session-view';
import type { ContentBlock, PermissionOption, SessionConfigOption, SessionUpdate } from '@agentclientprotocol/sdk';
import { createFilePreview, isPreviewableExt, type FilePreview } from './file-preview';
import { getAgentLogo } from './agent-logos';
import { cleanupStaleProjectPersistence, normalizeProjectsListPayload } from './project-persistence';
import { projectLabelSuffixes } from './project-labels';
import { BareOscColorResponseFilter } from './terminal-output-filter';
import { resolveActiveLiveSessionId } from './session-selection';
import {
  parsePersistedAcpForeground,
  parsePersistedActiveAcpSessions,
  type PersistedAcpForeground,
  type PersistedActiveAcpSession,
} from './acp-session-state';
import {
  loadConversationPreferences,
  saveConversationPreferences,
  type ConversationPreferences,
} from './conversation-preferences';
import QRCode from 'qrcode';
import { APP_THEMES } from '../shared/app-themes';
import {
  agentFamilyMatchesTab,
  projectVisibleForAgent,
  visibleAgentFamilies,
} from './sidebar-agent-filter';

// Image extensions handled by the inline preview.
function isImageExt(ext: string): boolean {
  return ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico'].includes(ext.toLowerCase());
}

let remoteServerInfo: { lanUrl: string; token: string; port: number; publicUrl?: string; tunnel?: { running: boolean; url: string; message?: string }; tailscaleUrl?: string | null; tailscaleHttpUrl?: string | null } | null = null;

// Inline Lucide-style monochrome icons (16px, stroke=currentColor). Set via innerHTML on buttons.
const ICON: Record<string, string> = {
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>',
  folderOpen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2"/></svg>',
  chevron: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5v14"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>',
  pencil: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5M14 11v5"/></svg>',
  resume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 14-4-4 4-4"/><path d="M5 10h8a6 6 0 0 1 6 6v2"/></svg>',
  archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v13h16V8M10 12h4"/></svg>',
  archiveRestore: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v13h16V8M9 15l3-3 3 3M12 12v5"/></svg>',
  collapse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M3 12h18M3 18h18"/></svg>',
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  sort: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5h10M11 9h7M11 13h4M3 17l3 3 3-3M6 18V4"/></svg>',
  activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  checkSquare: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>',
};

type OpenEditorResult = { ok: true } | { ok: false; error: string };

type EmbeddedBrowserState = {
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

type BrowserTabSummary = {
  id: string;
  url: string;
  title: string;
  faviconUrl?: string;
  profileId: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  security: 'secure' | 'local' | 'insecure' | 'neutral';
  error?: string;
  openerTabId?: string;
  isPopup: boolean;
  hasDownload: boolean;
  agentControlled: boolean;
};

type BrowserTabsState = {
  tabs: BrowserTabSummary[];
  activeTabId: string | null;
  agentControlledTabId: string | null;
  closedTabCount: number;
};

type BrowserHistoryEntryView = {
  id: string;
  url: string;
  title: string;
  origin: string;
  visitedAt: number;
};

type PtySessionInfo = {
  id: string;
  title: string;
  themeId: string;
  cwd: string;
  displayName: string;
  provider?: string | null;
  rawBuffer?: string;
  agentSessionId?: string | null;
  resumeId?: string | null;
  lastActivityMs?: number;
};

type AcpClosedSessionMetadata = {
  title: string;
  cwd: string;
  presetCommand: string;
  resumeId: string;
  resumeCommand: string;
};

declare global {
  interface Window {
    posse: {
      setWindowTitle: (title: string) => void;
      createPty: (cwd: string, presetCommand: string, themeId: string, providerEnv?: Record<string, string>, useSubscription?: boolean) => Promise<PtySessionInfo>;
      subscriptionTokenStatus: () => Promise<{ set: boolean; maskedSuffix?: string }>;
      subscriptionTokenSet: (token: string) => Promise<{ ok: boolean; error?: string; status?: { set: boolean; maskedSuffix?: string } }>;
      subscriptionTokenClear: () => Promise<{ ok: boolean; error?: string; status?: { set: boolean; maskedSuffix?: string } }>;
      writePty: (id: string, data: string) => void;
      resizePty: (id: string, cols: number, rows: number) => void;
      destroyPty: (id: string) => void;
      deletePty: (id: string) => Promise<{ ok: boolean; terminated: boolean; error?: string }>;
      renamePty: (id: string, title: string) => void;
      regenerateTitle: (id: string) => Promise<void>;
      getSessions: () => Promise<PtySessionInfo[]>;
      daemonRestart: () => Promise<{ ok: boolean; error?: string }>;
      selectFolder: (currentPath?: string) => Promise<string | null>;
      projectCreateGithubRepo: (opts: { name: string; visibility: 'private' | 'public'; parentDir: string }) => Promise<{ ok: boolean; path?: string; error?: string }>;
      sshListHosts: () => Promise<Array<{ host: string; hostName?: string; user?: string }>>;
      fileTreeListDir: (dirPath: string) => Promise<Array<{ name: string; path: string; isDir: boolean }>>;
      fileTreeTrash: (p: string) => Promise<{ ok: boolean; error?: string }>;
      readFile: (filePath: string) => Promise<{ ok: boolean; content?: string; size?: number; ext?: string; mtimeMs?: number; error?: string }>;
      writeFile: (filePath: string, content: string, expectedMtimeMs?: number) => Promise<{ ok: boolean; error?: string; mtimeMs?: number }>;
      readFileBase64: (filePath: string) => Promise<{ ok: boolean; dataUrl?: string; size?: number; ext?: string; error?: string }>;
      inspectorRegisterProjectRoot: (rootPath: string) => Promise<{ ok: boolean; token?: string; rootName?: string; error?: string }>;
      inspectorProjectPreviewUrl: (token: string, relativePath: string) => Promise<{ ok: boolean; url?: string; error?: string }>;
      inspectorGitStatus: (rootPath: string) => Promise<{
        ok: boolean; error?: string; notARepo?: boolean;
        branch?: string; ahead?: number; behind?: number;
        files?: Array<{ path: string; group: 'staged' | 'unstaged' | 'untracked' | 'conflicted'; code: string; oldPath?: string }>;
      }>;
      inspectorGitDiff: (rootPath: string, relPath: string, staged: boolean, untracked: boolean) => Promise<{ ok: boolean; error?: string; diff?: string; truncated?: boolean }>;
      browserSetBounds: (bounds: { x: number; y: number; width: number; height: number; visible: boolean }) => void;
      browserGetState: () => Promise<EmbeddedBrowserState | null>;
      browserGetTabs: () => Promise<BrowserTabsState | null>;
      browserCreateTab: (input?: string, profileId?: string) => Promise<{ ok: boolean; error?: string }>;
      browserActivateTab: (tabId: string) => Promise<boolean>;
      browserCloseTab: (tabId: string, force?: boolean) => Promise<{ ok: boolean; confirm?: 'form' | 'download'; error?: string }>;
      browserDuplicateTab: (tabId: string) => Promise<{ ok: boolean }>;
      browserReorderTab: (tabId: string, toIndex: number) => Promise<boolean>;
      browserReopenTab: () => Promise<{ ok: boolean }>;
      browserHistoryList: (profileId: string, query?: string) => Promise<BrowserHistoryEntryView[]>;
      browserHistoryDelete: (profileId: string, entryId: string) => Promise<boolean>;
      browserHistoryClearRange: (profileId: string, from?: number, to?: number) => Promise<number>;
      browserHistoryClearAll: (profileId: string) => Promise<number>;
      browserNavigate: (input: string) => Promise<{ ok: boolean; error?: string }>;
      browserCredentialCandidates: () => Promise<{ ok: boolean; code?: string; candidates?: Array<{ token: string; id: string; name: string; username?: string; folder?: string; organization?: string; collection?: string; match: 'exact-origin' | 'same-host' | 'search'; offItemOrigin: boolean }> }>;
      browserCredentialSearch: (query: string) => Promise<{ ok: boolean; code?: string; candidates?: Array<{ token: string; id: string; name: string; username?: string; folder?: string; organization?: string; collection?: string; match: 'exact-origin' | 'same-host' | 'search'; offItemOrigin: boolean }> }>;
      browserCredentialFillLogin: (token: string) => Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>;
      browserCredentialFillTotp: (token: string, autoSubmit: boolean) => Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>;
      browserCredentialAcknowledgeOffOrigin: (token: string) => Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>;
      browserCredentialRemember: (token: string) => Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>;
      browserCredentialMappingsList: () => Promise<{ ok: boolean; code?: string; mappings?: Array<{ origin: string; itemId: string; name: string; username?: string }> }>;
      browserCredentialMappingRemove: (origin: string) => Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>;
      browserBack: () => void;
      browserForward: () => void;
      browserReloadOrStop: () => void;
      browserOpenExternal: (input?: string) => Promise<{ ok: boolean; error?: string }>;
      browserOpenDevTools: () => void;
      browserClearProfile: () => Promise<{ ok: boolean; error?: string }>;
      browserResolvePermission: (requestId: string, allow: boolean) => Promise<boolean>;
      onBrowserState: (cb: (state: EmbeddedBrowserState) => void) => void;
      onBrowserTabs: (cb: (state: BrowserTabsState) => void) => void;
      onBrowserPermission: (cb: (request: { id: string; permission: string; origin: string }) => void) => void;
      remoteUploadFiles: (args: { destDir: string }) => Promise<{ ok: boolean; uploaded: string[]; skipped?: string[]; error?: string }>;
      remoteDownloadFile: (args: { remotePath: string }) => Promise<{ ok: boolean; savedTo?: string; error?: string }>;
      gitBranch: (cwd: string) => Promise<string>;
      gitDirty: (cwd: string) => Promise<boolean>;
      claudeSessionsList: (cwd: string) => Promise<Array<{ id: string; title: string; cwd: string; mtimeMs: number; agent: 'claude' | 'codex'; resumeCommand: string }>>;
      projectsList: (extra?: { extraFolders?: string[]; liveFolders?: string[] }) => Promise<{
        projects: Array<{
        path: string;
        name: string;
        aliases: string[];
        agents: Array<{
          agent: 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';
          sessions: Array<{ id: string; title: string; mtimeMs: number; resumeCommand: string; agent: 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin'; sourcePath: string; archived?: boolean; cwd?: string }>;
        }>;
        lastActiveMs: number;
        }>;
        staleProjectPaths: string[];
      } | BackendProject[]>;
      sessionSetArchived: (id: string, archived: boolean) => Promise<{ ok: boolean; error?: string }>;
      sessionListArchived: () => Promise<string[]>;
      sessionDelete: (meta: { id: string; agent: string; sourcePath?: string }) => Promise<{ ok: boolean; error?: string }>;
      historySessionsRename: (meta: { id: string; agent: string; title: string }) => Promise<{ ok: boolean; error?: string }>;
      projectRemap: (oldPath: string, newPath: string) => Promise<{ ok: boolean; error?: string }>;
      projectRemapsList: () => Promise<Record<string, string>>;
      projectRemapRemove: (oldPath: string) => Promise<{ ok: boolean; error?: string }>;
      remoteAddRecentCwd: (cwd: string) => Promise<boolean>;
      verifyResumable: (agent: string, cwd: string, sessionId: string) => Promise<{ exists: boolean }>;
      onPtyData: (cb: (id: string, data: string) => void) => void;
      onTitleUpdate: (cb: (id: string, title: string) => void) => void;
      onPtyExit: (cb: (id: string) => void) => void;
      onDaemonRestarted: (cb: () => void) => void;
      onRemoteCreated: (cb: (sessionInfo: PtySessionInfo) => void) => void;
      onRemoteServerInfo: (cb: (info: { lanUrl: string; token: string; port: number; publicUrl?: string; tunnel?: { running: boolean; url: string; message?: string }; tailscaleUrl?: string | null; tailscaleHttpUrl?: string | null }) => void) => void;
      getRemoteServerInfo: () => Promise<{ lanUrl: string; token: string; port: number; publicUrl?: string; tunnel?: { running: boolean; url: string; message?: string }; tailscaleUrl?: string | null; tailscaleHttpUrl?: string | null } | null>;
      clipboardSaveImage: () => Promise<string | null>;
      clipboardGetFilePath: () => Promise<string | null>;
      // File watcher API
      filewatcherStart: (cwd: string) => Promise<void>;
      filewatcherStop: () => Promise<void>;
      filewatcherOpen: (filePath: string) => Promise<OpenEditorResult>;
      filewatcherSelectEditor: () => Promise<string | null>;
      filewatcherGetEditor: () => Promise<string | null>;
      openFolder: (folderPath: string) => Promise<void>;
      openUrl: (url: string) => Promise<void>;
      getAppVersion: () => Promise<string>;
      getBuildInfo: () => Promise<{ version: string; packaged: boolean; sha: string; branch: string; dirty: boolean; builtAt: string }>;
      checkForUpdates: () => Promise<{ ok: boolean; upToDate?: boolean; behindBy?: number; currentSha?: string; latestSha?: string; latestUrl?: string; error?: string }>;
      getTerminalClientUrl: () => Promise<string>;
      onFileChange: (cb: (filename: string, eventType: string) => void) => void;
      // AI config API
      aiApplyConfig: (config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => Promise<boolean>;
      aiTestConfig: (config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => Promise<{ ok: boolean; error?: string; response?: string }>;
      aiGetCurrentConfig: () => Promise<{ apiFormat: string; baseUrl: string; apiKey: string; model: string; providerId: string | null } | null>;
      // #124: local Electron notification + OS-managed sound preference.
      desktopAlertsGetEnabled: () => Promise<boolean>;
      desktopAlertsSetEnabled: (enabled: boolean) => Promise<boolean>;
      acpModeGet: () => Promise<boolean>;
      acpModeSet: (enabled: boolean) => Promise<boolean>;
      getCliProvider: (presetCommand: string) => Promise<string | null>;
      // Claude provider config
      claudeProvidersList: () => Promise<Array<{ id: string; name: string; baseUrl: string; apiKey: string; model?: string }>>;
      claudeProvidersSave: (providers: Array<{ id: string; name: string; baseUrl: string; apiKey: string; model?: string }>) => Promise<boolean>;
      // File operations
      openFile: (filePath: string) => Promise<void>;
      readDirectory: (dirPath: string) => Promise<Array<{ name: string; isDirectory: boolean; isFile: boolean }>>;
      // Session status sync
      syncSessionStatus: (statuses: Record<string, string>) => void;
      // #124: report the live session this window is currently displaying, so main
      // can suppress local desktop alerts when a focused Posse window shows it.
      notifySelectedSession: (identity: string | null) => void;
      // Closed sessions
      closedSessionsList: () => Promise<Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>>;
      closedSessionsRemove: (id: string) => Promise<Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>>;
      closedSessionsRename: (id: string, title: string) => Promise<Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>>;
      closedSessionsClear: () => Promise<Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>>;
      onClosedSessionsUpdate: (cb: (sessions: Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>) => void) => void;
      onCloseCurrentSession: (cb: () => void) => void;
      // Connections (remote host add/switch)
      connectionsList: () => Promise<Array<{ id: string; label: string; kind: 'local' | 'remote'; active: boolean }>>;
      connectionsAdd: (opts: { label?: string; baseUrl: string; token: string }) => Promise<{ ok: boolean; id?: string; label?: string; error?: string }>;
      connectionsBootstrapSshHost: (host: string) => Promise<{ ok: boolean; id?: string; label?: string; baseUrl?: string; error?: string }>;
      connectionsRebootstrap: (id: string) => Promise<{ ok: boolean; id?: string; label?: string; baseUrl?: string; error?: string }>;
      connectionsCheckVersion: (id: string) => Promise<{ ok: boolean; matched?: boolean; remoteVersion?: string; appVersion?: string; canRebootstrap?: boolean; error?: string }>;
      connectionsRemove: (id: string) => Promise<{ ok: boolean; error?: string }>;
      connectionsSetActive: (id: string) => Promise<{ ok: boolean; error?: string }>;
      connectionsBindWindow: (id: string) => Promise<{ ok: boolean; error?: string }>;
      windowOpenWithConnection: (id: string) => Promise<{ ok: boolean; error?: string }>;
      onConnectionChanged: (cb: (id: string) => void) => void;
      // Status-dot debug logger (permanent, default-OFF, zero-cost when off)
      debugStatusEnabled: () => Promise<boolean>;
      debugStatusLog: (line: string) => void;
      // ACP (Agent Client Protocol)
      acpCheck: (presetCommand: string) => Promise<boolean>;
      acpCreate: (id: string, agentLabel: string, cwd: string, providerEnv?: Record<string, string>) => Promise<AcpSessionInfo>;
      acpPrompt: (id: string, content: string | ContentBlock[]) => Promise<boolean>;
      acpCancel: (id: string) => Promise<boolean>;
      acpSetConfigOption: (id: string, configId: string, value: string | boolean) => Promise<SessionConfigOption[]>;
      acpInfo: (id: string) => Promise<AcpSessionInfo | null>;
      acpDestroy: (id: string, closedSession?: AcpClosedSessionMetadata) => Promise<boolean>;
      acpDelete: (id: string) => Promise<{ ok: boolean; terminated: boolean; error?: string }>;
      acpLoad: (id: string, agentLabel: string, cwd: string, acpSessionId: string, providerEnv?: Record<string, string>) => Promise<AcpSessionInfo>;
      acpDrainReplay: (id: string) => Promise<SessionUpdate[]>;
      acpResolvePermission: (id: string, toolCallId: string, outcome: string, optionId?: string) => Promise<boolean>;
      onAcpUpdate: (cb: (id: string, update: SessionUpdate) => void) => void;
      onAcpStatus: (cb: (id: string, info: Partial<AcpSessionInfo>) => void) => void;
      onAcpPermission: (cb: (id: string, request: { toolCallId: string; toolName: string; options: PermissionOption[] }) => void) => void;
    };
  }
}

// State
const savedCwd = localStorage.getItem('posse_cwd') || '';
let currentCwd = savedCwd;
let lastPreset = localStorage.getItem('posse_preset') || '';
let conversationPreferences = loadConversationPreferences();

// ACP mode policy (server-side persisted). When false, ACP-eligible agents open as raw PTY
// terminals on desktop. Loaded at startup; refreshed when the Settings toggle changes.
// Mobile always uses ACP for eligible agents regardless of this setting.
let useAcpForEligibleAgents = true;
void window.posse.acpModeGet().then((v) => { useAcpForEligibleAgents = v; }).catch(() => { /* default true */ });
// One-time cleanup: remove the stale legacy Loop config from previous versions.
const LEGACY_LOOP_STORAGE_KEY = ['posse', 'auto', 'continue'].join('_');
try { localStorage.removeItem(LEGACY_LOOP_STORAGE_KEY); } catch { /* ignore */ }
const sessionTitles: Map<string, string> = new Map();
const sessionThemes: Map<string, string> = new Map();
const sessionUpdateTimes: Map<string, number> = new Map();
const sessionCreateTimes: Map<string, number> = new Map();
// Session working directory
const sessionCwds: Map<string, string> = new Map();
// Session display name (e.g. Claude auto, Codex)
const sessionDisplayNames: Map<string, string> = new Map();
// Actual model provider used by the session (e.g. MiniMax, GLM, Anthropic)
const sessionProviders: Map<string, string> = new Map();
const terminalOutputFilters: Map<string, BareOscColorResponseFilter> = new Map();
const terminalOutputFlushTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
const TERMINAL_OUTPUT_FILTER_FLUSH_DELAY_MS = 50;
// Live PTY -> the agent's on-disk session id (uuid). Used to dedup a live session against its
// on-disk history row, and to focus (not duplicate) an already-open session on resume.
const sessionAgentId: Map<string, string> = new Map();
// Live PTY -> the agent session uuid used as the canonical dedup key across the three session
// sources (live / closed / on-disk history). Mirrors sessionAgentId but kept separately so the
// dedup survives an app reload even if sessionAgentId is repopulated lazily.
const sessionResumeId: Map<string, string> = new Map();
// In-flight resume guards keyed by resumeId/uuid. A resume is async: dedup via
// sessionResumeId only works AFTER createPty resolves. Two rapid clicks on the same
// row both pass the pre-spawn dedup check and spawn two Devin/agent processes — which
// the agent's own session lock then rejects ("already open in another process"). This
// map holds the live Promise for the first restore so concurrent callers await it.
const restoreInFlight: Map<string, Promise<string | null>> = new Map();
// Custom provider ID used by each session (to restore selection when switching terminals)
const sessionClaudeProviderIds: Map<string, string> = new Map();

// ========== Chat session state ==========
const chatViews: Map<string, ChatView> = new Map();
const chatSessionTitles: Map<string, string> = new Map(); // chat session id → title
const chatSessionCreateTimes: Map<string, number> = new Map();
let activeChatId: string | null = null;

// ========== ACP session state ==========
const acpViews: Map<string, AcpSessionView> = new Map();
const acpSessionIds: Set<string> = new Set(); // sessions that are ACP (not PTY)
const durableAcpSessionIds: Set<string> = new Set();
const acpPresetCommands: Map<string, string> = new Map();
// PTY session → original preset command, captured at create/restore time so a restart
// (#112) can relaunch the same agent in the same cwd. ACP sessions use acpPresetCommands.
const ptyPresetCommands: Map<string, string> = new Map();
let activeAcpId: string | null = null;
const LAST_FOREGROUND_SESSION_KEY = 'posse_last_foreground_session';
const ACTIVE_ACP_SESSIONS_KEY = 'posse_active_acp_sessions_v1';
const acpPersistTimers = new Map<string, number>();

function loadPersistedActiveAcpSessions(): PersistedActiveAcpSession[] {
  try { return parsePersistedActiveAcpSessions(localStorage.getItem(ACTIVE_ACP_SESSIONS_KEY)); }
  catch { return []; }
}

function writePersistedActiveAcpSessions(sessions: PersistedActiveAcpSession[]): void {
  try { localStorage.setItem(ACTIVE_ACP_SESSIONS_KEY, JSON.stringify(sessions)); } catch { /* ignore */ }
}

function persistActiveAcpSession(id: string): void {
  if (!durableAcpSessionIds.has(id)) return;
  const sessionId = sessionResumeId.get(id);
  const presetCommand = acpPresetCommands.get(id);
  const cwd = sessionCwds.get(id);
  if (!sessionId || !presetCommand || !cwd) return;
  const next: PersistedActiveAcpSession = {
    kind: 'acp',
    presetCommand,
    sessionId,
    cwd,
    displayName: sessionDisplayNames.get(id) || presetCommand,
    title: sessionTitles.get(id) || '',
    createdAt: sessionCreateTimes.get(id) || Date.now(),
    updatedAt: sessionUpdateTimes.get(id) || Date.now(),
  };
  const sessions = loadPersistedActiveAcpSessions()
    .filter(item => !(item.sessionId === sessionId && item.presetCommand === presetCommand && item.cwd === cwd));
  sessions.push(next);
  writePersistedActiveAcpSessions(sessions);
}

function schedulePersistActiveAcpSession(id: string): void {
  const existing = acpPersistTimers.get(id);
  if (existing !== undefined) window.clearTimeout(existing);
  acpPersistTimers.set(id, window.setTimeout(() => {
    acpPersistTimers.delete(id);
    persistActiveAcpSession(id);
  }, 400));
}

function removePersistedActiveAcpSession(id: string): void {
  const sessionId = sessionResumeId.get(id);
  const presetCommand = acpPresetCommands.get(id);
  const cwd = sessionCwds.get(id);
  if (!sessionId) return;
  writePersistedActiveAcpSessions(loadPersistedActiveAcpSessions().filter(item =>
    !(item.sessionId === sessionId && item.presetCommand === presetCommand && item.cwd === cwd)
  ));
}

function saveAcpForeground(id: string): void {
  if (!durableAcpSessionIds.has(id)) return;
  const sessionId = sessionResumeId.get(id);
  const presetCommand = acpPresetCommands.get(id);
  const cwd = sessionCwds.get(id);
  if (!sessionId || !presetCommand || !cwd) return;
  const foreground: PersistedAcpForeground = {
    kind: 'acp',
    presetCommand,
    sessionId,
    cwd,
    displayName: sessionDisplayNames.get(id) || presetCommand,
    title: sessionTitles.get(id) || '',
  };
  try { localStorage.setItem(LAST_FOREGROUND_SESSION_KEY, JSON.stringify(foreground)); } catch { /* ignore */ }
  persistActiveAcpSession(id);
}

function clearSavedAcpForeground(): void {
  try { localStorage.removeItem(LAST_FOREGROUND_SESSION_KEY); } catch { /* ignore */ }
}

// ========== Closed sessions (resumable) ==========
interface ClosedSessionInfo {
  id: string;
  title: string;
  cwd: string;
  presetCommand: string;
  resumeId: string;
  resumeCommand: string;
  displayName: string;
  closedAt: number;
}
let closedSessions: ClosedSessionInfo[] = [];
let closedSessionsCollapsed = false;

// Native agent session history (Claude / Codex) for the currently opened directory
type ClaudeHistorySession = { id: string; title: string; cwd: string; mtimeMs: number; agent: 'claude' | 'codex'; resumeCommand: string;
  // Routing for sidebar archive/delete. `storeAgent` is the true backend agent (kiro/copilot too,
  // which `agent` above cannot represent); `sourcePath` locates the backing file; `archived` is
  // the Posse-internal soft-hide flag from the backend.
  storeAgent?: ProjectsAgentId; sourcePath?: string; archived?: boolean;
  parentSessionId?: string; subagentRole?: string; subagentPath?: string;
  completed?: boolean;
  children?: ClaudeHistorySession[] };
let claudeHistorySessions: ClaudeHistorySession[] = [];
let claudeHistoryCollapsed = false;
let claudeHistoryCwd = '';
// Canonical keys of history sessions confirmed gone (resume → not-found). The backend
// projects:list still lists them until the agent prunes its on-disk index, so suppress
// them in collectProjectSessions so the dead row does not reappear on the next render.
const removedHistoryKeys = new Set<string>();

// ========== Show Archived (per-project toggle, persisted in localStorage) ==========
// Off by default: archived sessions are hidden from a project's list. Keyed by normalized cwd.
const SHOW_ARCHIVED_KEY = 'posse_show_archived_projects';
let showArchivedProjects: Set<string> = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(SHOW_ARCHIVED_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.map((x: unknown) => String(x)) : []);
  } catch { return new Set(); }
})();
function isShowArchived(normalizedKey: string): boolean {
  return showArchivedProjects.has(canonicalProjectKey(normalizedKey));
}
function setShowArchived(projPath: string, on: boolean): void {
  const key = canonicalProjectKey(projPath);
  if (on) showArchivedProjects.add(key); else showArchivedProjects.delete(key);
  try { localStorage.setItem(SHOW_ARCHIVED_KEY, JSON.stringify([...showArchivedProjects])); } catch { /* ignore */ }
  renderSessionList();
}

// Archive / un-archive a session (Posse-internal soft-hide, no confirm, no agent-data change).
async function toggleArchiveSession(s: ClaudeHistorySession): Promise<void> {
  const next = !s.archived;
  try {
    const res = await window.posse.sessionSetArchived(s.id, next);
    if (!res || !res.ok) { console.error('archive toggle failed', res?.error); return; }
  } catch (err) {
    console.error('archive toggle failed', err);
    return;
  }
  // Reflect immediately, then re-pull backend so the archived flag is authoritative.
  s.archived = next;
  await refreshProjectsData();
}

function storeAgentFromCommand(command: string): ProjectsAgentId | null {
  const normalized = String(command || '').trim().toLowerCase();
  if (/^claude\b/.test(normalized)) return 'claude';
  if (/^codex\b/.test(normalized)) return 'codex';
  if (/^kiro/.test(normalized)) return 'kiro';
  if (/^copilot\b/.test(normalized)) return 'copilot';
  if (/^devin\b/.test(normalized)) return 'devin';
  return null;
}

function removePinnedSession(key: string): void {
  if (!key || !pinnedSessions.delete(key)) return;
  savePinnedSessions();
}

// Confirm-free delete of a closed (resumable) session. Shared by the per-row delete
// button and the sidebar's batch delete (#115) so both apply identical semantics:
// remove from the agent's own store, drop the pin, forget the Posse-side row.
async function deleteClosedSessionNow(cs: ClosedSessionInfo): Promise<{ ok: boolean; error?: string }> {
  const agent = storeAgentFromCommand(cs.presetCommand);
  if (cs.resumeId && agent) {
    try {
      const result = await window.posse.sessionDelete({ id: cs.resumeId, agent });
      if (!result.ok) return { ok: false, error: result.error || 'unknown error' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    removedHistoryKeys.add(conversationKey(cs.resumeId));
  }
  removePinnedSession(closedSessionPinKey(cs));
  closedSessions = await window.posse.closedSessionsRemove(cs.id);
  return { ok: true };
}

async function deleteClosedSession(cs: ClosedSessionInfo): Promise<void> {
  const agent = storeAgentFromCommand(cs.presetCommand);
  const ok = await confirmDangerDialog(
    'Delete session permanently?',
    `This permanently deletes "${cs.title || cs.resumeId || 'Session'}"${agent ? ` from ${AGENT_ID_LABEL[agent]}'s session store` : ''}. This cannot be undone.`,
    'Delete',
  );
  if (!ok) return;
  const result = await deleteClosedSessionNow(cs);
  if (!result.ok) {
    showToast(`Delete failed: ${result.error || 'unknown error'}`, 4000);
    return;
  }
  renderSessionList();
  await refreshProjectsData();
}

// Confirm-free delete of a native agent history session (see deleteClosedSessionNow).
async function deleteHistorySessionNow(s: ClaudeHistorySession): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await window.posse.sessionDelete({
      id: s.id,
      agent: s.storeAgent || s.agent,
      sourcePath: s.sourcePath,
    });
    if (!res || !res.ok) {
      console.error('session delete failed', res?.error);
      return { ok: false, error: res?.error || 'unknown error' };
    }
  } catch (err) {
    console.error('session delete failed', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  removePinnedSession(historySessionPinKey(s));
  removedHistoryKeys.add(conversationKey(s.id));
  return { ok: true };
}

// PERMANENT delete: confirm dialog gate (mandatory) → route to the agent's own store.
async function deleteHistorySession(s: ClaudeHistorySession): Promise<void> {
  const ok = await confirmDangerDialog(
    'Delete session permanently?',
    `This permanently deletes "${s.title || s.id}" from ${AGENT_ID_LABEL[s.storeAgent || 'claude'] || 'the agent'}'s own session store. This cannot be undone.`,
    'Delete'
  );
  if (!ok) return;
  const result = await deleteHistorySessionNow(s);
  if (!result.ok) {
    showToast(`Delete failed: ${result.error || 'unknown error'}`, 4000);
    return;
  }
  // Drop the dead row locally, then re-pull backend.
  await refreshProjectsData();
}

// ========== Project navigator (Codex-style) ==========
interface ProjectEntry {
  path: string;
  pinned: boolean;
  addedAt: number;
  name?: string; // optional display-name override
}
const PROJECTS_STORAGE_KEY = 'posse_projects';
let projects: ProjectEntry[] = loadProjects();

// ========== Projects panel sort + search (Codex-style toolbar) ==========
type ProjectSortMode = 'recent' | 'name';
const PROJECT_SORT_STORAGE_KEY = 'posse_project_sort';
function loadProjectSort(): ProjectSortMode {
  const raw = localStorage.getItem(PROJECT_SORT_STORAGE_KEY);
  return raw === 'name' ? 'name' : 'recent';
}
let projectSortMode: ProjectSortMode = loadProjectSort();
// Live, lower-cased search query. Empty => no filtering, persisted collapse state is honored.
let projectSearchQuery = '';

// ========== Active Sessions section-local grouping (#53, #98) ==========
// Independent from projectSortMode above: this controls how the flattened "Active Sessions"
// rows are grouped/ordered — Copilot-style "Group by": Last updated (flat recency), Project,
// or Status. Not to be confused with the Projects-section folder sort.
type ActiveSessionGroupMode = 'recent' | 'project' | 'status';
const ACTIVE_SESSION_SORT_STORAGE_KEY = 'posse_active_session_sort';
function loadActiveSessionSort(): ActiveSessionGroupMode {
  const raw = localStorage.getItem(ACTIVE_SESSION_SORT_STORAGE_KEY);
  return raw === 'project' || raw === 'status' ? raw : 'recent';
}
let activeSessionSortMode: ActiveSessionGroupMode = loadActiveSessionSort();

// UI expand/collapse state (persisted to localStorage). DEFAULT for a never-touched project or
// agent group is COLLAPSED: a project/group is only open if its key is present in the matching
// "expanded" set. expandedProjects key = normalized project path; expandedAgentGroups key =
// `${normPath}::${agentFamily}`.
const EXPAND_STATE_STORAGE_KEY = 'posse_expand_state';
const expandedProjects: Set<string> = new Set();
const expandedAgentGroups: Set<string> = new Set();
// Projects the user EXPLICITLY collapsed while a search query was active. During search, matching
// projects are force-expanded to reveal hits; this set records the ones the user manually collapsed
// anyway so their collapse wins across re-renders. It is cleared whenever the query clears, so the
// user's persisted `expandedProjects` state is restored exactly (no leakage into persistence).
const searchCollapsedProjects: Set<string> = new Set();

function loadExpandState(): void {
  try {
    const raw = JSON.parse(localStorage.getItem(EXPAND_STATE_STORAGE_KEY) || '{}');
    if (raw && Array.isArray(raw.projects)) for (const k of raw.projects) expandedProjects.add(String(k));
    if (raw && Array.isArray(raw.agentGroups)) for (const k of raw.agentGroups) expandedAgentGroups.add(String(k));
  } catch {
    /* ignore corrupt state */
  }
}

function saveExpandState(): void {
  try {
    localStorage.setItem(EXPAND_STATE_STORAGE_KEY, JSON.stringify({
      projects: Array.from(expandedProjects),
      agentGroups: Array.from(expandedAgentGroups),
    }));
  } catch {
    /* ignore quota errors */
  }
}

loadExpandState();

// Per-section collapsed state — session-only by design. Every launch starts with RECENT /
// PINNED / PROJECTS all expanded: persisting collapse hid whole sections on restart, which
// read as "only one section at a time". Toggling still works independently within a session.
const collapsedSections: Set<string> = new Set();

function toggleSectionCollapsed(key: string): void {
  if (collapsedSections.has(key)) collapsedSections.delete(key);
  else collapsedSections.add(key);
  renderSessionList();
}

function setProjectExpanded(key: string, expanded: boolean): void {
  if (expanded) expandedProjects.add(key);
  else expandedProjects.delete(key);
  saveExpandState();
}

function setAgentGroupExpanded(groupKey: string, expanded: boolean): void {
  if (expanded) expandedAgentGroups.add(groupKey);
  else expandedAgentGroups.delete(groupKey);
  saveExpandState();
}

// Currently selected project (drives the RIGHT file panel root + highlight). Independent of the
// active terminal session: selecting a project switches the file tree even with no session open.
let selectedProjectPath: string | null = null;

// ========== Multi-agent project history (backend projects:list) ==========
// Backend-discovered, multi-agent (Claude/Codex/Kiro/Copilot) session history keyed by normalized
// project path. Loaded via window.posse.projectsList({ extraFolders }) — see refreshProjectsData().
type ProjectsAgentId = 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';
interface BackendProjectSession {
  id: string; title: string; mtimeMs: number; resumeCommand: string; agent?: ProjectsAgentId;
  sourcePath?: string; archived?: boolean; cwd?: string;
  parentSessionId?: string; subagentRole?: string; subagentPath?: string;
  completed?: boolean;
  children?: BackendProjectSession[];
}
interface BackendProjectAgent { agent: ProjectsAgentId; sessions: BackendProjectSession[] }
interface BackendProject { path: string; name: string; aliases: string[]; agents: BackendProjectAgent[]; lastActiveMs: number; missing?: boolean; presenceUnknown?: boolean }

// Normalized-path -> backend project record (merged with user-added folders in refreshProjectsData)
const backendProjects: Map<string, BackendProject> = new Map();
const projectCanonicalAliases: Map<string, string> = new Map();
let projectsDataLoading = false;
let projectsDataRefreshPending = false;

function canonicalProjectKey(cwd: string): string {
  const key = normalizeCwd(cwd);
  return projectCanonicalAliases.get(key) || key;
}

// Display label per backend agent id
const AGENT_ID_LABEL: Record<ProjectsAgentId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  kiro: 'Kiro',
  copilot: 'Copilot',
  devin: 'Devin',
};

// ========== Agent filter tabs ==========
// Agents are NOT nested as per-project collapsible groups anymore (that buried
// sessions 3 levels deep and mixed agents in one long list). Instead a tab strip
// at the top of the sidebar scopes the whole list to one agent (or All), so the
// list stays short and one agent's work never mixes with another's.
const AGENT_TAB_STORAGE_KEY = 'posse_agent_tab';
let activeAgentTab = 'all';
function setActiveAgentTab(tab: string): void {
  activeAgentTab = tab;
  try { localStorage.setItem(AGENT_TAB_STORAGE_KEY, tab); } catch { /* ignore */ }
}

// Stable, known-first ordering for the tab strip.
const KNOWN_AGENT_ORDER = ['Claude', 'Codex', 'Kiro', 'Copilot', 'Devin', 'OpenCode'];

// Which agent families currently have ANY session (live / closed / on-disk history).
function availableAgentFamilies(): string[] {
  const set = new Set<string>();
  for (const dn of sessionDisplayNames.values()) set.add(agentFamilyFromDisplayName(dn || ''));
  for (const cs of closedSessions) set.add(agentFamilyFromDisplayName(cs.displayName || ''));
  for (const bp of backendProjects.values()) {
    for (const ag of bp.agents) {
      if (ag.sessions && ag.sessions.length) set.add(AGENT_ID_LABEL[ag.agent] || agentFamilyFromDisplayName(ag.agent));
    }
  }
  const known = KNOWN_AGENT_ORDER.filter(k => set.has(k));
  const extras = Array.from(set).filter(f => !known.includes(f)).sort();
  return [...known, ...extras];
}

// Per-render memo so collectProjectSessions() runs at most once per project per pass
// (the tab filter and the row renderer both need it).
let projectSessionsCache: Map<string, Map<string, ProjectAgentGroup>> = new Map();
function getProjectSessions(projPath: string): Map<string, ProjectAgentGroup> {
  const k = normalizeCwd(projPath);
  let c = projectSessionsCache.get(k);
  if (!c) { c = collectProjectSessions(projPath); projectSessionsCache.set(k, c); }
  return c;
}

// True if the project has at least one session for the active agent tab.
function projectVisibleUnderTab(p: ProjectEntry): boolean {
  return projectVisibleForAgent(getProjectSessions(p.path), activeAgentTab);
}

// Posse mini logo (simplified from build/icon.svg: terminal chevron + 3 agent dots).
// Inlined as a string so esbuild bundles it and the renderer's CSP (script-src 'self')
// doesn't need an extra svg file asset.
const POSSE_MINI_LOGO_SVG = `
<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M300 332 L520 512 L300 692" fill="none" stroke="currentColor" stroke-width="78"
        stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="616" cy="512" r="46" fill="currentColor"/>
  <circle cx="742" cy="512" r="46" fill="currentColor" opacity="0.85"/>
  <circle cx="660" cy="640" r="38" fill="currentColor" opacity="0.7"/>
</svg>`;

// Render the agent tab strip into its static host above the search toolbar.
function renderAgentTabs(): void {
  const host = document.getElementById('agent-tabs');
  if (!host) return;
  host.innerHTML = '';
  const families = availableAgentFamilies();
  // If the selected agent no longer has any sessions, fall back to All.
  if (activeAgentTab !== 'all' && !families.includes(activeAgentTab)) setActiveAgentTab('all');
  for (const t of ['all', ...families]) {
    const btn = document.createElement('button');
    const isAll = t === 'all';
    btn.className = 'agent-tab' + (isAll ? ' agent-tab-logo' : ' agent-tab-icon') + (t === activeAgentTab ? ' active' : '');
    btn.title = isAll ? 'All agents' : t;
    btn.setAttribute('aria-label', isAll ? 'All agents' : t);
    if (isAll) {
      btn.innerHTML = POSSE_MINI_LOGO_SVG;
    } else {
      // Agent logo: prefer the official SVG (currentColor), fall back to the
      // brand-color dot if no logo asset exists for this agent.
      const logo = getAgentLogo(t);
      if (logo) {
        if (logo.kind === 'svg') {
          btn.innerHTML = logo.markup;
        } else {
          const img = document.createElement('img');
          img.src = logo.dataUrl;
          img.alt = '';
          btn.appendChild(img);
        }
      } else {
        const [fg] = getCliTagColors(t);
        const dotc = document.createElement('span');
        dotc.className = 'agent-tab-dot';
        dotc.style.backgroundColor = fg;
        btn.appendChild(dotc);
      }
    }
    btn.addEventListener('click', () => {
      if (activeAgentTab !== t) { setActiveAgentTab(t); renderSessionList(); }
    });
    host.appendChild(btn);
  }
}

// In the "All" tab, prefix a session row with a small agent logo so mixed
// agents stay distinguishable without a group header.
function appendAgentTag(row: HTMLElement, family: string): void {
  const tag = document.createElement('span');
  tag.className = 'nav-session-agent-tag';
  const logo = getAgentLogo(family);
  if (logo) {
    tag.innerHTML = logo.markup;
  } else {
    // No logo asset: fall back to the brand-color dot.
    const [fg] = getCliTagColors(family);
    const dot = document.createElement('span');
    dot.className = 'agent-tab-dot';
    dot.style.backgroundColor = fg;
    tag.appendChild(dot);
  }
  tag.title = family;
  // Insert right after the status dot (children[0]), before the title.
  row.insertBefore(tag, row.children[1] || null);
}

// Resolve the owning project's display name for a session cwd (#29). Falls back to the
// cwd's last path segment when the cwd isn't a registered project.
function projectNameForCwd(cwd: string): string {
  if (!cwd) return '';
  const p = findProject(cwd);
  if (p) return projectDisplayName(p);
  return cwdShortName(cwd);
}

// Resolve the owning project's display name for a live session id (#29).
function projectNameForSession(id: string): string {
  return projectNameForCwd(sessionCwds.get(id) || '');
}

// Prefix a FLATTENED session row (Pinned / Active Sessions / search) with a small chip showing
// the owning project, so a row detached from its project folder still shows where it lives.
// NOT used for rows nested under their own expanded project folder (the project is implied there).
function appendProjectTag(row: HTMLElement, id: string): void {
  appendProjectTagForCwd(row, sessionCwds.get(id) || '');
}

// Stable per-project accent palette for flattened session project chips (#07-02, fixed #07-05).
// Different projects must render visibly distinct colors. A pure per-call hash collides often
// (only 8 buckets — birthday-paradox territory with as few as 3-4 real projects), and an earlier
// per-render "build a complete assignment map, hope every render call site is covered" design
// could silently fall back to the raw colliding hash whenever a key was missing from that map.
// Fix: a PERSISTENT, INCREMENTAL registry. `projectColorForCwd` is the single source of truth —
// a key either already has a recorded color, or gets the nearest free slot right now (hash as the
// preference, walk forward on collision, wrapping). No separate map to keep in sync, no fallback
// path that can silently un-dedupe. Colors are stable for the process lifetime (reset on relaunch,
// which is fine — same guarantee the earlier design offered).
const PROJECT_TAG_PALETTE: Array<{ bg: string; border: string; fg: string }> = [
  { bg: 'rgba(99, 179, 237, 0.18)',  border: 'rgba(99, 179, 237, 0.45)',  fg: '#9cc8f0' }, // blue
  { bg: 'rgba(159, 230, 145, 0.18)', border: 'rgba(159, 230, 145, 0.45)', fg: '#a7e39a' }, // green
  { bg: 'rgba(237, 168, 99, 0.18)',  border: 'rgba(237, 168, 99, 0.45)',  fg: '#e8b274' }, // amber
  { bg: 'rgba(217, 130, 217, 0.18)', border: 'rgba(217, 130, 217, 0.45)', fg: '#d396d3' }, // magenta
  { bg: 'rgba(99, 217, 199, 0.18)',  border: 'rgba(99, 217, 199, 0.45)',  fg: '#7fd9c6' }, // teal
  { bg: 'rgba(237, 130, 130, 0.18)', border: 'rgba(237, 130, 130, 0.45)', fg: '#e89494' }, // red
  { bg: 'rgba(200, 175, 237, 0.18)', border: 'rgba(200, 175, 237, 0.45)', fg: '#c4b1ec' }, // violet
  { bg: 'rgba(237, 215, 99, 0.18)',  border: 'rgba(237, 215, 99, 0.45)',  fg: '#dccc6e' }, // yellow
];
const projectColorAssignments = new Map<string, { bg: string; border: string; fg: string }>();
const projectColorSlotsUsed = new Set<number>();
function projectColorForCwd(cwd: string): { bg: string; border: string; fg: string } {
  const key = canonicalProjectKey(cwd || '');
  const existing = projectColorAssignments.get(key);
  if (existing) return existing;

  // FNV-1a 32-bit: stable, cheap, no Date/Math.random (would break determinism).
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  let idx = h % PROJECT_TAG_PALETTE.length;
  // Walk forward to the nearest free slot; wrap around the palette. If every slot is already
  // taken (more distinct projects than palette entries), idx lands back on the hash-preferred
  // slot and we tolerate the collision — better to show a color than none.
  for (let step = 0; step < PROJECT_TAG_PALETTE.length; step++) {
    if (!projectColorSlotsUsed.has(idx)) break;
    idx = (idx + 1) % PROJECT_TAG_PALETTE.length;
  }
  projectColorSlotsUsed.add(idx);
  const color = PROJECT_TAG_PALETTE[idx];
  projectColorAssignments.set(key, color);
  return color;
}

function appendProjectTagForCwd(row: HTMLElement, cwd: string): void {
  const name = projectNameForCwd(cwd);
  if (!name) return;
  const tag = document.createElement('span');
  tag.className = 'nav-session-project-tag';
  tag.textContent = name;
  tag.title = cwd;
  const c = projectColorForCwd(cwd);
  tag.style.backgroundColor = c.bg;
  tag.style.borderColor = c.border;
  tag.style.color = c.fg;
  // Insert right before the title span so it reads "[dot][agent][project] title".
  const titleEl = row.querySelector('.nav-session-title');
  row.insertBefore(tag, titleEl || null);
}

// Fetch the multi-agent project list from the backend, merging in the user's added folders so they
// always appear, then refresh the navigator. Also ensures every discovered folder with sessions
// shows up in the navigator even if the user never explicitly added it.
// Pull the latest live-session snapshots and refresh the live PTY -> agent-session-id map.
// The daemon resolves agentSessionId asynchronously (a short disk scan after spawn), so a freshly
// created session may only gain its id on a later refresh. Keeping this map current is what lets
// collectProjectSessions() dedup the on-disk history row for a session that is already open.
async function syncSessionAgentIds(): Promise<void> {
  try {
    const sessions = await window.posse.getSessions();
    for (const s of sessions) {
      // Resumed sessions keep agentSessionId empty (the post-spawn scan finds no NEW
      // file) but DO carry resumeId — fall back to it so dedup still matches.
      const uuid = s.agentSessionId || s.resumeId;
      if (uuid) {
        sessionAgentId.set(s.id, uuid);
        sessionResumeId.set(s.id, uuid);
      }
    }
  } catch {
    /* ignore — best effort */
  }
}

async function refreshProjectsData(): Promise<void> {
  if (projectsDataLoading) {
    projectsDataRefreshPending = true;
    return;
  }
  projectsDataLoading = true;
  try {
    await syncSessionAgentIds();
    // Include every local source, not just persisted projects: live/restored
    // PTYs and closed records may be the only references to a worktree.
    const extraFolders = Array.from(new Set([
      ...projects.map((p) => p.path),
      ...sessionCwds.values(),
      ...closedSessions.map((session) => session.cwd),
    ].filter(Boolean)));
    const response = normalizeProjectsListPayload(await window.posse.projectsList({
      extraFolders,
      liveFolders: Array.from(sessionCwds.values()).filter(Boolean),
    }));
    const stalePaths = response.staleProjectPaths;
    const visibleList = response.projects;
    if (stalePaths.length > 0) {
      const cleaned = cleanupStaleProjectPersistence({
        projects,
        stalePaths,
        expandedProjects,
        searchCollapsedProjects,
        showArchivedProjects,
        expandedAgentGroups,
        normalizePath: normalizeCwd,
      });
      projects = cleaned.projects;
      const replaceSet = (target: Set<string>, source: Set<string>): void => {
        target.clear();
        for (const value of source) target.add(value);
      };
      replaceSet(expandedProjects, cleaned.expandedProjects);
      replaceSet(searchCollapsedProjects, cleaned.searchCollapsedProjects);
      replaceSet(showArchivedProjects, cleaned.showArchivedProjects);
      replaceSet(expandedAgentGroups, cleaned.expandedAgentGroups);
      if (selectedProjectPath && stalePaths.some((stale) =>
        normalizeCwd(stale) === normalizeCwd(selectedProjectPath || '')
      )) selectedProjectPath = null;
    }
    backendProjects.clear();
    projectCanonicalAliases.clear();
    for (const proj of visibleList) {
      const canonical = normalizeCwd(proj.path);
      backendProjects.set(canonical, proj as BackendProject);
      projectCanonicalAliases.set(canonical, canonical);
      for (const alias of proj.aliases || []) projectCanonicalAliases.set(normalizeCwd(alias), canonical);
    }

    // Fold saved worktree entries into their canonical project while retaining
    // user metadata. This also removes stale top-level worktree rows.
    const coalesced = new Map<string, ProjectEntry>();
    for (const saved of projects) {
      const savedKey = normalizeCwd(saved.path);
      const canonicalKey = projectCanonicalAliases.get(savedKey) || savedKey;
      const backend = backendProjects.get(canonicalKey);
      const canonicalPath = backend?.path || saved.path;
      const existing = coalesced.get(canonicalKey);
      if (!existing) {
        coalesced.set(canonicalKey, { ...saved, path: canonicalPath });
      } else {
        existing.pinned = existing.pinned || saved.pinned;
        existing.addedAt = Math.min(existing.addedAt, saved.addedAt);
        // Prefer an explicit name already attached to the canonical record;
        // otherwise retain a useful name from a stale alias record.
        if (saved.name && (savedKey === canonicalKey || !existing.name)) existing.name = saved.name;
      }
      if (savedKey !== canonicalKey) {
        if (expandedProjects.delete(savedKey)) expandedProjects.add(canonicalKey);
        if (searchCollapsedProjects.delete(savedKey)) searchCollapsedProjects.add(canonicalKey);
        if (showArchivedProjects.delete(savedKey)) showArchivedProjects.add(canonicalKey);
        for (const groupKey of Array.from(expandedAgentGroups)) {
          const prefix = `${savedKey}::`;
          if (!groupKey.startsWith(prefix)) continue;
          expandedAgentGroups.delete(groupKey);
          expandedAgentGroups.add(`${canonicalKey}::${groupKey.slice(prefix.length)}`);
        }
      }
      // Keep selectedProjectPath at the actual checkout cwd. Canonical comparisons
      // still highlight the grouped row without rerooting file operations.
    }
    projects = Array.from(coalesced.values());
    saveExpandState();
    try {
      localStorage.setItem(SHOW_ARCHIVED_KEY, JSON.stringify([...showArchivedProjects]));
    } catch { /* ignore quota errors */ }

    for (const proj of visibleList) {
      // Auto-register discovered folders (with a real path) so they render in the Projects list.
      if (proj.path && !findProject(proj.path)) {
        projects.push({ path: proj.path, pinned: false, addedAt: proj.lastActiveMs || Date.now() });
      }
    }
    saveProjects();
  } catch (err) {
    console.error('projects:list failed', err);
  } finally {
    projectsDataLoading = false;
    renderSessionList();
    if (projectsDataRefreshPending) {
      projectsDataRefreshPending = false;
      void refreshProjectsData();
    }
  }
}

function loadProjects(): ProjectEntry[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PROJECTS_STORAGE_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    return raw
      .filter((p: any) => p && typeof p.path === 'string')
      .map((p: any) => ({
        path: p.path,
        pinned: Boolean(p.pinned),
        addedAt: typeof p.addedAt === 'number' ? p.addedAt : Date.now(),
        name: typeof p.name === 'string' ? p.name : undefined,
      }))
      .filter((p: ProjectEntry) => {
        const key = normalizeCwd(p.path);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  } catch {
    return [];
  }
}

function saveProjects(): void {
  localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(projects));
}

function findProject(path: string): ProjectEntry | undefined {
  const key = canonicalProjectKey(path);
  return projects.find(p => canonicalProjectKey(p.path) === key);
}

function addProject(path: string): void {
  if (!path) return;
  if (findProject(path)) {
    // Already exists: just expand it
    setProjectExpanded(canonicalProjectKey(path), true);
    renderSessionList();
    return;
  }
  projects.push({ path, pinned: false, addedAt: Date.now() });
  setProjectExpanded(canonicalProjectKey(path), true);
  saveProjects();
  renderSessionList();
}

function removeProject(path: string): void {
  const key = canonicalProjectKey(path);
  projects = projects.filter(p => canonicalProjectKey(p.path) !== key);
  setProjectExpanded(key, false);
  if (selectedProjectPath && canonicalProjectKey(selectedProjectPath) === canonicalProjectKey(key)) {
    selectedProjectPath = null;
    updateSessionTitleBar();
    void renderFileTree();
  }
  saveProjects();
  renderSessionList();
}

function togglePinProject(path: string): void {
  const p = findProject(path);
  if (!p) return;
  p.pinned = !p.pinned;
  saveProjects();
  renderSessionList();
}

function renameProject(projPath: string): void {
  const p = findProject(projPath);
  if (!p) return;
  // Find the name span in the DOM and replace it with an inline input
  const rows = document.querySelectorAll('.nav-project-row');
  for (const row of rows) {
    const nameSpan = row.querySelector('.nav-project-name') as HTMLElement | null;
    if (!nameSpan || nameSpan.title !== p.path) continue;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = p.name || cwdShortName(p.path);
    input.className = 'nav-project-name-input';
    input.style.cssText = 'flex:1;min-width:0;font-size:13px;font-weight:500;background:var(--input-bg);color:var(--text-primary);border:1px solid var(--accent);border-radius:4px;padding:0 4px;outline:none;';
    nameSpan.replaceWith(input);
    input.focus();
    input.select();
    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    const commit = () => {
      const trimmed = input.value.trim();
      p.name = trimmed || undefined;
      saveProjects();
      renderSessionList();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      if (e.key === 'Escape') { e.preventDefault(); renderSessionList(); }
    });
    input.addEventListener('blur', commit);
    break;
  }
}

// Parent-segment suffix for projects sharing a basename. Memoized per `projects` array state.
let labelSuffixMemo: { ref: ProjectEntry[]; len: number; map: Map<string, string> } | null = null;
function projectLabelSuffix(p: ProjectEntry): string {
  if (!labelSuffixMemo || labelSuffixMemo.ref !== projects || labelSuffixMemo.len !== projects.length) {
    labelSuffixMemo = { ref: projects, len: projects.length, map: projectLabelSuffixes(projects.map((x) => x.path)) };
  }
  return labelSuffixMemo.map.get(p.path) || '';
}

// True when the backend reported this project's folder as absent (deleted, moved, unmounted).
function isProjectMissing(p: ProjectEntry): boolean {
  return backendProjects.get(canonicalProjectKey(p.path))?.missing === true;
}

// True when the backend could not tell (timeout / IO error, e.g. hung mount): not shown as deleted.
function isProjectPresenceUnknown(p: ProjectEntry): boolean {
  return backendProjects.get(canonicalProjectKey(p.path))?.presenceUnknown === true;
}

// Confirm, then drop the project from the sidebar list only. Files on disk are never touched.
function showRemoveProjectConfirm(p: ProjectEntry): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    const h = document.createElement('h3');
    h.textContent = 'Remove project from list';
    const msg = document.createElement('p');
    msg.textContent = `Remove "${projectDisplayName(p)}" from the sidebar? Nothing on disk is deleted.`;
    const btns = document.createElement('div');
    btns.className = 'confirm-buttons';
    const cancel = document.createElement('button');
    cancel.className = 'btn-cancel';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.className = 'btn-close-confirm';
    ok.textContent = 'Remove from list';
    btns.append(cancel, ok);
    dialog.append(h, msg, btns);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const done = (r: boolean) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); resolve(r); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); done(false); } };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
    cancel.focus();
  });
}

function projectDisplayName(p: ProjectEntry): string {
  return p.name || cwdShortName(p.path);
}

// Most-recent activity for a project (ms): backend lastActiveMs, else any matching live/closed
// session time, else the time the project was added. Used by the "Recent" sort.
function projectLastActiveMs(p: ProjectEntry): number {
  const key = canonicalProjectKey(p.path);
  let latest = backendProjects.get(key)?.lastActiveMs || 0;
  for (const id of sessionTitles.keys()) {
    if (canonicalProjectKey(sessionCwds.get(id) || '') === key) {
      latest = Math.max(latest, sessionUpdateTimes.get(id) || 0);
    }
  }
  for (const cs of closedSessions) {
    if (canonicalProjectKey(cs.cwd || '') === key) latest = Math.max(latest, cs.closedAt || 0);
  }
  return latest || p.addedAt || 0;
}

// Sort a project list per the current toolbar mode (returns a new array).
function sortProjects(list: ProjectEntry[]): ProjectEntry[] {
  const arr = list.slice();
  if (projectSortMode === 'name') {
    arr.sort((a, b) =>
      projectDisplayName(a).toLowerCase().localeCompare(projectDisplayName(b).toLowerCase())
    );
  } else {
    arr.sort((a, b) => projectLastActiveMs(b) - projectLastActiveMs(a));
  }
  return arr;
}

// Frozen recency order snapshot (#45 follow-up): in "recent" mode projectLastActiveMs()
// changes on every live heartbeat, so re-sorting on every renderSessionList() made the
// WHOLE project list reshuffle and the sidebar jump. Freeze the order and only recompute
// when the set of projects changes, the sort mode changes, or the user explicitly
// refreshes/toggles. Name mode is inherently stable so it's recomputed cheaply.
let stableProjectOrder: string[] | null = null;
function invalidateProjectOrder(): void { stableProjectOrder = null; }
function projectRank(): Map<string, number> {
  if (projectSortMode === 'name') {
    return new Map(sortProjects(projects).map((p, i) => [normalizeCwd(p.path), i]));
  }
  const current = projects.map(p => normalizeCwd(p.path));
  const stale = !stableProjectOrder
    || stableProjectOrder.length !== current.length
    || current.some(p => !stableProjectOrder!.includes(p));
  if (stale) stableProjectOrder = sortProjects(projects).map(p => normalizeCwd(p.path));
  return new Map(stableProjectOrder!.map((p, i) => [p, i]));
}
function orderByRank(list: ProjectEntry[], rank: Map<string, number>): ProjectEntry[] {
  return list.slice().sort(
    (a, b) => (rank.get(normalizeCwd(a.path)) ?? 1e9) - (rank.get(normalizeCwd(b.path)) ?? 1e9)
  );
}

// Does a project match the active search query (by project name OR any session title)?
function projectMatchesSearch(p: ProjectEntry): boolean {
  const q = projectSearchQuery;
  if (!q) return true;
  if (projectDisplayName(p).toLowerCase().includes(q)) return true;
  const groups = collectProjectSessions(p.path);
  for (const [family, g] of groups) {
    if (!agentFamilyMatchesTab(family, activeAgentTab)) continue;
    for (const id of g.lives) {
      if ((sessionTitles.get(id) || '').toLowerCase().includes(q)) return true;
    }
    for (const cs of g.closed) {
      if ((cs.title || cs.displayName || '').toLowerCase().includes(q)) return true;
    }
    for (const s of g.history) {
      if ((s.title || '').toLowerCase().includes(q)) return true;
    }
  }
  return false;
}

// Does a specific agent group contain a session title matching the query?
function agentGroupMatchesSearch(g: ProjectAgentGroup): boolean {
  const q = projectSearchQuery;
  if (!q) return false;
  for (const id of g.lives) if ((sessionTitles.get(id) || '').toLowerCase().includes(q)) return true;
  for (const cs of g.closed) if ((cs.title || cs.displayName || '').toLowerCase().includes(q)) return true;
  for (const s of g.history) if ((s.title || '').toLowerCase().includes(q)) return true;
  return false;
}

// During search, does this project have at least one matching CHILD (a session title hit)?
// Name-only matches are excluded — a project that only matches by name is NOT force-expanded by
// the search and respects its normal `expandedProjects` state, so it doesn't dump all its
// non-matching children into the list.
function projectHasMatchingChild(p: ProjectEntry): boolean {
  const q = projectSearchQuery;
  if (!q) return false;
  for (const [family, g] of collectProjectSessions(p.path)) {
    if (!agentFamilyMatchesTab(family, activeAgentTab)) continue;
    if (agentGroupMatchesSearch(g)) return true;
  }
  return false;
}

// Map a session displayName / preset family to a coarse agent group label
function agentFamilyFromDisplayName(displayName: string): string {
  const d = (displayName || '').toLowerCase();
  if (d.includes('claude')) return 'Claude';
  if (d.includes('codex')) return 'Codex';
  if (d.includes('copilot')) return 'Copilot';
  if (d.includes('kiro')) return 'Kiro';
  if (d.includes('devin')) return 'Devin';
  if (d.includes('opencode')) return 'OpenCode';
  if (!displayName) return 'Terminal';
  return displayName;
}

// Compact relative time: <n>m / <n>h / <n>d / <n>w
function relativeTimeShort(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return 'now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d`;
  const wk = Math.floor(day / 7);
  return `${wk}w`;
}

// ========== Closed chat sessions (resumable) ==========
interface ClosedChatSessionInfo {
  id: string;
  title: string;
  model: string;
  workspace: string;
  messages: Array<{ role: string; content: string; timestamp: number }>;
  closedAt: number;
}
let closedChatSessions: ClosedChatSessionInfo[] = [];

function hasSessionInUI(sessionId: string): boolean {
  return sessionTitles.has(sessionId);
}

function getSessionCreateTime(id: string): number {
  const exists = sessionCreateTimes.get(id);
  if (exists != null) return exists;
  const fallback = sessionUpdateTimes.get(id) || Date.now();
  sessionCreateTimes.set(id, fallback);
  return fallback;
}

function writePtyWithInputTracking(id: string, data: string): void {
  termManager.notifyInput(id);
  // Record recently-sent input (keystrokes, xterm mouse reports, file/paste payloads all
  // flow through here). The PTY echoes typed visible chars back via onPtyData; we use this
  // buffer to suppress that echo so user interaction doesn't masquerade as agent activity.
  const prevInput = sessionRecentInput.get(id);
  // Reset the buffer if the previous input is stale (>500ms) so we don't accumulate forever.
  const base = prevInput && Date.now() - prevInput.at < 500 ? prevInput.data : '';
  sessionRecentInput.set(id, { data: (base + data).slice(-256), at: Date.now() });
  // Flag mouse-report sends (X10 `ESC [ M …`, SGR `ESC [ < …`) so the agent's redraw response
  // that follows isn't misread as agent activity.
  if (/\x1b\[(?:M|<[0-9])/.test(data)) sessionLastMouseInputAt.set(id, Date.now());
  window.posse.writePty(id, data);
}

// ID of the session whose title is currently being edited
let editingTitleId: string | null = null;

// ========== Custom presets ==========

interface CustomPreset {
  id: string;
  name: string;
  command: string;
  autoFlag: string;
}

interface FileTreeItem {
  name: string;
  path: string;
  isDir: boolean;
}

const CUSTOM_PRESETS_KEY = 'posse_custom_presets';
const PRESET_SYNC_INTERVAL_MS = 30 * 1000;
let customPresetNextId = 1;
let presetSyncInFlight = false;
let presetSyncTimer: ReturnType<typeof setInterval> | null = null;

function getCustomPresets(): CustomPreset[] {
  try { return JSON.parse(localStorage.getItem(CUSTOM_PRESETS_KEY) || '[]'); } catch { return []; }
}

function saveCustomPresets(list: CustomPreset[]): void {
  localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list));
  // Sync to the remote server so mobile clients can read it
  syncPresetsToServer(list);
}

async function syncPresetsToServer(list: CustomPreset[]): Promise<void> {
  if (!remoteServerInfo) {
    console.log('[Preset Sync] Remote server not ready, skipping sync');
    return;
  }
  
  console.log('[Preset Sync] Syncing presets to server:', list.length, 'items');
  
  let retries = 3;
  while (retries > 0) {
    try {
      const response = await fetch(`http://127.0.0.1:${remoteServerInfo.port}/api/custom-presets`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${remoteServerInfo.token}` },
        body: JSON.stringify(list),
      });
      
      if (response.ok) {
        console.log('[Preset Sync] Successfully synced presets to server');
        return;
      } else {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
    } catch (error) {
      retries--;
      console.warn(`[Preset Sync] Failed to sync presets (${3 - retries}/3):`, error);
      
      if (retries > 0) {
        // Wait 1 second before retrying
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }
  
  console.error('[Preset Sync] Failed to sync presets after 3 attempts');
}

async function pullPresetsFromServer(): Promise<CustomPreset[] | null> {
  if (!remoteServerInfo) return null;
  try {
    const res = await fetch(`http://127.0.0.1:${remoteServerInfo.port}/api/custom-presets`, {
      headers: { 'Authorization': `Bearer ${remoteServerInfo.token}` },
    });
    if (res.ok) return await res.json();
  } catch { /* ignore */ }
  return null;
}

function arePresetListsEqual(a: CustomPreset[], b: CustomPreset[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function reconcilePresetsWithServer(reason: string): Promise<void> {
  if (!remoteServerInfo || presetSyncInFlight) return;
  presetSyncInFlight = true;
  try {
    const localPresets = getCustomPresets();
    const serverPresets = await pullPresetsFromServer();
    if (!serverPresets) return;

    const merged = new Map<string, CustomPreset>();
    for (const p of localPresets) merged.set(p.id, p);
    for (const p of serverPresets) merged.set(p.id, p);
    const list = Array.from(merged.values());

    if (!arePresetListsEqual(localPresets, list)) {
      console.log('[Preset Sync] Updating local presets from server:', reason);
      localStorage.setItem(CUSTOM_PRESETS_KEY, JSON.stringify(list));
      renderPresetSelect();
    }

    if (!arePresetListsEqual(serverPresets, list)) {
      console.log('[Preset Sync] Updating server presets from local:', reason);
      await syncPresetsToServer(list);
    }
  } finally {
    presetSyncInFlight = false;
  }
}

function startPresetSyncTimer(): void {
  if (presetSyncTimer) return;
  presetSyncTimer = setInterval(() => {
    void reconcilePresetsWithServer('timer');
  }, PRESET_SYNC_INTERVAL_MS);
}

// Built-in option list (mirrors the options in index.html, used as the base for renderPresetSelect)
const BUILTIN_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'Empty Terminal' },
  { value: 'claude --dangerously-skip-permissions', label: 'Claude (auto)' },
  { value: 'codex -c sandbox_mode="danger-full-access" -c approval="never" -c network="enabled"', label: 'Codex (auto)' },
  { value: 'copilot --allow-all --autopilot', label: 'Copilot (auto)' },
  { value: 'devin --permission-mode dangerous', label: 'Devin (auto)' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'kiro-cli chat --trust-all-tools', label: 'Kiro (auto)' },
];

// Append the auth token as a ?token= query so scanning the QR auto-authenticates
function withToken(base: string, token: string): string {
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}token=${encodeURIComponent(token)}`;
}

// Track the last URLs we rendered QRs for, to avoid redundant async regeneration
let lastQrUrl = '';
let lastQrTsUrl = '';
let lastQrLanUrl = '';

// Render remote server connection info: dual QR (Tailscale + LAN) + connect URL + token
function renderRemoteServerInfo(): void {
  if (!remoteServerInfo) {
    remoteServerInfoEl.style.display = 'none';
    return;
  }
  remoteServerInfoEl.style.display = 'block';

  const qrTsWrapEl = remoteServerInfoEl.querySelector('.remote-info-qr-ts') as HTMLElement;
  const qrTsImgEl = remoteServerInfoEl.querySelector('.remote-info-qr-img-ts') as HTMLImageElement;
  const qrLanWrapEl = remoteServerInfoEl.querySelector('.remote-info-qr-lan') as HTMLElement;
  const qrLanImgEl = remoteServerInfoEl.querySelector('.remote-info-qr-img-lan') as HTMLImageElement;
  const scanHintEl = remoteServerInfoEl.querySelector('.remote-info-scan-hint') as HTMLElement;
  const urlEl = remoteServerInfoEl.querySelector('.remote-info-url') as HTMLElement;
  const lanEl = remoteServerInfoEl.querySelector('.remote-info-lan') as HTMLElement;
  const tokenEl = remoteServerInfoEl.querySelector('.remote-info-token') as HTMLElement;
  const setupHintEl = remoteServerInfoEl.querySelector('.remote-info-setup-hint') as HTMLElement;

  const token = remoteServerInfo.token;
  const tailscaleHttpUrl = remoteServerInfo.tailscaleHttpUrl || null;
  const tailscaleUrl = remoteServerInfo.tailscaleUrl || null;
  const lanUrl = remoteServerInfo.lanUrl || null;

  // Tailscale QR: prefer the stable 100.x HTTP URL, fall back to https DNS name
  const tsBase = tailscaleHttpUrl || tailscaleUrl || null;
  const tsConnectUrl = tsBase ? withToken(`${tsBase}/`, token) : null;
  // LAN QR: the dynamic LAN IP
  const lanConnectUrl = lanUrl ? withToken(`${lanUrl}/`, token) : null;

  // Primary text URL: Tailscale preferred, LAN fallback
  const bestBase = tsBase || lanUrl;
  const bestConnectUrl = bestBase ? withToken(`${bestBase}/`, token) : null;

  // Primary connect URL (selectable, tap-to-copy). Show base without token for readability.
  if (bestBase) {
    urlEl.textContent = bestBase;
    urlEl.dataset.copy = bestConnectUrl || '';
    urlEl.style.display = 'block';
  } else {
    urlEl.textContent = '';
    urlEl.style.display = 'none';
  }

  // LAN text line: show if we have Tailscale (as secondary info) or if no Tailscale
  if (lanUrl) {
    lanEl.textContent = `LAN: ${lanUrl}`;
    lanEl.style.display = 'block';
  } else {
    lanEl.textContent = '';
    lanEl.style.display = 'none';
  }

  // Token as fallback for manual entry
  tokenEl.textContent = `Token: ${token}`;

  // Setup hint only when NO reachable URL exists at all — and make it Tailscale-oriented.
  if (!bestConnectUrl) {
    setupHintEl.textContent = 'No reachable address. Connect this Mac to a network, or install Tailscale + enable MagicDNS/HTTPS for off-LAN access.';
    setupHintEl.style.display = 'block';
  } else {
    setupHintEl.textContent = '';
    setupHintEl.style.display = 'none';
  }

  // Tailscale QR code
  if (tsConnectUrl) {
    qrTsWrapEl.style.display = 'block';
    scanHintEl.style.display = 'block';
    if (tsConnectUrl !== lastQrTsUrl) {
      lastQrTsUrl = tsConnectUrl;
      QRCode.toDataURL(tsConnectUrl, { margin: 1, width: 280 })
        .then((dataUrl) => {
          if (lastQrTsUrl === tsConnectUrl) qrTsImgEl.src = dataUrl;
        })
        .catch((err) => console.warn('[Renderer] Tailscale QR generation failed:', err));
    }
  } else {
    qrTsWrapEl.style.display = 'none';
    qrTsImgEl.removeAttribute('src');
    lastQrTsUrl = '';
  }

  // LAN QR code
  if (lanConnectUrl) {
    qrLanWrapEl.style.display = 'block';
    scanHintEl.style.display = 'block';
    if (lanConnectUrl !== lastQrLanUrl) {
      lastQrLanUrl = lanConnectUrl;
      QRCode.toDataURL(lanConnectUrl, { margin: 1, width: 280 })
        .then((dataUrl) => {
          if (lastQrLanUrl === lanConnectUrl) qrLanImgEl.src = dataUrl;
        })
        .catch((err) => console.warn('[Renderer] LAN QR generation failed:', err));
    }
  } else {
    qrLanWrapEl.style.display = 'none';
    qrLanImgEl.removeAttribute('src');
    lastQrLanUrl = '';
  }

  // Hide scan hint if neither QR is shown
  if (!tsConnectUrl && !lanConnectUrl) {
    scanHintEl.style.display = 'none';
  }
}

function renderPresetSelect(): void {
  const prev = presetSelect.value;
  presetSelect.innerHTML = '';

  // Built-in options
  for (const opt of BUILTIN_OPTIONS) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    presetSelect.appendChild(el);
  }

  // Custom presets
  const customs = getCustomPresets();
  if (customs.length > 0) {
    const sep = document.createElement('option');
    sep.disabled = true;
    sep.textContent = '── Custom ──';
    presetSelect.appendChild(sep);

    for (const p of customs) {
      const el = document.createElement('option');
      el.value = p.autoFlag ? p.command + ' ' + p.autoFlag : p.command;
      el.textContent = p.autoFlag ? p.name + ' (auto)' : p.name;
      presetSelect.appendChild(el);
    }
  }

  // Restore the previously selected value
  presetSelect.value = prev;
  // Fall back to the empty terminal if the previous value no longer exists
  if (presetSelect.selectedIndex === -1) presetSelect.value = '';

  // Only sync to the server when the remote server is available
  if (remoteServerInfo) {
    console.log('[Preset Sync] Remote server available, syncing presets');
    syncPresetsToServer(customs);
  } else {
    console.log('[Preset Sync] Remote server not available, will sync when ready');
  }
}

function showPresetDialog(preset?: CustomPreset): Promise<CustomPreset | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';

    const isEdit = !!preset;
    dialog.innerHTML = `
      <h3>${isEdit ? 'Edit' : 'New'} Custom CLI Preset</h3>
      <div class="preset-form">
        <div class="preset-form-field">
          <label>Name</label>
          <input type="text" id="preset-name-input" placeholder="e.g. Aider, custom CLI" value="${preset?.name || ''}" />
        </div>
        <div class="preset-form-field">
          <label>Command</label>
          <input type="text" id="preset-cmd-input" placeholder="e.g. aider, my-cli" value="${preset?.command || ''}" />
        </div>
        <div class="preset-form-field">
          <label>Auto flag (optional)</label>
          <input type="text" id="preset-auto-input" placeholder="e.g. --yes, --yolo; leave empty for no auto mode" value="${preset?.autoFlag || ''}" />
        </div>
      </div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" style="background:var(--accent)">Save</button>
      </div>`;

    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const nameInput = dialog.querySelector('#preset-name-input') as HTMLInputElement;
    const cmdInput = dialog.querySelector('#preset-cmd-input') as HTMLInputElement;
    const autoInput = dialog.querySelector('#preset-auto-input') as HTMLInputElement;

    nameInput.focus();

    const cleanup = (result: CustomPreset | null) => { overlay.remove(); resolve(result); };

    dialog.querySelector('.btn-cancel')!.addEventListener('click', () => cleanup(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(null); });

    dialog.querySelector('.btn-close-confirm')!.addEventListener('click', () => {
      const name = nameInput.value.trim();
      const command = cmdInput.value.trim();
      if (!name || !command) {
        nameInput.style.borderColor = name ? '' : 'var(--danger)';
        cmdInput.style.borderColor = command ? '' : 'var(--danger)';
        return;
      }
      const id = preset?.id || `custom-${customPresetNextId++}`;
      cleanup({ id, name, command, autoFlag: autoInput.value.trim() });
    });

    // Enter key saves
    const handleEnter = (e: KeyboardEvent) => {
      if (e.key === 'Enter') dialog.querySelector<HTMLButtonElement>('.btn-close-confirm')!.click();
      if (e.key === 'Escape') cleanup(null);
    };
    nameInput.addEventListener('keydown', handleEnter);
    cmdInput.addEventListener('keydown', handleEnter);
    autoInput.addEventListener('keydown', handleEnter);
  });
}

function showPresetManageDialog(): void {
  const overlay = document.createElement('div');
  overlay.className = 'confirm-overlay';
  const dialog = document.createElement('div');
  dialog.className = 'confirm-dialog';
  dialog.style.minWidth = '360px';

  function render() {
    const customs = getCustomPresets();
    dialog.innerHTML = `<h3>Manage Custom Presets</h3>`;

    const listEl = document.createElement('div');
    listEl.className = 'preset-manage-list';

    if (customs.length === 0) {
      listEl.innerHTML = '<div class="preset-manage-empty">No custom presets yet. Click the "+" button in the toolbar to create one.</div>';
    } else {
      for (const p of customs) {
        const item = document.createElement('div');
        item.className = 'preset-manage-item';

        const info = document.createElement('div');
        info.className = 'preset-manage-item-info';
        const nameEl = document.createElement('div');
        nameEl.className = 'preset-manage-item-name';
        nameEl.textContent = p.name;
        const cmdEl = document.createElement('div');
        cmdEl.className = 'preset-manage-item-cmd';
        cmdEl.textContent = p.command + (p.autoFlag ? ` (auto: ${p.autoFlag})` : '');
        info.appendChild(nameEl);
        info.appendChild(cmdEl);

        const actions = document.createElement('div');
        actions.className = 'preset-manage-item-actions';

        const editBtn = document.createElement('button');
        editBtn.textContent = 'Edit';
        editBtn.addEventListener('click', async () => {
          const edited = await showPresetDialog(p);
          if (edited) {
            const list = getCustomPresets();
            const idx = list.findIndex(x => x.id === p.id);
            if (idx !== -1) { list[idx] = edited; saveCustomPresets(list); }
            renderPresetSelect();
            render();
          }
        });

        const delBtn = document.createElement('button');
        delBtn.className = 'danger';
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => {
          const list = getCustomPresets().filter(x => x.id !== p.id);
          saveCustomPresets(list);
          renderPresetSelect();
          render();
        });

        actions.appendChild(editBtn);
        actions.appendChild(delBtn);
        item.appendChild(info);
        item.appendChild(actions);
        listEl.appendChild(item);
      }
    }

    dialog.appendChild(listEl);

    const btns = document.createElement('div');
    btns.className = 'confirm-buttons';
    btns.style.marginTop = '16px';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'btn-cancel';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', () => overlay.remove());
    btns.appendChild(closeBtn);
    dialog.appendChild(btns);
  }

  render();
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });
}

// Initialize the custom-preset ID counter
(function initCustomPresetId() {
  const customs = getCustomPresets();
  for (const p of customs) {
    const m = p.id.match(/^custom-(\d+)$/);
    if (m) customPresetNextId = Math.max(customPresetNextId, parseInt(m[1]) + 1);
  }
})();

// Recent working directories
const RECENT_CWD_KEY = 'posse_recent_cwds';
const MAX_RECENT_CWDS = 8;

function getRecentCwds(): string[] {
  try { return JSON.parse(localStorage.getItem(RECENT_CWD_KEY) || '[]'); } catch { return []; }
}

function addRecentCwd(cwd: string): void {
  const list = getRecentCwds().filter(p => p !== cwd);
  list.unshift(cwd);
  if (list.length > MAX_RECENT_CWDS) list.length = MAX_RECENT_CWDS;
  localStorage.setItem(RECENT_CWD_KEY, JSON.stringify(list));
  // Sync to the main-process remote service config so mobile clients can reuse it when creating sessions
  window.posse.remoteAddRecentCwd(cwd).catch(() => { /* ignore */ });
}

function syncRecentCwdsToRemote(): void {
  const list = getRecentCwds();
  // Replay in old -> new order so the remote ends up in the same order as the desktop
  list.slice().reverse().forEach((cwd) => {
    window.posse.remoteAddRecentCwd(cwd).catch(() => { /* ignore */ });
  });
}

// DOM elements
const cwdInput = document.getElementById('cwd-input') as HTMLInputElement;
const cwdBrowseBtn = document.getElementById('cwd-browse-btn')!;
const cwdOpenBtn = document.getElementById('cwd-open-btn')!;
const cwdRecentBtn = document.getElementById('cwd-recent-btn')!;
const cwdRecentDropdown = document.getElementById('cwd-recent-dropdown')!;
const presetSelect = document.getElementById('preset-select') as HTMLSelectElement;
const presetAddBtn = document.getElementById('preset-add-btn')!;
const presetManageBtn = document.getElementById('preset-manage-btn')!;
const themeSelect = document.getElementById('theme-select')!;
const themeDisplay = document.getElementById('theme-display')!;
const themeDropdown = document.getElementById('theme-dropdown')!;
const toolbarTerminalClientBtn = document.getElementById('toolbar-terminal-client-btn')!;
const toolbarRestartDaemonBtn = document.getElementById('toolbar-restart-daemon-btn') as HTMLButtonElement | null;
const remoteServerInfoEl = document.getElementById('remote-server-info')!;
// Tap the connect URL to copy the full token-embedded link to the clipboard
remoteServerInfoEl.querySelector('.remote-info-url')?.addEventListener('click', (e) => {
  const el = e.currentTarget as HTMLElement;
  const link = el.dataset.copy;
  if (!link) return;
  void navigator.clipboard.writeText(link).then(() => {
    const prev = el.textContent;
    el.textContent = 'Copied link!';
    setTimeout(() => { el.textContent = prev; }, 1200);
  }).catch(() => { /* clipboard unavailable, ignore */ });
});
const newSessionOverlay = document.getElementById('new-session-overlay')!;
const newSessionCloseBtn = document.getElementById('new-session-close')!;
const newSessionCancelBtn = document.getElementById('new-session-cancel')!;
const newSessionCreateBtn = document.getElementById('new-session-create')!;
const fileTreeList = document.getElementById('file-tree-list')!;
const fileTreeRefreshBtn = document.getElementById('file-tree-refresh-btn')!;
const fileTreeUploadBtn = document.getElementById('file-tree-upload-btn') as HTMLButtonElement | null;

// Persistent workspace inspector
const inspectorTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('.inspector-tab'));
const inspectorPanels: Record<InspectorTab, HTMLElement> = {
  files: document.getElementById('inspector-files-panel')!,
  preview: document.getElementById('inspector-preview-panel')!,
  browser: document.getElementById('inspector-browser-panel')!,
  git: document.getElementById('inspector-git-panel')!,
};
type InspectorTab = 'files' | 'preview' | 'browser' | 'git';
let activeInspectorTab: InspectorTab = 'files';

function setInspectorTab(tab: InspectorTab, persist = true): void {
  activeInspectorTab = tab;
  for (const button of inspectorTabs) {
    const active = button.id === `inspector-${tab}-tab`;
    button.classList.toggle('active', active);
    button.setAttribute('aria-selected', String(active));
    button.tabIndex = active ? 0 : -1;
  }
  for (const [name, panel] of Object.entries(inspectorPanels) as Array<[InspectorTab, HTMLElement]>) {
    panel.hidden = name !== tab;
  }
  if (persist) localStorage.setItem('posse_inspector_tab', tab);
  requestAnimationFrame(() => scheduleBrowserBoundsSync());
}

inspectorTabs.forEach((button, index) => {
  button.addEventListener('click', () => {
    const tab = button.id.replace('inspector-', '').replace('-tab', '') as InspectorTab;
    setInspectorTab(tab);
  });
  button.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    const nextIndex = (index + direction + inspectorTabs.length) % inspectorTabs.length;
    inspectorTabs[nextIndex].focus();
    inspectorTabs[nextIndex].click();
  });
});

const savedInspectorTab = localStorage.getItem('posse_inspector_tab');
if (savedInspectorTab === 'files' || savedInspectorTab === 'preview' || savedInspectorTab === 'browser' || savedInspectorTab === 'git') {
  setInspectorTab(savedInspectorTab, false);
}

// ========== Inspector: read-only Git tab (workspace UX Phase 4) ==========
// Status + expandable diffs for the CURRENT project root (currentCwd). Read-only by design:
// no stage/commit/branch controls — Git mutation stays in the terminal.
const gitBranchEl = document.getElementById('inspector-git-branch')!;
const gitBodyEl = document.getElementById('inspector-git-body')!;
const gitRefreshBtn = document.getElementById('inspector-git-refresh') as HTMLButtonElement | null;

type GitStatusFile = { path: string; group: 'staged' | 'unstaged' | 'untracked' | 'conflicted'; code: string; oldPath?: string };

function gitInspectorEmpty(title: string, detail: string): void {
  gitBranchEl.textContent = '';
  gitBodyEl.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'inspector-git-empty';
  const strong = document.createElement('strong');
  strong.textContent = title;
  const span = document.createElement('span');
  span.textContent = detail;
  empty.appendChild(strong);
  empty.appendChild(span);
  gitBodyEl.appendChild(empty);
}

/** Render a unified diff with minimal +/-/@@ coloring. Diff text comes from git (trusted-ish) — always textContent into spans, never innerHTML. */
function buildDiffElement(diff: string, truncated: boolean): HTMLElement {
  const pre = document.createElement('pre');
  pre.className = 'inspector-git-diff';
  for (const line of diff.split('\n')) {
    const row = document.createElement('span');
    row.className =
      line.startsWith('+') && !line.startsWith('+++') ? 'diff-line diff-add' :
      line.startsWith('-') && !line.startsWith('---') ? 'diff-line diff-del' :
      line.startsWith('@@') ? 'diff-line diff-hunk' :
      'diff-line';
    row.textContent = line;
    pre.appendChild(row);
  }
  if (truncated) {
    const note = document.createElement('span');
    note.className = 'diff-line diff-truncated';
    note.textContent = '… diff truncated (200KB cap) — view in terminal';
    pre.appendChild(note);
  }
  return pre;
}

async function renderGitInspector(): Promise<void> {
  if (activeConnectionIsRemote) {
    gitInspectorEmpty('Git inspector is local-only', 'Remote projects are not supported yet. Use the terminal for git on remote hosts.');
    return;
  }
  const root = getActiveSessionCwd() || currentCwd;
  if (!root) {
    gitInspectorEmpty('No project selected', 'Open a project to see its git status.');
    return;
  }
  gitBranchEl.textContent = '…';
  gitBodyEl.innerHTML = '';
  const loading = document.createElement('div');
  loading.className = 'inspector-git-empty';
  loading.textContent = 'Loading git status…';
  gitBodyEl.appendChild(loading);

  // Register the root first — the main process authorizes git IPC against the inspector's
  // root-token boundary (same token system as the HTML preview).
  const reg = await window.posse.inspectorRegisterProjectRoot(root);
  if (!reg.ok) {
    gitInspectorEmpty('Project unavailable', reg.error || 'Could not register project root.');
    return;
  }
  const status = await window.posse.inspectorGitStatus(root);
  if (!status.ok) {
    if (status.notARepo) {
      gitInspectorEmpty('Not a git repository', 'This project has no .git — nothing to inspect.');
    } else {
      gitInspectorEmpty('Git status failed', status.error || 'unknown error');
    }
    return;
  }

  const aheadBehind = (status.ahead || status.behind)
    ? ` ↑${status.ahead || 0} ↓${status.behind || 0}`
    : '';
  gitBranchEl.textContent = `${status.branch || '(detached)'}${aheadBehind}`;
  gitBodyEl.innerHTML = '';

  const files = status.files || [];
  if (files.length === 0) {
    gitInspectorEmpty('Clean working tree', 'No staged, unstaged, or untracked changes.');
    return;
  }

  const GROUPS: Array<{ key: GitStatusFile['group']; label: string }> = [
    { key: 'conflicted', label: 'Conflicted' },
    { key: 'staged', label: 'Staged' },
    { key: 'unstaged', label: 'Unstaged' },
    { key: 'untracked', label: 'Untracked' },
  ];
  for (const group of GROUPS) {
    const groupFiles = files.filter((f) => f.group === group.key);
    if (groupFiles.length === 0) continue;
    const groupEl = document.createElement('details');
    groupEl.className = 'inspector-git-group';
    groupEl.open = group.key === 'conflicted' || group.key === 'unstaged';
    const summary = document.createElement('summary');
    summary.className = 'inspector-git-group-summary';
    summary.textContent = `${group.label} (${groupFiles.length})`;
    groupEl.appendChild(summary);
    for (const file of groupFiles) {
      const row = document.createElement('div');
      row.className = 'inspector-git-file';
      const codeEl = document.createElement('span');
      codeEl.className = 'inspector-git-file-code';
      codeEl.textContent = file.code;
      const pathEl = document.createElement('span');
      pathEl.className = 'inspector-git-file-path';
      pathEl.textContent = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
      row.appendChild(codeEl);
      row.appendChild(pathEl);
      groupEl.appendChild(row);
      // Expandable read-only diff under the row (lazy: fetched on first expand).
      const diffHost = document.createElement('div');
      diffHost.className = 'inspector-git-diff-host';
      diffHost.hidden = true;
      let diffLoaded = false;
      row.addEventListener('click', async () => {
        diffHost.hidden = !diffHost.hidden;
        if (diffHost.hidden || diffLoaded) return;
        diffLoaded = true;
        diffHost.textContent = 'Loading diff…';
        const res = await window.posse.inspectorGitDiff(root, file.path, group.key === 'staged', group.key === 'untracked');
        diffHost.innerHTML = '';
        if (!res.ok) {
          diffHost.textContent = res.error || 'diff failed';
          return;
        }
        if (!res.diff) {
          diffHost.textContent = '(no diff)';
          return;
        }
        diffHost.appendChild(buildDiffElement(res.diff, !!res.truncated));
      });
      groupEl.appendChild(diffHost);
    }
    gitBodyEl.appendChild(groupEl);
  }
}

// Refresh on tab select and via the refresh button. Re-render when the project changes while
// the tab is visible (cwd switches land via refreshGitInspectorIfActive from project clicks).
function refreshGitInspectorIfActive(): void {
  if (activeInspectorTab === 'git') void renderGitInspector();
}
gitRefreshBtn?.addEventListener('click', () => void renderGitInspector());
const gitTabBtn = document.getElementById('inspector-git-tab');
gitTabBtn?.addEventListener('click', () => void renderGitInspector());

const filePreviewName = document.getElementById('file-preview-name')!;
const filePreviewMeta = document.getElementById('file-preview-meta')!;
const filePreviewBody = document.getElementById('file-preview-body')!;
const filePreviewCloseBtn = document.getElementById('file-preview-close')!;
const filePreviewExternalBtn = document.getElementById('file-preview-external') as HTMLButtonElement;
const filePreviewState = document.getElementById('file-preview-state')!;
const filePreviewStateTitle = document.getElementById('file-preview-state-title')!;
const filePreviewStateMessage = document.getElementById('file-preview-state-message')!;
const filePreviewRetryBtn = document.getElementById('file-preview-retry') as HTMLButtonElement;
const filePreviewStateExternalBtn = document.getElementById('file-preview-state-external') as HTMLButtonElement;
let filePreview: FilePreview | null = null;
let filePreviewPath = '';
let previewRequestId = 0;
let previewRetry: { path: string; name: string } | null = null;
let projectPreviewRoot: { path: string; token: string } | null = null;

type PreviewState = 'empty' | 'loading' | 'ready' | 'error';

function setPreviewState(state: PreviewState, title: string, message: string, canOpenExternally = false): void {
  const ready = state === 'ready';
  filePreviewState.hidden = ready;
  filePreviewBody.hidden = !ready;
  filePreviewStateTitle.textContent = title;
  filePreviewStateMessage.textContent = message;
  filePreviewRetryBtn.hidden = state !== 'error';
  filePreviewStateExternalBtn.hidden = !canOpenExternally;
  filePreviewExternalBtn.hidden = !ready;
  filePreviewCloseBtn.hidden = state === 'empty';
}

function ensureFilePreview(): FilePreview {
  if (!filePreview) {
    filePreview = createFilePreview(filePreviewBody, {
      onSave: (path, content, expectedMtimeMs) => window.posse.writeFile(path, content, expectedMtimeMs),
      onToast: (message) => showBriefNotice(message),
    });
  }
  return filePreview;
}

async function resolveUnsavedPreviewChanges(): Promise<boolean> {
  if (!filePreview?.hasUnsavedChanges()) return true;

  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    overlay.setAttribute('role', 'presentation');
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'preview-unsaved-title');

    const title = document.createElement('h3');
    title.id = 'preview-unsaved-title';
    title.textContent = 'Save changes before continuing?';
    const message = document.createElement('p');
    message.textContent = 'This file has unsaved changes.';
    const actions = document.createElement('div');
    actions.className = 'confirm-buttons';
    const cancelButton = document.createElement('button');
    cancelButton.className = 'btn-cancel';
    cancelButton.type = 'button';
    cancelButton.textContent = 'Cancel';
    const discardButton = document.createElement('button');
    discardButton.className = 'btn-close-confirm';
    discardButton.type = 'button';
    discardButton.textContent = 'Discard';
    const saveButton = document.createElement('button');
    saveButton.className = 'toolbar-btn';
    saveButton.type = 'button';
    saveButton.textContent = 'Save';
    actions.append(cancelButton, discardButton, saveButton);
    dialog.append(title, message, actions);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const cleanup = (proceed: boolean): void => {
      overlay.remove();
      resolve(proceed);
    };
    cancelButton.addEventListener('click', () => cleanup(false));
    discardButton.addEventListener('click', () => {
      filePreview?.discardChanges();
      cleanup(true);
    });
    saveButton.addEventListener('click', async () => {
      saveButton.disabled = true;
      const saved = await filePreview?.save();
      if (saved) cleanup(true);
      else saveButton.disabled = false;
    });
    overlay.addEventListener('click', (event) => {
      if (event.target === overlay) cleanup(false);
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cleanup(false);
      }
    });
    cancelButton.focus();
  });
}

async function closeFilePreview(): Promise<void> {
  if (!(await resolveUnsavedPreviewChanges())) return;
  previewRequestId += 1;
  filePreviewPath = '';
  updateTreeSelection();
  previewRetry = null;
  filePreviewName.textContent = 'Preview';
  filePreviewMeta.textContent = '';
  setPreviewState('empty', 'Select a file to preview', 'Your terminal remains available while you inspect files.');
}

async function openFilePreview(filePath: string, name: string): Promise<void> {
  if (filePreviewPath === filePath && filePreview?.hasUnsavedChanges()) {
    setInspectorTab('preview');
    return;
  }
  if (filePreviewPath && filePreviewPath !== filePath && !(await resolveUnsavedPreviewChanges())) return;
  const requestId = ++previewRequestId;
  filePreviewPath = filePath;
  updateTreeSelection();
  previewRetry = { path: filePath, name };
  setInspectorTab('preview');
  filePreviewName.textContent = name;
  filePreviewName.title = filePath;
  filePreviewMeta.textContent = '';
  setPreviewState('loading', 'Loading preview', `Reading ${name}…`);
  const ext = (filePath.split('.').pop() || '').toLowerCase();

  if (ext === 'pdf') {
    let pdf: { ok: boolean; dataUrl?: string; size?: number; ext?: string };
    try {
      pdf = await window.posse.readFileBase64(filePath);
    } catch (err) {
      console.error('readFileBase64 failed', err);
      if (requestId === previewRequestId) {
        setPreviewState('error', 'Preview unavailable', 'The PDF could not be read. You can retry or open it externally.', true);
      }
      return;
    }
    if (!pdf.ok || !pdf.dataUrl) {
      if (requestId === previewRequestId) {
        setPreviewState('error', 'Preview unavailable', 'This PDF cannot be displayed here. You can retry or open it externally.', true);
      }
      return;
    }
    if (requestId !== previewRequestId) return;
    const kb = pdf.size ? (pdf.size / 1024).toFixed(1) : '0';
    filePreviewMeta.textContent = `${pdf.ext || ext} · ${kb} KB`;
    ensureFilePreview().showPdf(pdf.dataUrl, filePath);
    setPreviewState('ready', '', '');
    return;
  }

  // Images → read as a base64 data URL and show inline.
  if (isImageExt(ext) && ext !== 'svg') {
    let img: { ok: boolean; dataUrl?: string; size?: number; ext?: string };
    try {
      img = await window.posse.readFileBase64(filePath);
    } catch (err) {
      console.error('readFileBase64 failed', err);
      if (requestId === previewRequestId) {
        setPreviewState('error', 'Preview unavailable', 'The image could not be read. You can retry or open it externally.', true);
      }
      return;
    }
    if (!img.ok || !img.dataUrl) {
      if (requestId === previewRequestId) {
        setPreviewState('error', 'Preview unavailable', 'This image cannot be displayed here. You can retry or open it externally.', true);
      }
      return;
    }
    if (requestId !== previewRequestId) return;
    const kb = img.size ? (img.size / 1024).toFixed(1) : '0';
    filePreviewMeta.textContent = `${img.ext || ext} · ${kb} KB`;
    ensureFilePreview().showImage(img.dataUrl, img.ext || ext);
    setPreviewState('ready', '', '');
    return;
  }

  let res: { ok: boolean; content?: string; size?: number; ext?: string; error?: string };
  try {
    res = await window.posse.readFile(filePath);
  } catch (err) {
    console.error('readFile failed', err);
    if (requestId === previewRequestId) {
      setPreviewState('error', 'Preview unavailable', 'The file could not be read. You can retry or open it externally.', true);
    }
    return;
  }
  if (!res.ok) {
    if (requestId === previewRequestId) {
      setPreviewState('error', 'Preview unavailable', res.error || 'This file cannot be displayed here. You can open it externally.', true);
    }
    return;
  }
  if (requestId !== previewRequestId) return;
  const kb = res.size ? (res.size / 1024).toFixed(1) : '0';
  // Path metadata: show the project-relative path so the user can tell identically-named
  // files apart; fall back to the absolute path's parent dir for files outside the root.
  const activeRoot = getActiveSessionCwd() || currentCwd;
  const rel = activeRoot ? relativePathWithinRoot(activeRoot, filePath) : null;
  const pathMeta = rel && rel !== name ? rel : filePath.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  filePreviewMeta.textContent = `${res.ext || 'txt'} · ${kb} KB · ${pathMeta}`;
  filePreviewMeta.title = filePath;
  // The preview picks the render mode from the extension.
  // Pass the absolute path so in-app edits know what to save.
  const htmlPreviewUrl = res.ext === 'html' || res.ext === 'htm'
    ? await getProjectHtmlPreviewUrl(filePath)
    : undefined;
  if (requestId !== previewRequestId) return;
  if (htmlPreviewUrl && projectPreviewRoot) {
    filePreviewMeta.textContent = `${filePreviewMeta.textContent} · ${projectPreviewRoot.path.split(/[/\\]/).filter(Boolean).pop()}`;
  }
  ensureFilePreview().show(res.content || '', res.ext || '', filePath, htmlPreviewUrl, res.mtimeMs);
  setPreviewState('ready', '', '');
}

function relativePathWithinRoot(rootPath: string, filePath: string): string | null {
  const normalizedRoot = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedFile = filePath.replace(/\\/g, '/');
  const prefix = `${normalizedRoot}/`;
  return normalizedFile.startsWith(prefix) ? normalizedFile.slice(prefix.length) : null;
}

async function getProjectHtmlPreviewUrl(filePath: string): Promise<string | undefined> {
  if (activeConnectionIsRemote) return undefined;
  const rootPath = getActiveSessionCwd();
  const relativePath = relativePathWithinRoot(rootPath, filePath);
  if (!relativePath) return undefined;

  if (!projectPreviewRoot || projectPreviewRoot.path !== rootPath) {
    const registration = await window.posse.inspectorRegisterProjectRoot(rootPath);
    if (!registration.ok || !registration.token) return undefined;
    projectPreviewRoot = { path: rootPath, token: registration.token };
  }
  const result = await window.posse.inspectorProjectPreviewUrl(projectPreviewRoot.token, relativePath);
  return result.ok ? result.url : undefined;
}

filePreviewCloseBtn.addEventListener('click', () => { void closeFilePreview(); });
filePreviewExternalBtn.addEventListener('click', () => {
  if (filePreviewPath) window.posse.openFile(filePreviewPath);
});
filePreviewStateExternalBtn.addEventListener('click', () => {
  if (filePreviewPath) window.posse.openFile(filePreviewPath);
});
filePreviewRetryBtn.addEventListener('click', () => {
  if (previewRetry) void openFilePreview(previewRetry.path, previewRetry.name);
});

const fileTreePath = document.getElementById('file-tree-path')!;
const fileTreePanel = document.getElementById('file-tree-panel')!;
const fileTreeToggle = document.getElementById('file-tree-toggle')!;
const fileTreeResizer = document.getElementById('file-tree-resizer')!;
const terminalArea = document.getElementById('terminal-area')!;
const terminalContent = document.getElementById('terminal-content')!;
const acpContent = document.getElementById('acp-content')!;
const emptyState = document.getElementById('empty-state')!;

function requiredBrowserElement<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Browser UI is missing #${id}`);
  return element as T;
}

const browserViewport = requiredBrowserElement<HTMLElement>('browser-viewport');
const browserAddressForm = requiredBrowserElement<HTMLFormElement>('browser-address-form');
const browserAddress = requiredBrowserElement<HTMLInputElement>('browser-address');
const browserBackBtn = requiredBrowserElement<HTMLButtonElement>('browser-back');
const browserForwardBtn = requiredBrowserElement<HTMLButtonElement>('browser-forward');
const browserReloadBtn = requiredBrowserElement<HTMLButtonElement>('browser-reload');
const browserExternalBtn = requiredBrowserElement<HTMLButtonElement>('browser-external');
const browserDevToolsBtn = requiredBrowserElement<HTMLButtonElement>('browser-devtools');
const browserCredentialsBtn = requiredBrowserElement<HTMLButtonElement>('browser-credentials');
const browserExpandBtn = requiredBrowserElement<HTMLButtonElement>('browser-expand');
const browserClearBtn = requiredBrowserElement<HTMLButtonElement>('browser-clear');
const browserCloseBtn = requiredBrowserElement<HTMLButtonElement>('browser-close');
const browserSecurity = requiredBrowserElement<HTMLElement>('browser-security');
const browserOriginLabel = requiredBrowserElement<HTMLElement>('browser-origin-label');
const browserAgentOwner = requiredBrowserElement<HTMLElement>('browser-agent-owner');
const browserEmpty = requiredBrowserElement<HTMLElement>('browser-empty');
const browserError = requiredBrowserElement<HTMLElement>('browser-error');
const browserErrorMessage = requiredBrowserElement<HTMLElement>('browser-error-message');
const browserRetryBtn = requiredBrowserElement<HTMLButtonElement>('browser-retry');
const browserPermission = requiredBrowserElement<HTMLElement>('browser-permission');
const browserPermissionTitle = requiredBrowserElement<HTMLElement>('browser-permission-title');
const browserPermissionOrigin = requiredBrowserElement<HTMLElement>('browser-permission-origin');
const browserPermissionAllow = requiredBrowserElement<HTMLButtonElement>('browser-permission-allow');
const browserPermissionDeny = requiredBrowserElement<HTMLButtonElement>('browser-permission-deny');
const browserCredentialsMenu = requiredBrowserElement<HTMLElement>('browser-credentials-menu');
const browserCredentialsList = requiredBrowserElement<HTMLElement>('browser-credentials-list');
const browserCredentialsStatus = requiredBrowserElement<HTMLElement>('browser-credentials-status');
const browserCredentialsSearch = requiredBrowserElement<HTMLInputElement>('browser-credentials-search');
const browserCredentialsRemembered = requiredBrowserElement<HTMLElement>('browser-credentials-remembered');
const browserPasskeyExternal = requiredBrowserElement<HTMLButtonElement>('browser-passkey-external');
const browserTabsEl = requiredBrowserElement<HTMLElement>('browser-tabs');
const browserNewTabBtn = requiredBrowserElement<HTMLButtonElement>('browser-new-tab');
const browserReopenTabBtn = requiredBrowserElement<HTMLButtonElement>('browser-reopen-tab');
const browserProfileSelect = requiredBrowserElement<HTMLSelectElement>('browser-profile-select');
const browserHistoryBtn = requiredBrowserElement<HTMLButtonElement>('browser-history-btn');
const browserHistoryPanel = requiredBrowserElement<HTMLElement>('browser-history-panel');
const browserHistoryProfileLabel = requiredBrowserElement<HTMLElement>('browser-history-profile-label');
const browserHistoryClose = requiredBrowserElement<HTMLButtonElement>('browser-history-close');
const browserHistorySearch = requiredBrowserElement<HTMLInputElement>('browser-history-search');
const browserHistoryRange = requiredBrowserElement<HTMLSelectElement>('browser-history-range');
const browserHistoryClearRange = requiredBrowserElement<HTMLButtonElement>('browser-history-clear-range');
const browserHistoryClearAll = requiredBrowserElement<HTMLButtonElement>('browser-history-clear-all');
const browserHistoryList = requiredBrowserElement<HTMLElement>('browser-history-list');
const browserHistoryEmpty = requiredBrowserElement<HTMLElement>('browser-history-empty');

const BROWSER_RELOAD_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>';
const BROWSER_STOP_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>';
const BROWSER_EXPAND_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/></svg>';
const BROWSER_CONTRACT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8h5V3M21 8h-5V3M3 16h5v5M21 16h-5v5"/></svg>';

let browserState: EmbeddedBrowserState = {
  url: '', title: 'Browser', isLoading: false, canGoBack: false, canGoForward: false, security: 'neutral',
};
let browserHasPage = false;
let browserExpanded = false;
let browserBoundsFrame: number | null = null;
let browserPermissionRequest: { id: string; permission: string; origin: string } | null = null;
let browserOverlayOpen = false;
let browserTabs: BrowserTabsState = {
  tabs: [], activeTabId: null, agentControlledTabId: null, closedTabCount: 0,
};
let browserProfileId: 'default' | 'private' = 'default';
let browserHistoryOpen = false;
let browserHistoryEntries: BrowserHistoryEntryView[] = [];
let browserHistorySearchTimer: number | null = null;
let draggingBrowserTabId: string | null = null;

function browserOrigin(url: string): string {
  try { return new URL(url).origin; }
  catch { return 'No page loaded'; }
}

function browserSecurityLabel(state: EmbeddedBrowserState['security']): string {
  if (state === 'secure') return 'Secure HTTPS page';
  if (state === 'local') return 'Local development page';
  if (state === 'insecure') return 'Not secure: HTTP page';
  return 'No page loaded';
}

function renderBrowserState(): void {
  browserBackBtn.disabled = !browserState.canGoBack;
  browserForwardBtn.disabled = !browserState.canGoForward;
  browserExternalBtn.disabled = !browserState.url;
  browserDevToolsBtn.disabled = !browserState.url;
  browserCredentialsBtn.disabled = !browserState.url;
  browserReloadBtn.innerHTML = browserState.isLoading ? BROWSER_STOP_ICON : BROWSER_RELOAD_ICON;
  browserReloadBtn.title = browserState.isLoading ? 'Stop loading' : 'Reload';
  browserReloadBtn.setAttribute('aria-label', browserReloadBtn.title);
  browserSecurity.dataset.security = browserState.security;
  const securityLabel = browserSecurityLabel(browserState.security);
  browserSecurity.title = securityLabel;
  browserSecurity.setAttribute('aria-label', securityLabel);
  browserOriginLabel.textContent = browserState.url ? browserOrigin(browserState.url) : 'No page loaded';
  browserOriginLabel.title = browserState.url || '';
  if (document.activeElement !== browserAddress && browserState.url) browserAddress.value = browserState.url;
  browserEmpty.hidden = browserHasPage || Boolean(browserState.error);
  browserError.hidden = !browserState.error;
  browserErrorMessage.textContent = browserState.error || '';
  scheduleBrowserBoundsSync();
}

async function navigateEmbeddedBrowser(input: string): Promise<void> {
  browserHasPage = true;
  browserState = { ...browserState, error: undefined, isLoading: true };
  renderBrowserState();
  const result = await window.posse.browserNavigate(input);
  if (!result.ok) {
    browserState = { ...browserState, isLoading: false, error: result.error || 'The page could not be opened.' };
    renderBrowserState();
  }
}

function browserTabInitial(title: string): string {
  const trimmed = title.trim();
  if (!trimmed || trimmed === 'New Tab') return '•';
  return trimmed.slice(0, 1).toUpperCase();
}

function renderBrowserTabs(): void {
  const scrollLeft = browserTabsEl.scrollLeft;
  browserTabsEl.replaceChildren();
  for (const tab of browserTabs.tabs) {
    const active = tab.id === browserTabs.activeTabId;
    const item = document.createElement('div');
    item.className = 'browser-tab';
    if (active) item.classList.add('active');
    if (tab.agentControlled) item.classList.add('agent-controlled');
    if (tab.isPopup) item.classList.add('popup');
    if (tab.profileId === 'private') item.classList.add('private');
    item.dataset.tabId = tab.id;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', String(active));
    item.tabIndex = active ? 0 : -1;
    item.draggable = true;

    const icon = document.createElement('span');
    icon.className = 'browser-tab-favicon';
    if (tab.faviconUrl) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = tab.faviconUrl;
      img.addEventListener('error', () => {
        img.remove();
        icon.textContent = browserTabInitial(tab.title);
      });
      icon.append(img);
    } else {
      icon.textContent = browserTabInitial(tab.title);
    }

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'browser-tab-main';
    main.title = tab.isPopup && tab.openerTabId
      ? `${tab.title || 'New Tab'} (opened from another tab; closing returns to opener)`
      : (tab.url || tab.title || 'New Tab');
    const title = document.createElement('span');
    title.className = 'browser-tab-title';
    title.textContent = tab.title || 'New Tab';
    main.append(title);
    if (tab.isLoading) {
      const spinner = document.createElement('span');
      spinner.className = 'browser-tab-loading';
      spinner.setAttribute('aria-label', 'Loading');
      main.append(spinner);
    }
    if (tab.agentControlled) {
      const badge = document.createElement('span');
      badge.className = 'browser-tab-agent';
      badge.textContent = 'Agent';
      badge.title = 'An agent controls this tab';
      main.append(badge);
    }
    main.addEventListener('click', () => { void window.posse.browserActivateTab(tab.id); });

    const duplicate = document.createElement('button');
    duplicate.type = 'button';
    duplicate.className = 'browser-tab-action browser-tab-duplicate';
    duplicate.textContent = '⧉';
    duplicate.title = 'Duplicate tab';
    duplicate.setAttribute('aria-label', `Duplicate ${tab.title || 'tab'}`);
    duplicate.addEventListener('click', (event) => {
      event.stopPropagation();
      void window.posse.browserDuplicateTab(tab.id);
    });

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'browser-tab-action browser-tab-close';
    close.textContent = '×';
    close.title = 'Close tab';
    close.setAttribute('aria-label', `Close ${tab.title || 'tab'}`);
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      void closeBrowserTab(tab.id);
    });

    item.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        void window.posse.browserActivateTab(tab.id);
      }
    });
    item.addEventListener('dragstart', (event) => {
      draggingBrowserTabId = tab.id;
      item.classList.add('dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', tab.id);
      }
    });
    item.addEventListener('dragend', () => {
      draggingBrowserTabId = null;
      item.classList.remove('dragging');
      for (const el of browserTabsEl.querySelectorAll('.drag-over')) el.classList.remove('drag-over');
    });
    item.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      if (draggingBrowserTabId && draggingBrowserTabId !== tab.id) item.classList.add('drag-over');
    });
    item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
    item.addEventListener('drop', (event) => {
      event.preventDefault();
      item.classList.remove('drag-over');
      const sourceId = draggingBrowserTabId || event.dataTransfer?.getData('text/plain') || '';
      if (!sourceId || sourceId === tab.id) return;
      const fromIndex = browserTabs.tabs.findIndex((entry) => entry.id === sourceId);
      const toIndex = browserTabs.tabs.findIndex((entry) => entry.id === tab.id);
      if (fromIndex < 0 || toIndex < 0) return;
      void window.posse.browserReorderTab(sourceId, toIndex);
    });

    item.append(icon, main, duplicate, close);
    browserTabsEl.append(item);
  }
  browserTabsEl.scrollLeft = scrollLeft;
  browserReopenTabBtn.disabled = browserTabs.closedTabCount === 0;
  browserReopenTabBtn.title = browserTabs.closedTabCount > 0
    ? `Reopen closed tab (${browserTabs.closedTabCount})`
    : 'Reopen closed tab';
  browserProfileSelect.value = browserProfileId;
}

async function closeBrowserTab(tabId: string, force = false): Promise<void> {
  const result = await window.posse.browserCloseTab(tabId, force);
  if (!result.ok) {
    if (result.error) showNavToast(result.error);
    return;
  }
  if (result.confirm && !force) {
    const download = result.confirm === 'download';
    const form = result.confirm === 'form';
    const title = download
      ? 'This tab has an active download. Close it?'
      : 'This tab has an unsaved form. Close it?';
    const message = download
      ? 'A download started from this tab. Closing it may interrupt the download.'
      : form ? 'A form field in this tab contains text. Closing it discards the input.' : 'Close this tab?';
    const confirmed = await confirmDangerDialog(title, message, 'Close tab');
    if (!confirmed) return;
    await window.posse.browserCloseTab(tabId, true);
  }
}

function formatHistoryTime(visitedAt: number): string {
  try {
    return new Date(visitedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function historyClearRangeBounds(): { from?: number; to?: number } {
  const now = Date.now();
  const range = browserHistoryRange.value;
  if (range === 'hour') return { from: now - 60 * 60 * 1000, to: now };
  if (range === 'day') return { from: now - 24 * 60 * 60 * 1000, to: now };
  if (range === 'week') return { from: now - 7 * 24 * 60 * 60 * 1000, to: now };
  return {};
}

function renderBrowserHistory(): void {
  browserHistoryList.replaceChildren();
  browserHistoryEmpty.hidden = browserHistoryEntries.length > 0;
  browserHistoryProfileLabel.textContent = browserProfileId === 'private'
    ? 'Private profile · not saved'
    : 'Default profile · saved';
  for (const entry of browserHistoryEntries) {
    const row = document.createElement('div');
    row.className = 'browser-history-row';
    row.setAttribute('role', 'listitem');
    const main = document.createElement('div');
    main.className = 'browser-history-main';
    const title = document.createElement('div');
    title.className = 'browser-history-title';
    title.textContent = entry.title || entry.origin;
    const url = document.createElement('div');
    url.className = 'browser-history-url';
    url.textContent = entry.url;
    const meta = document.createElement('div');
    meta.className = 'browser-history-meta';
    const origin = document.createElement('span');
    origin.textContent = entry.origin;
    const time = document.createElement('span');
    time.textContent = formatHistoryTime(entry.visitedAt);
    meta.append(origin, time);
    main.append(title, url, meta);

    const actions = document.createElement('div');
    actions.className = 'browser-history-actions';
    const openCurrent = document.createElement('button');
    openCurrent.type = 'button';
    openCurrent.className = 'browser-credential-action';
    openCurrent.textContent = 'Open';
    openCurrent.title = 'Open in current tab';
    openCurrent.addEventListener('click', () => { void openHistoryEntry(entry.url, 'current'); });
    const openNew = document.createElement('button');
    openNew.type = 'button';
    openNew.className = 'browser-credential-action';
    openNew.textContent = 'New tab';
    openNew.title = 'Open in new tab';
    openNew.addEventListener('click', () => { void openHistoryEntry(entry.url, 'new'); });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'browser-credential-action';
    remove.textContent = 'Delete';
    remove.title = 'Delete this history entry';
    remove.addEventListener('click', async () => {
      await window.posse.browserHistoryDelete(browserProfileId, entry.id);
      await loadBrowserHistory();
    });
    actions.append(openCurrent, openNew, remove);
    row.append(main, actions);
    browserHistoryList.append(row);
  }
}

async function loadBrowserHistory(): Promise<void> {
  const query = browserHistorySearch.value.trim();
  browserHistoryEntries = await window.posse.browserHistoryList(browserProfileId, query || undefined);
  renderBrowserHistory();
}

async function openHistoryEntry(url: string, target: 'current' | 'new'): Promise<void> {
  if (fileTreeCollapsed) setInspectorCollapsed(false);
  setInspectorTab('browser');
  setBrowserHistoryOpen(false);
  if (target === 'new') await window.posse.browserCreateTab(url, browserProfileId);
  else await navigateEmbeddedBrowser(url);
}

function setBrowserHistoryOpen(open: boolean): void {
  browserHistoryOpen = open;
  browserHistoryPanel.hidden = !open;
  browserHistoryPanel.closest('#inspector-browser-panel')?.classList.toggle('browser-history-open', open);
  browserHistoryBtn.setAttribute('aria-pressed', String(open));
  if (open) {
    browserCredentialsMenu.hidden = true;
    void loadBrowserHistory().then(() => browserHistorySearch.focus());
  }
  scheduleBrowserBoundsSync();
}

async function openSessionLink(url: string, disposition: 'embedded' | 'external'): Promise<void> {
  if (disposition === 'external') {
    const result = await window.posse.browserOpenExternal(url);
    if (!result.ok && result.error) showNavToast(result.error);
    return;
  }
  if (fileTreeCollapsed) setInspectorCollapsed(false);
  setInspectorTab('browser');
  await navigateEmbeddedBrowser(url);
}

function credentialActionLabel(code: string | undefined): string {
  if (code === 'missing') return 'rbw is not installed';
  if (code === 'locked') return 'Unlock rbw, then try again';
  if (code === 'not-configured') return 'Configure rbw first';
  if (code === 'no-match') return 'No login matches this origin';
  if (code === 'timeout') return 'rbw timed out';
  if (code === 'invalid-output') return 'rbw returned an unsupported response';
  if (code === 'auth-failed') return 'rbw authentication failed';
  if (code === 'off-origin') return 'Confirm to fill a login not listed for this origin';
  return code ? 'Credential provider unavailable' : 'Find a matching login';
}

type CredentialCandidateView = {
  token: string; id: string; name: string;
  username?: string; folder?: string; organization?: string; collection?: string;
  match: 'exact-origin' | 'same-host' | 'search'; offItemOrigin: boolean;
};

function renderCredentialCandidates(candidates: CredentialCandidateView[]): void {
  browserCredentialsList.replaceChildren();
  for (const candidate of candidates) {
    const row = document.createElement('div');
    row.className = 'browser-credential-row';
    row.dataset.offOrigin = String(candidate.offItemOrigin);
    const label = document.createElement('div');
    label.className = 'browser-credential-label';
    label.textContent = candidate.name;
    const detail = document.createElement('span');
    const detailParts = [candidate.username, candidate.folder, candidate.organization, candidate.collection, candidate.match]
      .filter((part) => typeof part === 'string' && part.length > 0);
    detail.textContent = detailParts.join(' · ') || candidate.match;
    label.append(detail);
    const actions = document.createElement('div');
    actions.className = 'browser-credential-actions';
    const fill = document.createElement('button');
    fill.className = 'browser-credential-action';
    fill.type = 'button';
    fill.textContent = 'Fill login';
    fill.addEventListener('click', async () => {
      fill.disabled = true;
      const action = await fillCredential(candidate, 'login');
      fill.disabled = false;
      browserCredentialsStatus.textContent = action.ok ? 'Login fields filled' : credentialActionLabel(action.code);
    });
    const totp = document.createElement('button');
    totp.className = 'browser-credential-action';
    totp.type = 'button';
    totp.textContent = 'Fill TOTP';
    totp.addEventListener('click', async () => {
      totp.disabled = true;
      const action = await fillCredential(candidate, 'totp');
      totp.disabled = false;
      browserCredentialsStatus.textContent = action.ok
        ? (action.status === 'submitted' ? 'TOTP filled and submitted' : action.status === 'site-submitted' ? 'Site submitted the code' : 'TOTP filled only')
        : credentialActionLabel(action.code);
    });
    const remember = document.createElement('button');
    remember.className = 'browser-credential-action';
    remember.type = 'button';
    remember.textContent = 'Remember';
    remember.addEventListener('click', async () => {
      remember.disabled = true;
      const action = await window.posse.browserCredentialRemember(candidate.token);
      remember.disabled = false;
      browserCredentialsStatus.textContent = action.ok ? 'Remembered for this origin' : credentialActionLabel(action.code);
      if (action.ok) await loadRememberedMappings();
    });
    actions.append(fill, totp, remember);
    row.append(label, actions);
    browserCredentialsList.append(row);
  }
}

// Off-origin fills require explicit confirmation + main revalidation. The renderer never
// holds secrets or URIs; it only asks the user to confirm the off-origin warning, then
// calls acknowledgeOffOrigin (which flips the token's acknowledged flag in main) before
// retrying the fill. Both login and TOTP follow this gate.
async function fillCredential(
  candidate: CredentialCandidateView,
  kind: 'login' | 'totp',
): Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }> {
  if (candidate.offItemOrigin) {
    const confirmed = await confirmDangerDialog(
      'Fill a login not listed for this origin?',
      `“${candidate.name}” is not registered to the current page origin. Fill it only if you trust this site.`,
      'Fill anyway',
    );
    if (!confirmed) return { ok: false, code: 'no-match' };
    const ack = await window.posse.browserCredentialAcknowledgeOffOrigin(candidate.token);
    if (!ack.ok) return ack;
  }
  return kind === 'login'
    ? window.posse.browserCredentialFillLogin(candidate.token)
    : window.posse.browserCredentialFillTotp(candidate.token, true);
}

async function loadBrowserCredentials(): Promise<void> {
  browserCredentialsSearch.value = '';
  browserCredentialsList.replaceChildren();
  browserCredentialsStatus.textContent = 'Looking up matching logins...';
  const result = await window.posse.browserCredentialCandidates();
  if (!result.ok || !result.candidates?.length) {
    browserCredentialsStatus.textContent = credentialActionLabel(result.code);
    // No/multiple match → expose manual search so the user can pick a credential.
    browserCredentialsSearch.focus();
    return;
  }
  browserCredentialsStatus.textContent = `${result.candidates.length} matching login${result.candidates.length === 1 ? '' : 's'}`;
  renderCredentialCandidates(result.candidates);
}

// Debounced manual search (~150ms). Metadata-only; never retrieves secrets. Replaces the
// candidate list with search results ranked exact-origin → same-host → search.
let credentialSearchTimer: number | null = null;
browserCredentialsSearch.addEventListener('input', () => {
  const query = browserCredentialsSearch.value.trim();
  if (credentialSearchTimer !== null) clearTimeout(credentialSearchTimer);
  if (!query) {
    // Empty query → reload origin-matched candidates (clears transient search results).
    void loadBrowserCredentials();
    return;
  }
  credentialSearchTimer = window.setTimeout(async () => {
    browserCredentialsStatus.textContent = `Searching “${query}”…`;
    const result = await window.posse.browserCredentialSearch(query);
    if (!result.ok || !result.candidates?.length) {
      browserCredentialsList.replaceChildren();
      browserCredentialsStatus.textContent = credentialActionLabel(result.code);
      return;
    }
    browserCredentialsStatus.textContent = `${result.candidates.length} search result${result.candidates.length === 1 ? '' : 's'}`;
    renderCredentialCandidates(result.candidates);
  }, 150);
});

async function loadRememberedMappings(): Promise<void> {
  const result = await window.posse.browserCredentialMappingsList();
  browserCredentialsRemembered.replaceChildren();
  if (!result.ok || !result.mappings?.length) {
    browserCredentialsRemembered.hidden = true;
    return;
  }
  browserCredentialsRemembered.hidden = false;
  const sub = document.createElement('div');
  sub.className = 'browser-credentials-subheading';
  sub.textContent = 'Remembered mappings';
  browserCredentialsRemembered.append(sub);
  for (const mapping of result.mappings) {
    const row = document.createElement('div');
    row.className = 'browser-credential-row';
    const label = document.createElement('div');
    label.className = 'browser-credential-label';
    label.textContent = mapping.name;
    const detail = document.createElement('span');
    detail.textContent = `${mapping.origin}${mapping.username ? ` · ${mapping.username}` : ''}`;
    label.append(detail);
    const actions = document.createElement('div');
    actions.className = 'browser-credential-actions';
    const remove = document.createElement('button');
    remove.className = 'browser-credential-action';
    remove.type = 'button';
    remove.textContent = 'Remove';
    remove.addEventListener('click', async () => {
      const confirmed = await confirmDangerDialog(
        'Remove remembered mapping?',
        `“${mapping.name}” will no longer be suggested for ${mapping.origin}.`,
        'Remove',
      );
      if (!confirmed) return;
      const action = await window.posse.browserCredentialMappingRemove(mapping.origin);
      if (action.ok) await loadRememberedMappings();
    });
    actions.append(remove);
    row.append(label, actions);
    browserCredentialsRemembered.append(row);
  }
}

function syncBrowserBounds(): void {
  browserBoundsFrame = null;
  if (activeInspectorTab !== 'browser' && browserExpanded) {
    browserExpanded = false;
    fileTreePanel.classList.remove('browser-expanded');
    browserExpandBtn.innerHTML = BROWSER_EXPAND_ICON;
    browserExpandBtn.title = 'Expand browser';
    browserExpandBtn.setAttribute('aria-label', 'Expand browser');
  }
  const rect = browserViewport.getBoundingClientRect();
  const visible = activeInspectorTab === 'browser'
    && !fileTreePanel.classList.contains('collapsed')
    && browserHasPage
    && !browserState.error
    && !browserOverlayOpen
    && !browserHistoryOpen;
  window.posse.browserSetBounds({
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
    visible,
  });
}

function scheduleBrowserBoundsSync(): void {
  if (browserBoundsFrame !== null) return;
  browserBoundsFrame = requestAnimationFrame(syncBrowserBounds);
}

function permissionLabel(permission: string): string {
  if (permission === 'media') return 'Use camera or microphone';
  if (permission === 'geolocation') return 'Use your location';
  if (permission === 'notifications') return 'Show notifications';
  return `Use ${permission}`;
}

async function resolveBrowserPermission(allow: boolean): Promise<void> {
  const request = browserPermissionRequest;
  if (!request) return;
  browserPermissionRequest = null;
  browserPermission.hidden = true;
  await window.posse.browserResolvePermission(request.id, allow);
  scheduleBrowserBoundsSync();
}

browserAddressForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const input = browserAddress.value.trim();
  if (!input) return;
  await navigateEmbeddedBrowser(input);
});
browserBackBtn.addEventListener('click', () => window.posse.browserBack());
browserForwardBtn.addEventListener('click', () => window.posse.browserForward());
browserReloadBtn.addEventListener('click', () => window.posse.browserReloadOrStop());
browserExternalBtn.addEventListener('click', async () => {
  const result = await window.posse.browserOpenExternal();
  if (!result.ok && result.error) showNavToast(result.error);
});
browserDevToolsBtn.addEventListener('click', () => window.posse.browserOpenDevTools());
browserCredentialsBtn.addEventListener('click', async () => {
  const open = browserCredentialsMenu.hidden;
  browserCredentialsMenu.hidden = !open;
  if (open) {
    await loadBrowserCredentials();
    await loadRememberedMappings();
  }
  scheduleBrowserBoundsSync();
});
browserPasskeyExternal.addEventListener('click', async () => {
  const result = await window.posse.browserOpenExternal();
  if (!result.ok && result.error) browserCredentialsStatus.textContent = result.error;
});
browserExpandBtn.addEventListener('click', () => {
  browserExpanded = !browserExpanded;
  fileTreePanel.classList.toggle('browser-expanded', browserExpanded);
  browserExpandBtn.innerHTML = browserExpanded ? BROWSER_CONTRACT_ICON : BROWSER_EXPAND_ICON;
  browserExpandBtn.title = browserExpanded ? 'Restore browser width' : 'Expand browser';
  browserExpandBtn.setAttribute('aria-label', browserExpandBtn.title);
  scheduleBrowserBoundsSync();
});
browserClearBtn.addEventListener('click', async () => {
  const confirmed = await confirmDangerDialog(
    'Clear browser profile?',
    'This signs you out of sites and removes cookies, cache, browser storage, open tabs, and browsing history. Posse sessions and projects are not affected.',
    'Clear data',
  );
  if (!confirmed) return;
  browserCredentialsMenu.hidden = true;
  browserCredentialsList.replaceChildren();
  browserCredentialsSearch.value = '';
  browserCredentialsRemembered.hidden = true;
  browserCredentialsRemembered.replaceChildren();
  await resolveBrowserPermission(false);
  browserHasPage = false;
  browserState = { url: '', title: 'Browser', isLoading: false, canGoBack: false, canGoForward: false, security: 'neutral' };
  browserAddress.value = '';
  browserHistoryEntries = [];
  renderBrowserState();
  if (browserHistoryOpen) renderBrowserHistory();
  const result = await window.posse.browserClearProfile();
  showNavToast(result.ok ? 'Browser profile cleared' : (result.error || 'Could not clear browser profile'));
});
browserCloseBtn.addEventListener('click', () => setInspectorTab('files'));

// Multi-tab and history controls.
browserNewTabBtn.addEventListener('click', async () => {
  await window.posse.browserCreateTab('', browserProfileId);
  browserAddress.focus();
});
browserReopenTabBtn.addEventListener('click', () => { void window.posse.browserReopenTab(); });
browserProfileSelect.addEventListener('change', () => {
  browserProfileId = browserProfileSelect.value === 'private' ? 'private' : 'default';
  if (browserHistoryOpen) void loadBrowserHistory();
});
browserHistoryBtn.addEventListener('click', () => setBrowserHistoryOpen(!browserHistoryOpen));
browserHistoryClose.addEventListener('click', () => setBrowserHistoryOpen(false));
browserHistorySearch.addEventListener('input', () => {
  if (browserHistorySearchTimer !== null) clearTimeout(browserHistorySearchTimer);
  browserHistorySearchTimer = window.setTimeout(() => { void loadBrowserHistory(); }, 120);
});
browserHistoryClearRange.addEventListener('click', async () => {
  const range = historyClearRangeBounds();
  const label = browserHistoryRange.options[browserHistoryRange.selectedIndex]?.textContent || 'time range';
  const confirmed = await confirmDangerDialog(
    `Clear history for ${label}?`,
    `Removes ${browserProfileId === 'private' ? 'private (session-only)' : 'saved'} history entries in this time range. This cannot be undone.`,
    'Clear range',
  );
  if (!confirmed) return;
  await window.posse.browserHistoryClearRange(browserProfileId, range.from, range.to);
  await loadBrowserHistory();
});
browserHistoryClearAll.addEventListener('click', async () => {
  const confirmed = await confirmDangerDialog(
    'Clear all browser history?',
    `Removes every ${browserProfileId === 'private' ? 'private (session-only)' : 'saved'} history entry for the ${browserProfileId === 'private' ? 'Private' : 'Default'} profile. This cannot be undone.`,
    'Clear all',
  );
  if (!confirmed) return;
  await window.posse.browserHistoryClearAll(browserProfileId);
  await loadBrowserHistory();
});
browserRetryBtn.addEventListener('click', async () => {
  const input = browserAddress.value.trim();
  if (!input) {
    browserAddress.focus();
    return;
  }
  await navigateEmbeddedBrowser(input);
});
browserPermissionAllow.addEventListener('click', () => { void resolveBrowserPermission(true); });
browserPermissionDeny.addEventListener('click', () => { void resolveBrowserPermission(false); });

window.posse.onBrowserState((state) => {
  const tabChanged = state.tabId !== browserState.tabId;
  browserState = state;
  // Navigation changes origin → tokens clear in main; transient UI clears here too.
  browserCredentialsMenu.hidden = true;
  browserCredentialsList.replaceChildren();
  browserCredentialsSearch.value = '';
  browserCredentialsRemembered.hidden = true;
  browserCredentialsRemembered.replaceChildren();
  if (state.url) browserHasPage = true;
  else if (tabChanged) browserHasPage = false;
  renderBrowserState();
});
window.posse.onBrowserTabs((state) => {
  browserTabs = state;
  renderBrowserTabs();
});

// #109: show which agent session controls the browser. The badge only renders when
// an agent holds ownership; reads the agent display name from sessionDisplayNames.
window.posse.onBrowserAgentOwnership((ownerSessionId) => {
  // Browser toolbar badge.
  if (!ownerSessionId) {
    browserAgentOwner.classList.add('hidden');
    browserAgentOwner.textContent = '';
  } else {
    const label = sessionDisplayNames.get(ownerSessionId) || 'Agent';
    browserAgentOwner.textContent = `Controlled by ${label}`;
    browserAgentOwner.title = `Agent session "${label}" is driving this browser`;
    browserAgentOwner.classList.remove('hidden');
  }
  // Per-session statusbar badge: only the owning session shows it.
  for (const [id, view] of acpViews) {
    view.setBrowserOwner(id === ownerSessionId);
  }
});
window.posse.onBrowserPermission((request) => {
  if (browserPermissionRequest) void window.posse.browserResolvePermission(browserPermissionRequest.id, false);
  browserPermissionRequest = request;
  browserPermissionTitle.textContent = permissionLabel(request.permission);
  browserPermissionOrigin.textContent = request.origin;
  browserPermissionOrigin.title = request.origin;
  browserPermission.hidden = false;
  scheduleBrowserBoundsSync();
});

const browserResizeObserver = new ResizeObserver(scheduleBrowserBoundsSync);
browserResizeObserver.observe(browserViewport);
browserResizeObserver.observe(fileTreePanel);
window.addEventListener('resize', scheduleBrowserBoundsSync);
function updateBrowserOverlayState(): void {
  const overlayOpen = newSessionOverlay.classList.contains('active')
    || Boolean(document.querySelector('.confirm-overlay, .settings-dialog__overlay'));
  if (overlayOpen === browserOverlayOpen) return;
  browserOverlayOpen = overlayOpen;
  scheduleBrowserBoundsSync();
}
const browserOverlayObserver = new MutationObserver(updateBrowserOverlayState);
browserOverlayObserver.observe(document.body, { childList: true });
browserOverlayObserver.observe(newSessionOverlay, { attributes: true, attributeFilter: ['class'] });
void window.posse.browserGetState().then((state) => {
  if (!state) return;
  browserState = state;
  browserHasPage = Boolean(state.url);
  renderBrowserState();
});
void window.posse.browserGetTabs().then((state) => {
  if (!state) return;
  browserTabs = state;
  renderBrowserTabs();
});
// The Sessions tab now renders the Codex-style project navigator into this container.
const sessionList = document.getElementById('project-nav')!;
const chatContent = document.getElementById('chat-content')!;
const chatEmptyState = document.getElementById('chat-empty-state')!;
const sidebar = document.getElementById('sidebar')!;;
const sidebarToggle = document.getElementById('sidebar-toggle')!;
const sidebarResizer = document.getElementById('sidebar-resizer')!;

// ========== Projects panel toolbar: search + sort ==========
(function initProjectToolbar() {
  const searchInput = document.getElementById('project-search') as HTMLInputElement | null;
  const searchClear = document.getElementById('project-search-clear');
  const sortBtn = document.getElementById('project-sort') as HTMLButtonElement | null;

  const toggleSearchClear = (): void => {
    if (!searchClear || !searchInput) return;
    if (searchInput.value.length > 0) searchClear.removeAttribute('hidden');
    else searchClear.setAttribute('hidden', '');
  };
  toggleSearchClear();

  const updateSortLabel = (): void => {
    if (!sortBtn) return;
    const mode = projectSortMode === 'name' ? 'Name' : 'Recent';
    sortBtn.innerHTML =
      `<span class="project-sort-glyph">${ICON.sort}</span>` +
      `<span class="project-sort-label">Sort: <b>${mode}</b></span>` +
      `<span class="project-sort-caret">${ICON.chevron}</span>`;
    sortBtn.title = `Sort projects (current: ${mode}) — click to switch`;
    sortBtn.dataset.mode = projectSortMode;
  };
  updateSortLabel();

  if (searchInput) {
    let debounce: ReturnType<typeof setTimeout> | undefined;
    searchInput.addEventListener('input', () => {
      toggleSearchClear();
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        const prev = projectSearchQuery;
        projectSearchQuery = searchInput.value.trim().toLowerCase();
        // Transitioning to an empty query ends the search: drop the temporary collapse records
        // so the user's persisted expand/collapse state is restored exactly.
        if (prev && !projectSearchQuery) searchCollapsedProjects.clear();
        renderSessionList();
      }, 120);
    });
  }

  searchClear?.addEventListener('click', () => {
    if (!searchInput) return;
    searchInput.value = '';
    projectSearchQuery = '';
    searchCollapsedProjects.clear();
    searchClear.setAttribute('hidden', '');
    renderSessionList();
    searchInput.focus();
  });

  if (sortBtn) {
    sortBtn.addEventListener('click', () => {
      projectSortMode = projectSortMode === 'recent' ? 'name' : 'recent';
      try { localStorage.setItem(PROJECT_SORT_STORAGE_KEY, projectSortMode); } catch { /* ignore */ }
      invalidateProjectOrder();
      updateSortLabel();
      renderSessionList();
    });
  }

  // #115: batch selection entry point. Escape leaves the mode so the user is never trapped
  // in a state where row clicks no longer open sessions. It deliberately ignores Escape that
  // belongs to someone else — a terminal (vim!), a text field, or an open modal — so enabling
  // select mode never steals a keystroke from the pane the user is actually typing in.
  const selectToggle = document.getElementById('session-select-toggle') as HTMLButtonElement | null;
  selectToggle?.addEventListener('click', () => setSessionSelectionMode(!sessionSelectionMode));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !sessionSelectionMode) return;
    if (document.querySelector('.confirm-overlay, .new-session-overlay.active')) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.('.xterm, input, textarea, select, .cm-editor, [contenteditable="true"]')) return;
    e.stopPropagation();
    setSessionSelectionMode(false);
  }, true);
})();

// File statusbar DOM
const fileStatusbar = document.getElementById('file-statusbar')!;
const fileStatusbarFiles = document.getElementById('file-statusbar-files')!;
const appVersionEl = document.getElementById('app-version')!;

// File watcher state (global)
let globalRecentFiles: string[] = [];
const MAX_RECENT_FILES = 5;
let currentEditorName: string | null = null;
let fileTreeRootCwd: string | null = null;
const fileTreeExpandedDirs: Set<string> = new Set();
const fileTreeChildrenCache: Map<string, FileTreeItem[]> = new Map();

// Unread state (green dot: AI finished, waiting for input)
const sessionUnread: Set<string> = new Set();
// Busy state (yellow dot: AI is producing output)
const sessionBusy: Set<string> = new Set();
// Waiting state (red warning triangle: AI paused, waiting for the user's decision)
const sessionWaiting: Set<string> = new Set();

// ========== Status-dot debug logger (permanent, default-OFF, zero-cost when off) ==========
// STATUS_DBG is fetched ONCE at startup (see bottom of file). When false, statusDbg() returns
// immediately — no IPC, no string building — so the hot onPtyData path pays nothing.
// Enable WITHOUT a rebuild: `touch ~/.posse-debug/ON` then REOPEN Posse (the renderer re-fetches
// the flag on load). Logs append to ~/.posse-debug/status.log.
let STATUS_DBG = false;
function statusDbg(event: string, id: string, detail?: string): void {
  if (!STATUS_DBG) return;
  const active = termManager.getActiveId();
  const line = `${new Date().toISOString()} ${event} ${String(id).slice(0, 6)} active=${active?.slice(0, 6) || '-'} busy=${sessionBusy.has(id)} unread=${sessionUnread.has(id)} t=${sessionUpdateTimes.get(id) || 0} ${detail || ''}`;
  window.posse.debugStatusLog(line);
}
// Unread delay timer (idle-timeout detection)
const unreadTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
// Recently received data buffer (used for prompt detection)
const recentDataBuffer: Map<string, string> = new Map();
// Context-usage % per live session, surfaced as a small chip on the session row. Shows "used"
// (higher = closer to the limit), normalized from whichever phrasing the agent emits. Only agents
// that print a context line get a value; agents with no parseable signal simply show no chip.
const sessionContextPct: Map<string, number> = new Map();
// Context-usage patterns. Ordered most-specific-first; first match wins. Each entry extracts a
// percentage and a flag for whether it's "remaining"/"left" semantics (inverted to "used" on store).
// To add a new agent: append one {re, invert} object derived from its emitted status line.
const CONTEXT_PATTERNS: ReadonlyArray<{ re: RegExp; invert: boolean }> = [
  // Devin structured: "Context: 157k / 200k tokens (78%)" — (78%) is used.
  { re: /Context:\s*\d+(?:\.\d+)?[km]?\s*\/\s*\d+(?:\.\d+)?[km]?\s*tokens?\s*\((\d+)%\)/i, invert: false },
  // Devin legacy: "72% remaining" → invert.
  { re: /(\d+)%\s*remaining\b/i, invert: true },
  // Claude: "87% context used (167k tokens)" / "100% context used".
  { re: /(\d+)%\s*context\s*used\b/i, invert: false },
  // Claude: "Context left until auto-compact: 87%" → invert.
  { re: /context\s*(?:left|until)[^:\n]*:\s*(\d+)%/i, invert: true },
];
// Tiny rolling carry used ONLY for the WORKING test. Holds the last ~64 chars of raw output so a
// spinner split across two pty chunks still matches — but small enough that a finished agent's
// result/prompt text pushes any old spinner word OUT of the window within one or two chunks. This
// is deliberately NOT recentDataBuffer (500 chars), whose long tail kept re-matching a stale
// spinner on later idle repaints and pinned the dot orange after a task finished (#34 follow-up).
const workCheckCarry: Map<string, string> = new Map();
// Timestamp of the last REAL working signal (last chunk that matched WORKING_RE). The busy idle-
// timeout decays off this instead of re-testing a stale buffer: if no working chunk has arrived
// for ~3.5s the spinner has stopped being repainted → resolve the dot (grey/green).
const sessionLastWorkingAt: Map<string, number> = new Map();
// Real "agent is WORKING" indicator. Drives the orange/busy dot from a genuine working signal
// instead of "any visible byte = busy" — idle agent TUIs continuously repaint a status line/
// spinner, so raw-byte busy pulsed orange on idle sessions. These strings are the ground-truth
// working indicators captured across the 4 supported agent CLIs (Claude Code, OpenAI Codex,
// Kiro, GitHub Copilot CLI): `thinking`, `Running …`, `<word>… (`, `… 89.5k tokens · 5m 32s)`,
// `press esc to interrupt`, `ctrl+c to cancel`. Idle prompts (`│ > │  ? for shortcuts`,
// `(! to manage · ctrl+o to expand)`, shell prompts) deliberately do NOT match.
// A session is "working" when its recent output shows an agent CLI's progress indicator.
// MUST match the SPINNER/FOOTER format, not bare words — the buffer also contains the agent's
// conversation text, and bare \bthinking\b/\brunning\b/\btokens\b matched ordinary prose
// ("I'm thinking about…", "running the tests", "used 5000 tokens") → false busy → false green
// on idle sessions. So every alternative is anchored to an animated/footer shape:
//  - gerund + ellipsis: Claude's "Capitulating…/Recombobulating…/Thinking…", "Generating…/Running…"
//  - token counter WITH the k suffix: "1.2k tokens" (prose "5000 tokens" has no k → ignored)
//  - the full interrupt phrase "esc to interrupt" / "ctrl+c to cancel"
//  - elapsed-time counter "· 5m 32s"
//  - "… (esc" / "… (12s" footer (ellipsis then paren then esc/digit), not an arbitrary "… ("
const WORKING_RE = /\b\w{3,}ing(?:…|\.\.\.)|(?:[↑·]\s*)?\d+(?:\.\d+)?k\s*tokens\b|esc(?:ape)?\s*to\s*(?:interrupt|cancel|stop)|ctrl\+c\s*to\s*(?:stop|cancel|interrupt)|[·•]\s*\d+m\s*\d+s|…\s*\(\s*(?:esc|\d)|waiting for \d+\b[^\n]{0,30}\b(?:agent|task|process|tool|job)s?\b/i;
// Recently SENT input per session (keystrokes / mouse reports / pastes). Used to suppress
// PTY-echoed keystrokes so that user typing/interaction does NOT flip the status dot to
// busy or re-rank the session. Keeps the last ~256 chars with a send timestamp.
const sessionRecentInput: Map<string, { data: string; at: number }> = new Map();
// When the user moves the mouse over a terminal whose agent enabled mouse-motion tracking
// (DECSET 1002/1003), xterm sends a mouse report up the PTY and the agent TUI redraws in
// response — emitting REAL visible bytes that aren't agent work. Record when we last sent a
// mouse report so onPtyData can treat the redraw that immediately follows as cosmetic.
const sessionLastMouseInputAt: Map<string, number> = new Map();
// When a session's terminal is resized/refit (ResizeObserver, window focus, periodic fit
// check, or switching TO the session), the agent receives SIGWINCH and emits a FULL-SCREEN
// repaint (clear + redraw). That repaint is real visible bytes but NOT agent work. Record
// when we last resized a session so onPtyData can treat the repaint that follows as cosmetic.
const sessionLastResizeAt: Map<string, number> = new Map();
// When a session is (re)attached after an app restart, the backend replays its full rawBuffer
// scrollback back through onPtyData. That historical scrollback contains the agent's PAST spinner
// text ("Embellishing…", "Waiting for N background agent…") so WORKING_RE matches the replay and an
// idle restored session pulses orange. Record the attach time so onPtyData can treat the replay burst
// as cosmetic for a short window (genuine LIVE output after the window still flips busy normally).
const sessionLastAttachAt: Map<string, number> = new Map();
// Sessions with a manually edited title (no longer auto-updated)
const sessionTitleLocked: Set<string> = new Set();
// Pinned sessions — stored as canonical conversationKey()s (NOT ephemeral live PTY
// ids) so a pin survives restart/resume, and persisted to localStorage. A pinned
// session is extracted from its folder and floated into the top "Pinned" section.
const PINNED_SESSIONS_KEY = 'posse_pinned_sessions';
const pinnedSessions: Set<string> = (() => {
  try {
    const raw = localStorage.getItem(PINNED_SESSIONS_KEY);
    return new Set<string>(raw ? JSON.parse(raw) : []);
  } catch { return new Set<string>(); }
})();
function savePinnedSessions(): void {
  try { localStorage.setItem(PINNED_SESSIONS_KEY, JSON.stringify([...pinnedSessions])); } catch { /* ignore */ }
}
function isSessionPinned(convKey: string): boolean {
  return pinnedSessions.has(convKey);
}
function toggleSessionPin(convKey: string): void {
  if (!convKey) return;
  if (pinnedSessions.has(convKey)) pinnedSessions.delete(convKey);
  else pinnedSessions.add(convKey);
  savePinnedSessions();
  renderSessionList();
}
// Canonical pin key per session source (live PTY ids are ephemeral → key by uuid).
function liveSessionPinKey(id: string): string {
  return conversationKey(sessionResumeId.get(id) || sessionAgentId.get(id) || id);
}
function closedSessionPinKey(cs: ClosedSessionInfo): string {
  return conversationKey(cs.resumeId || cs.id);
}
function historySessionPinKey(s: ClaudeHistorySession): string {
  return conversationKey(s.id);
}

// ========== Sidebar batch selection (#115) ==========
// A sidebar-wide "select mode": every session row grows a checkbox, row clicks toggle
// selection instead of opening the session, and a bar offers select-all / clear / delete.
//
// Scope rule (safety): selectableTargets is rebuilt from the rows actually rendered in the
// current pass, so it already reflects the live agent tab, the search query, collapsed
// sections and archive filtering. Selection is pruned to that set on every render, which
// makes "delete selected" structurally incapable of touching a session the user cannot see.
type SessionSelectionTarget =
  | { kind: 'live'; id: string; title: string }
  | { kind: 'closed'; cs: ClosedSessionInfo; title: string }
  | { kind: 'history'; s: ClaudeHistorySession; title: string };

let sessionSelectionMode = false;
const selectedSessionKeys = new Set<string>();
let selectableTargets = new Map<string, SessionSelectionTarget>();

function setSessionSelectionMode(on: boolean): void {
  if (sessionSelectionMode === on) return;
  sessionSelectionMode = on;
  if (!on) selectedSessionKeys.clear();
  renderSessionList();
}

// Register a rendered row as selectable. The same conversation can legitimately render in
// several sections (Active + Pinned + its project), so keep the strongest target for a key:
// a live session outranks its closed/history mirrors because terminating it also clears the
// stored conversation, which the weaker targets cannot do.
function registerSelectableRow(key: string, target: SessionSelectionTarget): void {
  if (!key) return;
  const existing = selectableTargets.get(key);
  if (existing && existing.kind === 'live' && target.kind !== 'live') return;
  selectableTargets.set(key, target);
}

function toggleSessionSelected(key: string): void {
  if (selectedSessionKeys.has(key)) selectedSessionKeys.delete(key);
  else selectedSessionKeys.add(key);
  renderSessionList();
}

// Turn a freshly built row into a selectable one. Must be called AFTER the builder attached
// its own click/contextmenu handlers: the capture-phase listener + stopImmediatePropagation
// is what suppresses "open/resume this session" while select mode is on.
function decorateSelectableRow(item: HTMLElement, key: string, target: SessionSelectionTarget): void {
  if (!key) return;
  registerSelectableRow(key, target);
  // Recorded even outside select mode so the project header can gather its own rows' keys.
  item.dataset.selectKey = key;
  if (!sessionSelectionMode) return;
  const selected = selectedSessionKeys.has(key);
  item.classList.add('nav-session-selectable');
  if (selected) item.classList.add('nav-session-selected');

  const box = document.createElement('span');
  box.className = 'nav-session-checkbox' + (selected ? ' checked' : '');
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', selected ? 'true' : 'false');
  box.setAttribute('aria-label', `Select ${target.title || 'session'}`);
  if (selected) box.innerHTML = ICON.check;
  item.insertBefore(box, item.firstChild);

  const intercept = (e: Event): void => {
    e.preventDefault();
    e.stopImmediatePropagation();
    toggleSessionSelected(key);
  };
  item.addEventListener('click', intercept, true);
  item.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
}

// Project-header select-all (#115). The primary workflow is cleaning out ONE project, so the
// project row gets its own tri-state box that selects exactly that project's visible rows.
// Keys are read off the rows the project just rendered, so it inherits the same scope rules.
function decorateProjectSelectAll(box: HTMLElement, keys: string[]): void {
  const total = keys.length;
  const chosen = keys.filter(k => selectedSessionKeys.has(k)).length;
  const all = total > 0 && chosen === total;
  const partial = chosen > 0 && !all;
  box.className = 'nav-session-checkbox nav-project-checkbox'
    + (all ? ' checked' : '') + (partial ? ' partial' : '');
  box.innerHTML = all ? ICON.check : '';
  box.setAttribute('role', 'checkbox');
  box.setAttribute('aria-checked', all ? 'true' : partial ? 'mixed' : 'false');
  box.title = all ? 'Deselect this project' : `Select all ${total} session${total === 1 ? '' : 's'} in this project`;
  box.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (all) for (const k of keys) selectedSessionKeys.delete(k);
    else for (const k of keys) selectedSessionKeys.add(k);
    renderSessionList();
  }, true);
}

function selectedSessionTargets(): SessionSelectionTarget[] {
  const out: SessionSelectionTarget[] = [];
  for (const key of selectedSessionKeys) {
    const target = selectableTargets.get(key);
    if (target) out.push(target);
  }
  return out;
}

// Rebuild the toolbar toggle + selection bar from the registry produced by the render pass
// that just finished. Called at the end of renderSessionList, never on its own.
function renderSessionSelectionUI(): void {
  const toggle = document.getElementById('session-select-toggle') as HTMLButtonElement | null;
  const bar = document.getElementById('session-select-bar');
  if (toggle) {
    // Icon-only when idle so the toolbar stays roomy for search; the "Done" label only
    // appears while select mode is on, where the exit affordance has to be obvious.
    toggle.innerHTML = `<span class="session-select-glyph">${ICON.checkSquare}</span>`
      + (sessionSelectionMode ? '<span class="session-select-label">Done</span>' : '');
    toggle.classList.toggle('active', sessionSelectionMode);
    toggle.setAttribute('aria-pressed', sessionSelectionMode ? 'true' : 'false');
    toggle.title = sessionSelectionMode
      ? 'Leave selection mode'
      : 'Select multiple sessions to delete them in one go';
  }
  if (!bar) return;
  if (!sessionSelectionMode) {
    bar.setAttribute('hidden', '');
    bar.innerHTML = '';
    return;
  }
  bar.removeAttribute('hidden');
  bar.innerHTML = '';

  const visibleCount = selectableTargets.size;
  const count = selectedSessionKeys.size;

  const info = document.createElement('span');
  info.className = 'session-select-count';
  info.textContent = count > 0 ? `${count} selected` : `Select sessions (${visibleCount} shown)`;
  bar.appendChild(info);

  const allSelected = visibleCount > 0 && count === visibleCount;
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = 'session-select-action';
  allBtn.textContent = allSelected ? 'Clear' : 'Select all';
  allBtn.title = allSelected
    ? 'Deselect everything'
    : 'Select every session currently visible under the active filters';
  allBtn.disabled = visibleCount === 0;
  allBtn.addEventListener('click', () => {
    if (allSelected) selectedSessionKeys.clear();
    else for (const key of selectableTargets.keys()) selectedSessionKeys.add(key);
    renderSessionList();
  });
  bar.appendChild(allBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'session-select-action session-select-delete';
  delBtn.innerHTML = `<span class="session-select-glyph">${ICON.trash}</span><span>Delete${count > 0 ? ` (${count})` : ''}</span>`;
  delBtn.disabled = count === 0;
  delBtn.title = count === 0 ? 'Select sessions first' : `Permanently delete ${count} selected session(s)`;
  delBtn.addEventListener('click', () => { void deleteSelectedSessions(); });
  bar.appendChild(delBtn);
}

// Permanently delete every selected session, after a summary confirmation that spells out
// exactly what goes and that nothing is recoverable. Live sessions are terminated through
// the normal backend delete path (safe stop first), so they never need a separate step.
async function deleteSelectedSessions(): Promise<void> {
  const targets = selectedSessionTargets();
  if (targets.length === 0) return;

  const live = targets.filter(t => t.kind === 'live').length;
  const stored = targets.length - live;
  const parts: string[] = [];
  if (live > 0) parts.push(`${live} running session${live === 1 ? '' : 's'} (stopped first, then deleted)`);
  if (stored > 0) parts.push(`${stored} saved session${stored === 1 ? '' : 's'}`);
  const preview = targets.slice(0, 5).map(t => `• ${t.title || 'Session'}`).join('\n');
  const more = targets.length > 5 ? `\n• …and ${targets.length - 5} more` : '';

  const confirmed = await confirmDangerDialog(
    `Delete ${targets.length} session${targets.length === 1 ? '' : 's'} permanently?`,
    `This deletes ${parts.join(' and ')} from the agents' own session stores. This cannot be undone.\n\n${preview}${more}`,
    `Delete ${targets.length}`,
  );
  if (!confirmed) return;

  let okCount = 0;
  const failures: string[] = [];
  for (const target of targets) {
    const result = target.kind === 'live' ? await deleteLiveSessionNow(target.id)
      : target.kind === 'closed' ? await deleteClosedSessionNow(target.cs)
        : await deleteHistorySessionNow(target.s);
    if (result.ok) okCount += 1;
    else failures.push(`${target.title || 'Session'}: ${result.error || 'unknown error'}`);
  }

  selectedSessionKeys.clear();
  if (failures.length === 0) {
    showToast(`Deleted ${okCount} session${okCount === 1 ? '' : 's'}.`, 2500);
    setSessionSelectionMode(false);
  } else {
    console.error('[batch delete] failures', failures);
    showToast(`Deleted ${okCount}, ${failures.length} failed — ${failures[0]}`, 5000);
    renderSessionList();
  }
  await refreshProjectsData();
}

// Sync session status to the main process (read by the mobile remote-server)
function syncSessionStatusToMain(): void {
  const statuses: Record<string, string> = {};
  for (const id of sessionTitles.keys()) {
    if (sessionBusy.has(id)) {
      statuses[id] = 'running';   // Yellow: AI is working
    } else if (sessionUnread.has(id)) {
      statuses[id] = 'idle';      // Green: waiting for input
    } else {
      statuses[id] = 'inactive';  // Gray: already viewed
    }
  }
  window.posse.syncSessionStatus(statuses);
}

// Terminal manager
const termManager = new TerminalManager(terminalContent, (id, cols, rows) => {
  // Central resize choke: every refit (ResizeObserver / focus / periodic / create) flows
  // here. Mark the resize so the SIGWINCH full-screen repaint that follows is suppressed in
  // onPtyData (see sessionLastResizeAt).
  sessionLastResizeAt.set(id, Date.now());
  statusDbg('resize', id, `cols=${cols} rows=${rows}`);
  window.posse.resizePty(id, cols, rows);
});

function writeTerminalOutput(id: string, data: string): void {
  const isDevinSession = sessionProviders.get(id) === 'Devin'
    || agentFamilyFromDisplayName(sessionDisplayNames.get(id) || '') === 'Devin';
  if (!isDevinSession) {
    termManager.write(id, data);
    return;
  }

  const existingTimer = terminalOutputFlushTimers.get(id);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    terminalOutputFlushTimers.delete(id);
  }

  let filter = terminalOutputFilters.get(id);
  if (!filter) {
    filter = new BareOscColorResponseFilter();
    terminalOutputFilters.set(id, filter);
  }
  const output = filter.write(data);
  if (output) termManager.write(id, output);

  if (filter.hasPending()) {
    terminalOutputFlushTimers.set(id, setTimeout(() => {
      terminalOutputFlushTimers.delete(id);
      const currentFilter = terminalOutputFilters.get(id);
      const pending = currentFilter?.drain() || '';
      if (pending) termManager.write(id, pending);
    }, TERMINAL_OUTPUT_FILTER_FLUSH_DELAY_MS));
  }
}

// Terminal clicks on previewable paths (.md/.html/images) open the preview pane.
termManager.setPreviewHandler((filePath) => {
  const name = filePath.split('/').pop() || filePath;
  void openFilePreview(filePath, name);
});

// Restore the last working directory and preset command
if (savedCwd) {
  cwdInput.value = savedCwd;
}
syncRecentCwdsToRemote();
// Initialize the preset select (including custom presets), then restore the last selection
renderPresetSelect();
if (lastPreset) {
  presetSelect.value = lastPreset;
}

// Custom color-scheme dropdown component
const themeColorMap: Record<string, string> = {
  'auto': '',
  'vscode-dark': '#0078d4',
  'monokai': '#a6e22e',
  'dracula': '#bd93f9',
  'solarized-dark': '#268bd2',
  'one-dark': '#61afef',
  'nord': '#88c0d0',
};
let currentThemeId = 'auto';

function setThemeValue(value: string): void {
  currentThemeId = value;
  const opt = themeDropdown.querySelector(`[data-value="${value}"]`);
  if (opt) {
    themeDisplay.innerHTML = opt.innerHTML;
  }
  themeDropdown.querySelectorAll('.custom-select-option').forEach((el) => {
    el.classList.toggle('selected', el.getAttribute('data-value') === value);
  });
}

themeDisplay.addEventListener('click', (e) => {
  e.stopPropagation();
  themeSelect.classList.toggle('open');
});

themeDropdown.addEventListener('click', (e) => {
  const target = (e.target as HTMLElement).closest('.custom-select-option') as HTMLElement | null;
  if (!target) return;
  const value = target.getAttribute('data-value');
  if (value) setThemeValue(value);
  themeSelect.classList.remove('open');
});

document.addEventListener('click', () => {
  themeSelect.classList.remove('open');
});

// Restore the saved color scheme on launch
setThemeValue(currentThemeId);

// ========== CLI tag colors ==========

// Known CLI → fixed colors (text color, background color)
// NOTE: keys ending with " (auto)" are the displayName values produced by the backend (pty-manager). Keep them in sync.
const CLI_TAG_COLORS: Record<string, [string, string]> = {
  'Claude':        ['#d4a574', '#3d2e1e'],
  'Claude (auto)':  ['#e5a100', '#3d3010'],
  'Codex':         ['#73c991', '#1e3328'],
  'Codex (auto)':   ['#56d4a0', '#1a3d2e'],
  'Copilot':       ['#7ee787', '#17361f'],
  'Copilot (auto)': ['#3fb950', '#12351f'],
  'Devin':         ['#82aaff', '#1e2d4d'],
  'Devin (auto)':   ['#5c7cfa', '#1a2350'],
};

function getCliTagColors(displayName: string): [string, string] {
  // Exact match
  if (CLI_TAG_COLORS[displayName]) return CLI_TAG_COLORS[displayName];
  // Prefix match (custom-preset "auto" variants)
  for (const key of Object.keys(CLI_TAG_COLORS)) {
    if (displayName.startsWith(key)) return CLI_TAG_COLORS[key];
  }
  // Unknown CLI: pick one from the palette via hash
  let h = 0;
  for (let i = 0; i < displayName.length; i++) {
    h = ((h << 5) - h + displayName.charCodeAt(i)) | 0;
  }
  const palette: Array<[string, string]> = [
    ['#e06c75', '#3d1e22'], ['#e5c07b', '#3d3520'], ['#98c379', '#253320'],
    ['#f78c6c', '#3d2518'], ['#c792ea', '#2e1e3d'], ['#ff5370', '#3d1825'],
  ];
  return palette[Math.abs(h) % palette.length];
}

// ========== Automatic path colors ==========

// High-contrast palette (12 colors, evenly distributed in HSL, high saturation)
const PATH_COLORS = [
  '#e06c75', '#e5c07b', '#98c379', '#56b6c2',
  '#61afef', '#c678dd', '#f78c6c', '#d19a66',
  '#7ec699', '#82aaff', '#c792ea', '#ff5370',
];

function cwdToColor(cwd: string): string {
  const key = normalizeCwd(cwd);
  if (!key) return PATH_COLORS[0];
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return PATH_COLORS[Math.abs(hash) % PATH_COLORS.length];
}

// Normalize a directory path so the same directory isn't split into multiple groups due to a trailing slash or the macOS /private prefix
function normalizeCwd(cwd: string): string {
  if (!cwd) return '';
  let p = cwd.trim();
  if (p.startsWith('/private/')) p = p.slice('/private'.length);
  // Windows: normalize backslashes and lowercase drive letter for consistent comparison
  p = p.replace(/\\/g, '/');
  if (/^[A-Z]:/.test(p)) p = p[0].toLowerCase() + p.slice(1);
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p;
}

// The host THIS window is bound to. '' for the local connection (no prefix in the title);
// a remote label otherwise so each window's title shows its host. Set by refreshHostSwitcherLabel().
let currentRemoteHostLabel = '';

// ===== Git branch cache (for the macOS window title) =====
// updateSessionTitleBar is synchronous + called often, but gitBranch is async.
// Read the cached branch synchronously; if a cwd isn't cached yet, kick off one
// async fetch, store it, then repaint. Avoid refetch loops by tracking in-flight keys.
const branchCache: Map<string, string> = new Map(); // normalizeCwd(cwd) -> branch ('' = none)
const branchFetching: Set<string> = new Set();       // keys with an in-flight fetch

// Synchronously return the cached branch and lazily fetch when missing.
// On first fetch completion (or when the value changed) it repaints the title bar.
function getCachedBranch(cwd: string): string {
  const key = normalizeCwd(cwd);
  if (!key) return '';
  const cached = branchCache.get(key);
  if (cached !== undefined) return cached;
  void fetchBranch(cwd, /*repaint*/ true);
  return '';
}

// Fetch a cwd's branch and store it. Repaints the title bar when the value changed
// (so the freshly-resolved branch shows up). Guards against concurrent duplicate fetches.
async function fetchBranch(cwd: string, repaint: boolean): Promise<void> {
  const key = normalizeCwd(cwd);
  if (!key || branchFetching.has(key)) return;
  branchFetching.add(key);
  try {
    const branch = (await window.posse.gitBranch(cwd)) || '';
    const prev = branchCache.get(key);
    branchCache.set(key, branch);
    if (repaint && prev !== branch) updateSessionTitleBar();
  } catch {
    if (!branchCache.has(key)) branchCache.set(key, '');
  } finally {
    branchFetching.delete(key);
  }
}

// ===== Git dirty-working-tree cache (#31) =====
// Mirrors branchCache but is NEVER lazily fetched from the render loop: renderSessionList
// runs on every live heartbeat, so per-project dirty fetches there would spawn a git
// subprocess per project per heartbeat. Instead getCachedDirty() is a pure sync cache read
// (safe to call in render) and fetches are driven by explicit triggers (window focus,
// switchSession/selectProject, and a coarse interval) via refreshDirtyForVisibleProjects().
// LOCAL connections only: git:dirty runs on the desktop, so a remote cwd won't exist there;
// skip fetching on remote so we don't paint a misleading "clean" badge.
const dirtyCache: Map<string, boolean> = new Map();   // normalizeCwd(cwd) -> dirty
const dirtyFetching: Set<string> = new Set();         // keys with an in-flight fetch

// Sync read of the cached dirty flag. Returns false when unknown (not yet fetched) or remote.
function getCachedDirty(cwd: string): boolean {
  if (currentRemoteHostLabel) return false; // remote backend has no local git
  const key = normalizeCwd(cwd);
  if (!key) return false;
  return dirtyCache.get(key) === true;
}

// Fetch a cwd's dirty state and store it. Repaints (nav + title) when the value changed.
// Guards against concurrent duplicate fetches and skips entirely on remote connections.
async function fetchDirty(cwd: string): Promise<void> {
  if (currentRemoteHostLabel) return;
  const key = normalizeCwd(cwd);
  if (!key || dirtyFetching.has(key)) return;
  dirtyFetching.add(key);
  try {
    const dirty = await window.posse.gitDirty(cwd);
    const prev = dirtyCache.get(key);
    dirtyCache.set(key, dirty);
    if (prev !== dirty) { renderSessionList(); updateSessionTitleBar(); }
  } catch {
    if (!dirtyCache.has(key)) dirtyCache.set(key, false);
  } finally {
    dirtyFetching.delete(key);
  }
}

// Refresh dirty state for all known projects + the active session's cwd. Called from explicit
// triggers only (focus, selection change, coarse interval) — never from the render loop.
function refreshDirtyForVisibleProjects(): void {
  if (currentRemoteHostLabel) return;
  for (const p of projects) void fetchDirty(p.path);
  const activeId = termManager.getActiveId();
  const activeCwd = activeId ? sessionCwds.get(activeId) : selectedProjectPath || '';
  if (activeCwd) void fetchDirty(activeCwd);
}

// Use the last path segment as the project name
function cwdShortName(cwd: string): string {
  if (!cwd) return 'Unknown Project';
  const parts = cwd.replace(/\/+$/, '').split('/');
  return parts[parts.length - 1] || cwd;
}

// Auto color scheme: map a cwd to an actual theme, trying to give different projects different themes
const AUTO_THEME_LIST = ['vscode-dark', 'monokai', 'dracula', 'solarized-dark', 'one-dark', 'nord'];
const autoThemeCache: Map<string, string> = new Map(); // cwd → themeId

function cwdHash(cwd: string): number {
  let h = 0;
  for (let i = 0; i < cwd.length; i++) {
    h = ((h << 5) - h + cwd.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

function cwdToThemeId(cwd: string): string {
  if (!cwd) return AUTO_THEME_LIST[0];
  const cached = autoThemeCache.get(cwd);
  if (cached) return cached;

  // Themes already taken
  const usedThemes = new Set(autoThemeCache.values());
  // Prefer an unused theme
  const available = AUTO_THEME_LIST.filter(t => !usedThemes.has(t));
  const hash = cwdHash(cwd);
  let theme: string;
  if (available.length > 0) {
    theme = available[hash % available.length];
  } else {
    theme = AUTO_THEME_LIST[hash % AUTO_THEME_LIST.length];
  }
  autoThemeCache.set(cwd, theme);
  return theme;
}

// Resolve the actual themeId: when auto, decide based on cwd
function resolveThemeId(themeId: string, cwd: string): string {
  return themeId === 'auto' ? cwdToThemeId(cwd) : themeId;
}

// ========== Utility functions ==========

function friendlyTime(ts: number): string {
  const now = Date.now();
  const diff = Math.floor((now - ts) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function updateEmptyState(): void {
  const hasContent = termManager.hasInstances() || acpViews.size > 0;
  emptyState.style.display = hasContent ? 'none' : 'flex';
}

function updateSessionTitleBar(): void {
  const activeId = activeAcpId || termManager.getActiveId();
  if (activeId) {
    const cwd = sessionCwds.get(activeId) || '';
    // Top of the left file tree: show the last directory name
    const cwdDisplay = cwd ? cwd.split('/').filter(Boolean).pop() : '';
    fileTreePath.textContent = cwdDisplay || 'Directory';
    fileTreePath.title = cwd || '';
    // macOS window title: keep full information
    const title = sessionTitles.get(activeId) || '';
    const displayName = sessionDisplayNames.get(activeId) || '';
    const parts = [currentRemoteHostLabel ? `Posse @ ${currentRemoteHostLabel}` : 'Posse'];
    if (displayName) parts.push(displayName);
    // 'New session' / 'New conversation' are default titles produced by the backend (kept for the comparison to work)
    if (title && title !== 'New session' && title !== 'New conversation') {
      parts.push(cwdDisplay ? `${cwdDisplay}/${title}` : title);
    }
    // Append the active session's git branch so parallel sessions on different branches are distinguishable.
    // A trailing '*' marks an uncommitted (dirty) working tree → e.g. "(main*)".
    const branch = getCachedBranch(cwd);
    const dirtyMark = getCachedDirty(cwd) ? '*' : '';
    window.posse.setWindowTitle(branch ? `${parts.join('-')} (${branch}${dirtyMark})` : parts.join('-'));
  } else if (selectedProjectPath) {
    // No active session but a project is selected: label the file panel with the project folder.
    const cwdDisplay = selectedProjectPath.split('/').filter(Boolean).pop() || '';
    fileTreePath.textContent = cwdDisplay || 'Directory';
    fileTreePath.title = selectedProjectPath;
    const base = cwdDisplay ? `Posse-${cwdDisplay}` : 'Posse';
    const branch = getCachedBranch(selectedProjectPath);
    const dirtyMark = getCachedDirty(selectedProjectPath) ? '*' : '';
    window.posse.setWindowTitle(branch ? `${base} (${branch}${dirtyMark})` : base);
  } else {
    fileTreePath.textContent = 'Directory';
    fileTreePath.title = '';
    window.posse.setWindowTitle('Posse');
  }
}

function getActiveSessionId(): string | null {
  return resolveActiveLiveSessionId(activeChatId, activeAcpId, termManager.getActiveId());
}

// #124: build the session identity main uses for desktop-alert suppression. ACP ids
// are globally unique → passed through. PTY ids are connection-scoped →
// `<connectionId>\0<sessionId>` (matches main's connectionSessionKey). Chat / no
// session → null (no suppression).
function buildSelectedSessionIdentity(): string | null {
  if (activeChatId) return null;
  if (activeAcpId) return activeAcpId;
  const ptyId = termManager.getActiveId();
  if (!ptyId) return null;
  if (!currentWindowConnectionId) return null;
  return `${currentWindowConnectionId}\0${ptyId}`;
}

// #124: report the currently-displayed live session to main so a focused Posse
// window showing the affected session suppresses its local desktop alert.
function notifySelectedSessionToMain(): void {
  window.posse.notifySelectedSession(buildSelectedSessionIdentity());
}

function getActiveSessionCwd(): string {
  // An explicitly selected project takes precedence so the RIGHT file panel follows the project
  // the user clicked, even when no terminal session is open in it yet.
  if (selectedProjectPath) return selectedProjectPath;
  const activeId = getActiveSessionId();
  if (activeId) return sessionCwds.get(activeId) || currentCwd;
  return currentCwd;
}

// Select a project: drives the RIGHT file panel root + highlight, and expands it in the navigator.
function selectProject(projPath: string): void {
  if (!projPath) return;
  selectedProjectPath = projPath;
  const key = normalizeCwd(projPath);
  void fetchDirty(projPath); // refresh this project's dirty badge on selection (#31)
  // Note: selecting a project drives the RIGHT file panel only; it must NOT force-expand the
  // project's session list (default-collapsed per project). Lazily load its multi-agent history
  // so the data is ready when the user does expand it.
  if (!backendProjects.has(key) && !projectsDataLoading) void refreshProjectsData();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
}

function quotePathForShell(filePath: string): string {
  // Windows/cmd uses double quotes; Unix-like shells use single quotes
  if (/^[a-zA-Z]:\\/.test(filePath)) return `"${filePath.replace(/"/g, '\\"')}"`;
  return `'${filePath.replace(/'/g, `'\"'\"'`)}'`;
}

function insertPathToActiveTerminal(filePath: string): void {
  const activeId = getActiveSessionId();
  if (!activeId) return;
  writePtyWithInputTracking(activeId, quotePathForShell(filePath) + ' ');
}

// Lightweight confirm for trashing a folder (recoverable, so kept light). Resolves true on confirm.
function confirmTrash(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Move to Trash</h3>
      <p>Move "${name}" to Trash? You can restore it from the system Trash.</p>
      <div class="confirm-buttons">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" autofocus>Move to Trash</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const cleanup = (r: boolean) => { overlay.remove(); resolve(r); };
    dialog.querySelector('.btn-cancel')!.addEventListener('click', () => cleanup(false));
    const okBtn = dialog.querySelector<HTMLButtonElement>('.btn-close-confirm')!;
    okBtn.addEventListener('click', () => cleanup(true));
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cleanup(false); });
    overlay.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Enter') { ev.preventDefault(); cleanup(true); }
      else if (ev.key === 'Escape') { ev.preventDefault(); cleanup(false); }
    });
    okBtn.focus();
  });
}

// Send a file/folder to the OS trash, then refresh the affected directory in the tree.
async function trashTreeItem(itemPath: string, isDir: boolean): Promise<void> {
  const name = itemPath.split(/[/\\]/).pop() || itemPath;
  // Folders get a light confirm; files trash directly (recoverable).
  if (isDir) {
    const ok = await confirmTrash(name);
    if (!ok) return;
  }
  let res: { ok: boolean; error?: string };
  try {
    res = await window.posse.fileTreeTrash(itemPath);
  } catch (err) {
    showBriefNotice(`Failed to move "${name}" to Trash`);
    console.error('fileTreeTrash failed', err);
    return;
  }
  if (!res.ok) {
    showBriefNotice(`Failed to move "${name}" to Trash`);
    return;
  }
  // Invalidate the parent directory's cache so the tree re-reads it.
  const parent = itemPath.replace(/[/\\][^/\\]+$/, '');
  fileTreeChildrenCache.delete(parent);
  if (isDir) {
    // Drop any cached descendants and collapse the trashed folder.
    fileTreeExpandedDirs.delete(itemPath);
    for (const key of Array.from(fileTreeChildrenCache.keys())) {
      if (key === itemPath || key.startsWith(itemPath + '/') || key.startsWith(itemPath + '\\')) {
        fileTreeChildrenCache.delete(key);
      }
    }
  }
  await renderFileTree();
  showBriefNotice(`Moved "${name}" to Trash`);
}

// Download a remote file to a local path the user picks (native save dialog in main).
async function downloadTreeFile(remotePath: string): Promise<void> {
  const name = remotePath.split(/[/\\]/).pop() || remotePath;
  try {
    const res = await window.posse.remoteDownloadFile({ remotePath });
    if (res.ok && res.savedTo) {
      showBriefNotice(`Saved to ${res.savedTo}`);
    } else if (res.error && res.error !== 'canceled') {
      showBriefNotice(`Download failed: ${res.error}`);
    }
  } catch (err) {
    console.error('remoteDownloadFile failed', err);
    showBriefNotice(`Failed to download "${name}"`);
  }
}

function showTreeContextMenu(e: MouseEvent, itemPath: string, isDir: boolean): void {
  // Remove any existing menu
  document.querySelectorAll('.term-context-menu').forEach(m => m.remove());

  const menu = document.createElement('div');
  menu.className = 'term-context-menu';

  const items: Array<{ label: string; action: () => void; danger?: boolean; separated?: boolean }> = [];

  if (isDir) {
    items.push(
      { label: 'Copy absolute path', action: () => { navigator.clipboard.writeText(itemPath); } },
      { label: 'Reveal in Finder', action: () => window.posse.openFolder(itemPath) },
      { label: 'Insert path into terminal', action: () => insertPathToActiveTerminal(itemPath) },
    );
  } else {
    items.push(
      { label: 'Copy absolute path', action: () => { navigator.clipboard.writeText(itemPath); } },
      { label: 'Open with default app', action: () => window.posse.openFile(itemPath) },
      { label: 'Open in editor', action: () => window.posse.filewatcherOpen(itemPath) },
      { label: 'Insert path into terminal', action: () => insertPathToActiveTerminal(itemPath) },
    );
    // Download to local — only meaningful on a remote connection (local files are already local).
    if (activeConnectionIsRemote) {
      items.push({ label: 'Download to local…', action: () => { void downloadTreeFile(itemPath); } });
    }
  }
  // Destructive (but recoverable) action: send to OS trash
  items.push({ label: 'Move to Trash', action: () => { void trashTreeItem(itemPath, isDir); }, danger: true, separated: true });

  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'term-context-item';
    if (it.separated) el.classList.add('separated');
    if (it.danger) el.classList.add('danger');
    el.textContent = it.label;
    el.addEventListener('click', () => { menu.remove(); it.action(); });
    menu.appendChild(el);
  }

  menu.style.left = `${e.clientX}px`;
  menu.style.top = `${e.clientY}px`;
  document.body.appendChild(menu);

  const dismiss = (ev: Event) => {
    if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener('mousedown', dismiss); }
  };
  setTimeout(() => document.addEventListener('mousedown', dismiss), 0);
}

async function loadDirItems(dirPath: string): Promise<FileTreeItem[]> {
  if (fileTreeChildrenCache.has(dirPath)) return fileTreeChildrenCache.get(dirPath)!;
  const items = await window.posse.fileTreeListDir(dirPath);
  fileTreeChildrenCache.set(dirPath, items);
  return items;
}

function focusTreeRow(path: string): void {
  const row = fileTreeList.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(path)}"]`);
  row?.focus();
}

function updateTreeSelection(): void {
  for (const row of Array.from(fileTreeList.querySelectorAll<HTMLElement>('[role="treeitem"]'))) {
    const isFile = row.classList.contains('file');
    row.setAttribute('aria-selected', String(isFile && row.dataset.treePath === filePreviewPath));
  }
}

function visibleTreeRows(): HTMLElement[] {
  return Array.from(fileTreeList.querySelectorAll<HTMLElement>('[role="treeitem"]'));
}

function makeTreeRowAccessible(
  row: HTMLElement,
  item: Pick<FileTreeItem, 'path' | 'isDir'>,
  level: number,
  activate: () => Promise<void>,
): void {
  row.setAttribute('role', 'treeitem');
  row.setAttribute('aria-level', String(level));
  row.setAttribute('aria-selected', String(!item.isDir && item.path === filePreviewPath));
  row.tabIndex = level === 1 ? 0 : -1;
  row.dataset.treePath = item.path;
  row.dataset.treeLevel = String(level);
  if (item.isDir) row.setAttribute('aria-expanded', String(fileTreeExpandedDirs.has(item.path)));

  row.addEventListener('keydown', async (event) => {
    const rows = visibleTreeRows();
    const index = rows.indexOf(row);
    if (index === -1) return;
    const focusIndex = (nextIndex: number): void => {
      if (nextIndex >= 0 && nextIndex < rows.length) rows[nextIndex].focus();
    };

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusIndex(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusIndex(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusIndex(0);
        break;
      case 'End':
        event.preventDefault();
        focusIndex(rows.length - 1);
        break;
      case 'Enter':
      case ' ':
        event.preventDefault();
        await activate();
        focusTreeRow(item.path);
        break;
      case 'ArrowRight':
        if (!item.isDir) return;
        event.preventDefault();
        if (!fileTreeExpandedDirs.has(item.path)) {
          await activate();
          focusTreeRow(item.path);
        } else {
          const next = rows[index + 1];
          if (next && Number(next.dataset.treeLevel) > level) next.focus();
        }
        break;
      case 'ArrowLeft':
        if (!item.isDir) {
          for (let previousIndex = index - 1; previousIndex >= 0; previousIndex -= 1) {
            if (Number(rows[previousIndex].dataset.treeLevel) < level) {
              event.preventDefault();
              rows[previousIndex].focus();
              break;
            }
          }
          return;
        }
        if (fileTreeExpandedDirs.has(item.path) && level > 1) {
          event.preventDefault();
          await activate();
          focusTreeRow(item.path);
          return;
        }
        if (level > 1) {
          for (let previousIndex = index - 1; previousIndex >= 0; previousIndex -= 1) {
            if (Number(rows[previousIndex].dataset.treeLevel) < level) {
              event.preventDefault();
              rows[previousIndex].focus();
              break;
            }
          }
        }
        break;
      default:
        break;
    }
  });
}

function renderFileTreeError(message: string): void {
  fileTreeList.replaceChildren();
  const state = document.createElement('div');
  state.className = 'file-tree-empty';
  const detail = document.createElement('p');
  detail.textContent = message;
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'toolbar-btn';
  retry.textContent = 'Retry';
  retry.addEventListener('click', () => { void refreshFileTree(true); });
  state.append(detail, retry);
  fileTreeList.appendChild(state);
}

async function renderFileTree(focusPath?: string): Promise<void> {
  const rootCwd = getActiveSessionCwd();
  if (!rootCwd) {
    fileTreeList.innerHTML = '<div class="file-tree-empty">Select a session to show the current directory</div>';
    return;
  }

  if (fileTreeRootCwd !== rootCwd) {
    fileTreeRootCwd = rootCwd;
    fileTreeChildrenCache.clear();
    fileTreeExpandedDirs.clear();
    fileTreeExpandedDirs.add(rootCwd);
    void loadClaudeHistory(rootCwd);
    // Project/session switched: refresh the Git tab too when it's the visible inspector tab.
    refreshGitInspectorIfActive();
  }

  fileTreeList.innerHTML = '';

  // Render the root directory row first
  const rootRow = document.createElement('div');
  rootRow.className = 'file-tree-row dir active-dir';
  rootRow.style.paddingLeft = '6px';
  makeTreeRowAccessible(rootRow, { path: rootCwd, isDir: true }, 1, async () => {});

  const rootArrow = document.createElement('span');
  rootArrow.className = 'file-tree-arrow';
  rootArrow.innerHTML = ICON.chevron; rootArrow.classList.add('expanded');
  rootRow.appendChild(rootArrow);

  const rootName = document.createElement('span');
  rootName.className = 'file-tree-name';
  rootName.textContent = rootCwd.split(/[/\\]/).pop() || rootCwd;
  rootName.title = rootCwd;
  rootRow.appendChild(rootName);

  const rootOpenBtn = document.createElement('button');
  rootOpenBtn.type = 'button';
  rootOpenBtn.className = 'file-tree-open-folder';
  rootOpenBtn.innerHTML = ICON.folder;
  rootOpenBtn.title = 'Reveal in Finder';
  rootOpenBtn.setAttribute('aria-label', `Reveal ${rootCwd} in Finder`);
  rootOpenBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    window.posse.openFolder(rootCwd);
  });
  rootOpenBtn.addEventListener('keydown', (event) => event.stopPropagation());
  rootRow.appendChild(rootOpenBtn);

  rootRow.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showTreeContextMenu(e as MouseEvent, rootCwd, true);
  });

  fileTreeList.appendChild(rootRow);

  let rootItems: FileTreeItem[];
  try {
    rootItems = await loadDirItems(rootCwd);
  } catch (error) {
    console.error('Failed to list project files', error);
    renderFileTreeError('Could not load project files.');
    return;
  }

  const appendRows = async (items: FileTreeItem[], level: number): Promise<void> => {
    for (const item of items) {
      const row = document.createElement('div');
      row.className = `file-tree-row ${item.isDir ? 'dir' : 'file'}`;
      row.style.paddingLeft = `${6 + level * 14}px`;
      if (item.isDir && fileTreeExpandedDirs.has(item.path)) row.classList.add('active-dir');

      const arrow = document.createElement('span');
      arrow.className = 'file-tree-arrow';
      if (item.isDir) {
        arrow.innerHTML = ICON.chevron;
        if (fileTreeExpandedDirs.has(item.path)) arrow.classList.add('expanded');
      }
      row.appendChild(arrow);

      const name = document.createElement('span');
      name.className = 'file-tree-name';
      name.textContent = item.name;
      name.title = item.path;
      row.appendChild(name);

      const activate = async (): Promise<void> => {
        if (item.isDir) {
          const wasExpanded = fileTreeExpandedDirs.has(item.path);
          if (wasExpanded) fileTreeExpandedDirs.delete(item.path);
          else fileTreeExpandedDirs.add(item.path);
          await renderFileTree(item.path);
          if (!wasExpanded) {
            requestAnimationFrame(() => {
              focusTreeRow(item.path);
              document.querySelector<HTMLElement>(`[data-tree-path="${CSS.escape(item.path)}"]`)
                ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            });
          }
        } else {
          void openFilePreview(item.path, item.name);
        }
      };
      makeTreeRowAccessible(row, item, level + 1, activate);

      // Directory row: add a "Reveal in Finder" icon button
      if (item.isDir) {
        const openFolderBtn = document.createElement('button');
        openFolderBtn.type = 'button';
        openFolderBtn.className = 'file-tree-open-folder';
        openFolderBtn.innerHTML = ICON.folder;
        openFolderBtn.title = 'Reveal in Finder';
        openFolderBtn.setAttribute('aria-label', `Reveal ${item.name} in Finder`);
        openFolderBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          window.posse.openFolder(item.path);
        });
        openFolderBtn.addEventListener('keydown', (event) => event.stopPropagation());
        row.appendChild(openFolderBtn);
      }

      row.addEventListener('click', () => { void activate(); });

      // Context menu: supported for both files and directories
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showTreeContextMenu(e as MouseEvent, item.path, item.isDir);
      });

      fileTreeList.appendChild(row);

      if (item.isDir && fileTreeExpandedDirs.has(item.path)) {
        const children = await loadDirItems(item.path);
        await appendRows(children, level + 1);
      }
    }
  };

  try {
    await appendRows(rootItems, 0);
  } catch (error) {
    console.error('Failed to load project files', error);
    renderFileTreeError('Could not load project files.');
    return;
  }
  if (!fileTreeList.children.length) {
    fileTreeList.innerHTML = '<div class="file-tree-empty">Directory is empty</div>';
  }
  if (focusPath) focusTreeRow(focusPath);
}

async function refreshFileTree(force = false): Promise<void> {
  if (force) {
    fileTreeChildrenCache.clear();
  }
  await renderFileTree();
}

// Confirmation dialog
function showConfirmDialog(title: string, kind = 'Terminal'): Promise<'close' | 'cancel'> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Close ${kind}</h3>
      <p>Are you sure you want to close "${title}"?</p>
      <div class="confirm-buttons">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" autofocus>Close</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const cleanup = (r: 'close' | 'cancel') => { overlay.remove(); resolve(r); };
    dialog.querySelector('.btn-cancel')!.addEventListener('click', () => cleanup('cancel'));
    const closeBtn = dialog.querySelector<HTMLButtonElement>('.btn-close-confirm')!;
    closeBtn.addEventListener('click', () => cleanup('close'));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup('cancel'); });
    // Keyboard: Enter closes, Escape cancels
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') { e.preventDefault(); cleanup('close'); }
      else if (e.key === 'Escape') { e.preventDefault(); cleanup('cancel'); }
    };
    overlay.addEventListener('keydown', handleKey);
    closeBtn.focus();
  });
}

// Generic danger-confirm dialog (used for PERMANENT, unrecoverable actions like delete).
// Resolves true only when the user explicitly confirms.
function confirmDangerDialog(title: string, message: string, confirmLabel = 'Delete'): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    const h = document.createElement('h3');
    h.textContent = title;
    const p = document.createElement('p');
    p.textContent = message;
    const btns = document.createElement('div');
    btns.className = 'confirm-buttons';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'btn-cancel';
    cancelBtn.textContent = 'Cancel';
    const confirmBtn = document.createElement('button');
    confirmBtn.className = 'btn-close-confirm btn-danger-confirm';
    confirmBtn.textContent = confirmLabel;
    btns.appendChild(cancelBtn);
    btns.appendChild(confirmBtn);
    dialog.appendChild(h);
    dialog.appendChild(p);
    dialog.appendChild(btns);
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const cleanup = (r: boolean) => { overlay.remove(); resolve(r); };
    cancelBtn.addEventListener('click', () => cleanup(false));
    confirmBtn.addEventListener('click', () => cleanup(true));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(false); });
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); cleanup(true); }
      else if (e.key === 'Escape') { e.preventDefault(); cleanup(false); }
    });
    confirmBtn.focus();
  });
}

// ========== Rendering ==========

function startTitleEdit(id: string, titleSpan: HTMLElement): void {
  // If another session's title is being edited, cancel it first
  if (editingTitleId && editingTitleId !== id) {
    renderSessionList();
  }
  editingTitleId = id;
  const current = sessionTitles.get(id) || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-title-input';
  input.value = current;
  input.dataset.sessionId = id;
  titleSpan.replaceWith(input);
  input.focus();
  input.select();
  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    editingTitleId = null;
    const val = input.value.trim();
    if (val && val !== current) {
      sessionTitles.set(id, val);
      sessionTitleLocked.add(id);
      window.posse.renamePty(id, val);
    }
    renderSessionList();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { editingTitleId = null; input.value = current; input.blur(); }
  });
}

// Generic inline title editor for rows NOT backed by the live `sessionTitles` map
// (closed + native history rows). Mirrors startTitleEdit's UX (in-place input, Enter commits,
// Escape cancels, blur commits) but routes the committed value through a caller-supplied handler
// instead of renamePty.
function startInlineTitleEdit(
  titleSpan: HTMLElement,
  current: string,
  onCommit: (value: string) => void,
): void {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-title-input';
  input.value = current;
  titleSpan.replaceWith(input);
  input.focus();
  input.select();
  let committed = false;
  const commit = () => {
    if (committed) return;
    committed = true;
    const val = input.value.trim();
    if (val && val !== current) {
      onCommit(val);
    } else {
      renderSessionList();
    }
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') input.blur();
    if (e.key === 'Escape') { committed = true; renderSessionList(); }
  });
  input.addEventListener('click', (e) => e.stopPropagation());
}

function showSessionContextMenu(e: MouseEvent, targetId: string): void {
  document.querySelectorAll('.term-context-menu').forEach(m => m.remove());

  const menu = document.createElement('div');
  menu.className = 'term-context-menu';
  const targetCwd = sessionCwds.get(targetId) || '';
  const targetCwdKey = normalizeCwd(targetCwd);

  const items: Array<{ label: string; action: () => void }> = [
    {
      label: 'Restart session',
      action: () => {
        void handleRestartClick(targetId);
      },
    },
    {
      label: 'Regenerate title',
      action: () => {
        void window.posse.regenerateTitle(targetId);
      },
    },
    {
      label: 'Close other sessions',
      action: () => {
        destroySessions(Array.from(sessionTitles.keys()).filter(id => id !== targetId));
      },
    },
    {
      label: 'Close other sessions in this project',
      action: () => {
        destroySessions(Array.from(sessionTitles.keys()).filter(id =>
          id !== targetId && canonicalProjectKey(sessionCwds.get(id) || '') === canonicalProjectKey(targetCwdKey)
        ));
      },
    },
    {
      label: 'Close all sessions',
      action: () => {
        destroySessions(Array.from(sessionTitles.keys()));
      },
    },
  ];

  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'term-context-item';
    el.textContent = it.label;
    el.addEventListener('click', () => { menu.remove(); it.action(); });
    menu.appendChild(el);
  }

  menu.style.left = `${e.clientX}px`;
  menu.style.top = `${e.clientY}px`;
  document.body.appendChild(menu);

  const dismiss = (ev: Event) => {
    if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener('mousedown', dismiss); }
  };
  setTimeout(() => document.addEventListener('mousedown', dismiss), 0);
}

// ========== Project navigator rendering ==========

// Status dot color for a live session
function sessionStatusColor(id: string): string {
  if (sessionWaiting.has(id)) return '#ff5c4d';   // waiting for user decision
  if (sessionBusy.has(id)) return '#e5a100';      // AI working
  if (sessionUnread.has(id)) return '#73c991';    // new unread output
  return '#8a93a6';                                // idle / viewed (slate, distinct from green & history grey)
}

// A pin/unpin action button for a session row, keyed by its canonical conversationKey.
function makeSessionActionButton(icon: string, title: string, danger = false): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'nav-session-action' + (danger ? ' nav-session-action-danger' : '');
  button.innerHTML = icon;
  button.title = title;
  button.setAttribute('aria-label', title);
  return button;
}

function makeSessionPinButton(convKey: string): HTMLButtonElement {
  const pinned = isSessionPinned(convKey);
  const title = pinned ? 'Unpin session' : 'Pin session to top';
  const btn = makeSessionActionButton(ICON.pin, title);
  if (pinned) btn.classList.add('active');
  btn.addEventListener('click', (e) => { e.stopPropagation(); toggleSessionPin(convKey); });
  return btn;
}

// InnerHTML for the 6 wave dots (2 rows × 3 columns) rendered inside the dot span
// when a session is busy. Pure CSS animation — no JS timers.
function buildWaveDotsHTML(): string {
  return '<span class="wave-dot"></span>'.repeat(6);
}

// Apply the current busy/unread/waiting status to an existing live-session row's dot IN PLACE,
// without touching the rest of the row. Used to keep other rows' dots live while renderSessionList()
// is skipping the full rebuild because a title elsewhere is being edited (app.ts ~3283) — a busy
// transition landing during that window must not wait for the edit to end (or the 60s relative-time
// timer) before the dot goes orange.
function refreshLiveDotInPlace(id: string): void {
  const row = sessionList.querySelector(`.nav-session[data-session-id="${id}"][data-session-type="pty"]`);
  const dot = row?.querySelector('.nav-session-dot, .nav-session-dot-warn, .nav-session-dot-wave') as HTMLElement | null;
  if (!dot) return;
  dot.className = 'nav-session-dot';
  dot.textContent = '';
  dot.innerHTML = '';
  dot.style.color = '';
  if (sessionWaiting.has(id)) {
    dot.textContent = '⚠';
    dot.classList.add('nav-session-dot-warn');
    dot.style.color = '#ff5c4d';
    dot.style.backgroundColor = 'transparent';
  } else if (sessionBusy.has(id)) {
    dot.classList.add('nav-session-dot-wave');
    dot.style.backgroundColor = 'transparent';
    dot.innerHTML = buildWaveDotsHTML();
  } else {
    dot.style.backgroundColor = sessionStatusColor(id);
  }
}

// Build a session row for a LIVE PTY session inside a project (compact: title + relative time)
function buildLiveSessionRow(id: string, activeId: string | null): HTMLElement {
  const title = sessionTitles.get(id) || '';
  const pinKey = liveSessionPinKey(id);
  const isPinned = isSessionPinned(pinKey);
  const item = document.createElement('div');
  item.className = 'nav-session' + (id === activeId ? ' active' : '');
  item.dataset.sessionId = id;
  item.dataset.sessionType = 'pty';

  const dot = document.createElement('span');
  dot.className = 'nav-session-dot';
  if (sessionWaiting.has(id)) {
    // Waiting for user decision → render a pulsing warning triangle instead of a filled circle
    dot.textContent = '⚠';
    dot.classList.add('nav-session-dot-warn');
    dot.style.color = '#ff5c4d';
    dot.style.backgroundColor = 'transparent';
  } else if (sessionBusy.has(id)) {
    // AI working → render dual-row animated wave dots
    dot.classList.add('nav-session-dot-wave');
    dot.style.backgroundColor = 'transparent';
    dot.innerHTML = buildWaveDotsHTML();
  } else {
    dot.style.backgroundColor = sessionStatusColor(id);
  }

  const titleSpan = document.createElement('span');
  titleSpan.className = 'nav-session-title';
  titleSpan.textContent = title || 'Terminal';

  const timeSpan = document.createElement('span');
  timeSpan.className = 'nav-session-time';
  timeSpan.textContent = relativeTimeShort(sessionUpdateTimes.get(id) || Date.now());

  const editBtn = makeSessionActionButton(ICON.pencil, 'Rename');
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startTitleEdit(id, titleSpan);
  });

  // #112: restart this session in place — graceful stop + relaunch, same cwd/agent.
  const restartBtn = makeSessionActionButton(ICON.refresh, 'Restart session');
  restartBtn.addEventListener('click', (e) => { e.stopPropagation(); void handleRestartClick(id); });

  const closeBtn = makeSessionActionButton(ICON.x, 'Close');
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); void handleCloseClick(id); });

  const deleteBtn = makeSessionActionButton(ICON.trash, 'Delete permanently', true);
  deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); void handleDeleteClick(id); });

  if (isPinned) item.classList.add('pinned');

  item.appendChild(dot);
  item.appendChild(titleSpan);
  item.appendChild(timeSpan);
  // Context-usage chip: only when an agent emitted a parseable context line (Claude, Devin).
  // Codex/Copilot/Kiro emit none → no chip. Color: green < 60%, amber 60–85%, red > 85%.
  const ctxPct = sessionContextPct.get(id);
  if (ctxPct !== undefined) {
    const chip = document.createElement('span');
    chip.className = 'nav-session-context-chip'
      + (ctxPct > 85 ? ' ctx-red' : ctxPct >= 60 ? ' ctx-amber' : ' ctx-green');
    chip.textContent = `${ctxPct}%`;
    chip.title = `${ctxPct}% context used`;
    item.appendChild(chip);
  }
  item.appendChild(makeSessionPinButton(pinKey));
  item.appendChild(editBtn);
  item.appendChild(restartBtn);
  item.appendChild(closeBtn);
  item.appendChild(deleteBtn);

  item.addEventListener('click', () => switchSession(id));
  item.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showSessionContextMenu(e, id);
  });
  decorateSelectableRow(item, pinKey, { kind: 'live', id, title: title || 'Terminal' });
  return item;
}

// Build a session row for a CLOSED (resumable) DuoCLI session
function buildClosedSessionRow(cs: ClosedSessionInfo): HTMLElement {
  const pinKey = closedSessionPinKey(cs);
  const item = document.createElement('div');
  item.className = 'nav-session nav-session-closed' + (isSessionPinned(pinKey) ? ' pinned' : '');

  const dot = document.createElement('span');
  dot.className = 'nav-session-dot';
  dot.style.backgroundColor = '#666';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'nav-session-title';
  titleSpan.textContent = cs.title || 'Session';
  titleSpan.style.opacity = cs.title ? '1' : '0.6';

  const timeSpan = document.createElement('span');
  timeSpan.className = 'nav-session-time';
  timeSpan.textContent = relativeTimeShort(cs.closedAt);

  const resumeBtn = makeSessionActionButton(ICON.resume, 'Resume session');
  resumeBtn.addEventListener('click', (e) => { e.stopPropagation(); void restoreClosedSession(cs); });

  // Rename: routes through the EXISTING closed-sessions:rename IPC, which already forward-propagates
  // the title into the agent's own session file (claude/codex via resumeId). Copilot/Kiro are a
  // server-side no-op there, so only Posse's stored title updates for them.
  const editBtn = makeSessionActionButton(ICON.pencil, 'Rename');
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startInlineTitleEdit(titleSpan, cs.title || '', (val) => {
      void (async () => {
        closedSessions = await window.posse.closedSessionsRename(cs.id, val);
        renderSessionList();
      })();
    });
  });

  const delBtn = makeSessionActionButton(ICON.trash, 'Delete permanently', true);
  delBtn.addEventListener('click', (e) => { e.stopPropagation(); void deleteClosedSession(cs); });

  item.appendChild(dot);
  item.appendChild(titleSpan);
  item.appendChild(timeSpan);
  item.appendChild(makeSessionPinButton(pinKey));
  item.appendChild(editBtn);
  item.appendChild(resumeBtn);
  item.appendChild(delBtn);
  item.addEventListener('click', () => { void restoreClosedSession(cs); });
  decorateSelectableRow(item, pinKey, { kind: 'closed', cs, title: cs.title || 'Session' });
  return item;
}

// Build a session row for a native Claude/Codex history session
function buildHistorySessionRow(s: ClaudeHistorySession): HTMLElement {
  const pinKey = historySessionPinKey(s);
  const item = document.createElement('div');
  item.className = 'nav-session nav-session-closed' + (s.archived ? ' nav-session-archived' : '') + (isSessionPinned(pinKey) ? ' pinned' : '');

  const dot = document.createElement('span');
  dot.className = 'nav-session-dot';
  dot.style.backgroundColor = '#666';

  const titleSpan = document.createElement('span');
  titleSpan.className = 'nav-session-title';
  titleSpan.textContent = s.title || s.id;
  titleSpan.style.opacity = s.title ? '1' : '0.6';

  const timeSpan = document.createElement('span');
  timeSpan.className = 'nav-session-time';
  timeSpan.textContent = relativeTimeShort(s.mtimeMs);

  let roleSpan: HTMLElement | null = null;
  if (s.subagentRole) {
    roleSpan = document.createElement('span');
    roleSpan.className = 'nav-session-subagent-role';
    roleSpan.textContent = s.subagentRole;
    roleSpan.title = s.subagentPath || s.subagentRole;
  }

  const resumeBtn = makeSessionActionButton(ICON.resume, 'Resume history session');
  resumeBtn.addEventListener('click', (e) => { e.stopPropagation(); void resumeAgentSession(s); });

  // Rename: forward-propagate into the agent's own session file via history-sessions:rename.
  // Claude/Codex get the title marker written; Copilot/Kiro are a server-side no-op (no writable
  // title format) but the displayed title still updates locally so the sidebar reflects the rename.
  const editBtn = makeSessionActionButton(ICON.pencil, 'Rename');
  editBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    startInlineTitleEdit(titleSpan, s.title || '', (val) => {
      void (async () => {
        try {
          await window.posse.historySessionsRename({ id: s.id, agent: s.storeAgent || s.agent, title: val });
        } catch (err) {
          console.error('history rename failed', err);
        }
        s.title = val; // reflect immediately
        renderSessionList();
        await refreshProjectsData();
      })();
    });
  });

  // Archive toggle (Posse-internal soft-hide, reversible, no confirm).
  const archiveTitle = s.archived ? 'Unarchive session' : 'Archive session (hide from list)';
  const archiveBtn = makeSessionActionButton(s.archived ? ICON.archiveRestore : ICON.archive, archiveTitle);
  archiveBtn.addEventListener('click', (e) => { e.stopPropagation(); void toggleArchiveSession(s); });

  // Permanent delete (confirm-gated, removes from the agent's own store).
  const deleteBtn = makeSessionActionButton(ICON.trash, 'Delete permanently (cannot be undone)', true);
  deleteBtn.addEventListener('click', (e) => { e.stopPropagation(); void deleteHistorySession(s); });

  item.appendChild(dot);
  item.appendChild(titleSpan);
  if (roleSpan) item.appendChild(roleSpan);
  item.appendChild(timeSpan);
  item.appendChild(makeSessionPinButton(pinKey));
  item.appendChild(editBtn);
  item.appendChild(resumeBtn);
  item.appendChild(archiveBtn);
  item.appendChild(deleteBtn);
  item.addEventListener('click', () => { void resumeAgentSession(s); });
  decorateSelectableRow(item, pinKey, { kind: 'history', s, title: s.title || s.id });
  return item;
}

// Codex ACP parents own a compact, collapsed child panel. Child rows reuse the
// normal history actions, so each subagent remains independently resumable.
function buildHistorySessionTree(s: ClaudeHistorySession): HTMLElement {
  const wrapper = document.createElement('div');
  wrapper.className = 'nav-session-tree';
  const parent = buildHistorySessionRow(s);
  wrapper.appendChild(parent);
  const children = (s.children || []).filter((child) => !child.completed).slice().sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (children.length === 0) return wrapper;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'nav-session-children-toggle';
  toggle.innerHTML = `${ICON.chevron}<span>Subagents (${children.length})</span>`;
  toggle.title = 'Show subagent sessions';
  const panel = document.createElement('div');
  panel.className = 'nav-session-children';
  panel.hidden = true;
  for (const child of children) panel.appendChild(buildHistorySessionRow(child));
  toggle.addEventListener('click', (event) => {
    event.stopPropagation();
    panel.hidden = !panel.hidden;
    toggle.classList.toggle('expanded', !panel.hidden);
    toggle.title = panel.hidden ? 'Show subagent sessions' : 'Hide subagent sessions';
  });
  wrapper.appendChild(toggle);
  wrapper.appendChild(panel);
  return wrapper;
}

// Collect & group a project's sessions by agent family.
// Returns Map<agentFamily, { lives, closed, history }> with time-desc ordering applied per group.
interface ProjectAgentGroup {
  lives: string[];
  closed: ClosedSessionInfo[];
  history: ClaudeHistorySession[];
  latest: number;
}

// Keep full UUIDs distinct. Collapsing every UUID to its first eight characters
// made unrelated Codex sessions disappear or appear as duplicate rows.
function conversationKey(uuid: string): string {
  const u = uuid.trim().toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(u)) return `uuid:${u}`;
  if (/^[0-9a-f]{8}$/.test(u)) return `short:${u}`;
  return u;
}

// Recent-list dedup key for closed sessions.
// Prefer resumable conversation ids; fallback to a stable path/command/title tuple.
function closedSessionRecentKey(cs: ClosedSessionInfo): string {
  const parsed = parseResumeCommand(cs.resumeCommand || '');
  const resumeId = (cs.resumeId || parsed?.id || '').trim();
  if (resumeId) return `resume:${conversationKey(resumeId)}`;
  const cwd = normalizeCwd(cs.cwd || '');
  const command = (cs.presetCommand || '').trim();
  const title = (cs.title || '').trim().toLowerCase();
  return `fallback:${cwd}|${command}|${title}`;
}

function collectProjectSessions(projPath: string): Map<string, ProjectAgentGroup> {
  const key = canonicalProjectKey(projPath);
  const groups = new Map<string, ProjectAgentGroup>();
  const ensure = (family: string): ProjectAgentGroup => {
    let g = groups.get(family);
    if (!g) { g = { lives: [], closed: [], history: [], latest: 0 }; groups.set(family, g); }
    return g;
  };

  // Canonical dedup: each conversation is identified by its agent session uuid. The same uuid can
  // appear as a LIVE PTY (resumeId), a CLOSED DuoCLI record (cs.resumeId), and an on-disk HISTORY
  // row (s.id), so every uuid is routed through conversationKey() before matching. Full UUIDs are
  // intentionally kept intact: an eight-character prefix is not a unique session identity. Preference
  // order is live > closed > history: once a key is shown by a higher-priority source,
  // lower-priority duplicates are skipped.
  const shownUuids = new Set<string>();

  // Belt-and-suspenders: agent uuids already OPEN as a live PTY (any cwd), via either tracking map.
  // Stored as canonical keys to match the on-disk history form. The resumeId-based shownUuids set
  // below is the primary mechanism.
  const openAgentIds = new Set<string>();
  for (const uuid of sessionResumeId.values()) if (uuid) openAgentIds.add(conversationKey(uuid));
  for (const uuid of sessionAgentId.values()) if (uuid) openAgentIds.add(conversationKey(uuid));

  // 1. Live PTY sessions in this cwd (highest priority)
  for (const id of sessionTitles.keys()) {
    if (canonicalProjectKey(sessionCwds.get(id) || '') !== key) continue;
    const uuid = sessionResumeId.get(id) || sessionAgentId.get(id);
    // Live↔live dedup: two live PTYs can share one uuid if discovery mis-bound a fresh
    // run to an already-active session's file. Skip the duplicate so the sidebar never
    // shows two rows for the same conversation. The first live PTY for a uuid wins.
    // A session with no resolvable uuid is always shown.
    if (uuid && shownUuids.has(conversationKey(uuid))) continue;
    const family = agentFamilyFromDisplayName(sessionDisplayNames.get(id) || '');
    const g = ensure(family);
    g.lives.push(id);
    g.latest = Math.max(g.latest, sessionUpdateTimes.get(id) || 0);
    if (uuid) shownUuids.add(conversationKey(uuid));
  }

  // 2. Closed DuoCLI sessions in this cwd — skip any already shown as a live PTY.
  for (const cs of closedSessions) {
    if (canonicalProjectKey(cs.cwd || '') !== key) continue;
    if (cs.resumeId && shownUuids.has(conversationKey(cs.resumeId))) continue;
    const family = agentFamilyFromDisplayName(cs.displayName || '');
    const g = ensure(family);
    g.closed.push(cs);
    g.latest = Math.max(g.latest, cs.closedAt || 0);
    if (cs.resumeId) shownUuids.add(conversationKey(cs.resumeId));
  }

  // 3. Native multi-agent history from the backend projects:list (Claude/Codex/Kiro/Copilot)
  const backend = backendProjects.get(key);
  if (backend) {
    for (const agentGroup of backend.agents) {
      const family = AGENT_ID_LABEL[agentGroup.agent] || agentFamilyFromDisplayName(agentGroup.agent);
      const g = ensure(family);
      for (const s of agentGroup.sessions) {
        // Dedup: skip if this on-disk session is already shown as a live PTY or a closed record.
        if (shownUuids.has(conversationKey(s.id)) || openAgentIds.has(conversationKey(s.id))) continue;
        // Skip rows confirmed gone by a failed resume (not-found), so the dead row does not reappear.
        if (removedHistoryKeys.has(conversationKey(s.id))) continue;
        // Archived soft-hide: unless Show Archived is on for this project, drop archived rows.
        if (s.archived && !isShowArchived(key)) continue;
        shownUuids.add(conversationKey(s.id));
        const toHistorySession = (session: BackendProjectSession): ClaudeHistorySession => ({
          id: session.id,
          title: session.title,
          cwd: session.cwd || backend.path,
          mtimeMs: session.mtimeMs,
          agent: agentGroup.agent === 'codex' ? 'codex' : 'claude',
          resumeCommand: session.resumeCommand,
          storeAgent: agentGroup.agent,
          sourcePath: session.sourcePath,
          archived: session.archived,
          parentSessionId: session.parentSessionId,
          subagentRole: session.subagentRole,
          subagentPath: session.subagentPath,
          completed: session.completed,
          children: session.children?.map(toHistorySession),
        });
        g.history.push({
          ...toHistorySession(s),
        });
        g.latest = Math.max(g.latest, s.mtimeMs || 0);
      }
    }
  }

  // Sort each group's entries time-desc
  for (const g of groups.values()) {
    g.lives.sort((a, b) => (sessionUpdateTimes.get(b) || 0) - (sessionUpdateTimes.get(a) || 0));
    g.closed.sort((a, b) => b.closedAt - a.closedAt);
    g.history.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  return groups;
}

// Render a single project entry (collapsed by default)
function renderProjectEntry(p: ProjectEntry, activeId: string | null): void {
  const key = canonicalProjectKey(p.path);
  // While searching, force-expand matching projects to reveal hits (without mutating persisted
  // collapse state). Two refinements (#60): (1) only force-expand projects that have a matching
  // CHILD — name-only matches respect the user's persisted expand state instead of dumping all
  // their non-matching children into the list; (2) honor an explicit manual collapse during
  // search via `searchCollapsedProjects` so the user can hide a noisy expanded project without
  // clearing the query. Clearing the query restores the user's saved expand/collapse state.
  const searching = projectSearchQuery.length > 0;
  const isExpanded = searching
    ? (projectHasMatchingChild(p) || expandedProjects.has(key)) && !searchCollapsedProjects.has(key)
    : expandedProjects.has(key);

  const isSelected = selectedProjectPath != null && canonicalProjectKey(selectedProjectPath) === key;
  const row = document.createElement('div');
  const missing = isProjectMissing(p);
  row.className = 'nav-project-row' + (isExpanded ? ' expanded' : '') + (isSelected ? ' selected' : '') + (missing ? ' nav-project-missing' : '');

  const icon = document.createElement('span');
  icon.className = 'nav-project-icon';
  icon.innerHTML = isExpanded ? ICON.folderOpen : ICON.folder;

  const nameSpan = document.createElement('span');
  nameSpan.className = 'nav-project-name';
  nameSpan.textContent = projectDisplayName(p);
  nameSpan.title = missing ? `Folder not found: ${p.path} (deleted, moved or drive not mounted)` : p.path;
  // Same-name projects: show the distinguishing parent folder(s) after the name.
  const suffix = p.name ? '' : projectLabelSuffix(p);
  if (suffix) {
    const suffixSpan = document.createElement('span');
    suffixSpan.className = 'nav-project-suffix';
    suffixSpan.textContent = ` — ${suffix}`;
    nameSpan.appendChild(suffixSpan);
  }
  let missingIcon: HTMLElement | null = null;
  const unknown = !missing && isProjectPresenceUnknown(p);
  if (unknown) nameSpan.title = `Folder not responding: ${p.path} (drive or network mount may be offline)`;
  if (missing || unknown) {
    const warn = document.createElement('span');
    warn.className = 'nav-project-missing-icon';
    warn.textContent = missing ? '⚠' : '?';
    warn.title = nameSpan.title;
    warn.setAttribute('aria-label', missing ? 'Folder missing' : 'Folder not responding');
    missingIcon = warn;
  }

  // Uncommitted-changes badge (#31): a small dot shown only when the project's git working
  // tree is dirty. Sync cache read — fetches are driven by explicit triggers, never here.
  let dirtyBadge: HTMLElement | null = null;
  if (getCachedDirty(p.path)) {
    dirtyBadge = document.createElement('span');
    dirtyBadge.className = 'nav-project-dirty';
    dirtyBadge.title = 'Uncommitted changes';
  }

  const actions = document.createElement('span');
  actions.className = 'nav-project-actions';

  const pinBtn = document.createElement('button');
  pinBtn.className = 'nav-project-action' + (p.pinned ? ' active' : '');
  pinBtn.innerHTML = ICON.pin;
  pinBtn.title = p.pinned ? 'Unpin' : 'Pin';
  pinBtn.addEventListener('click', (e) => { e.stopPropagation(); togglePinProject(p.path); });

  const moreBtn = document.createElement('button');
  moreBtn.className = 'nav-project-action';
  moreBtn.innerHTML = ICON.more;
  moreBtn.title = 'More';
  moreBtn.addEventListener('click', (e) => { e.stopPropagation(); showProjectMenu(e, p); });

  const editBtn = document.createElement('button');
  editBtn.className = 'nav-project-action';
  editBtn.innerHTML = ICON.pencil;
  editBtn.title = 'Rename project';
  editBtn.addEventListener('click', (e) => { e.stopPropagation(); renameProject(p.path); });

  const newBtn = document.createElement('button');
  newBtn.className = 'nav-project-action';
  newBtn.innerHTML = ICON.plus;
  newBtn.title = 'New conversation';
  newBtn.addEventListener('click', (e) => { e.stopPropagation(); showAgentPicker(e, p.path); });

  let removeProjectBtn: HTMLElement | null = null;
  if (missing) {
    const removeBtn = document.createElement('button');
    removeBtn.className = 'nav-project-remove';
    removeBtn.textContent = 'Remove';
    removeBtn.title = 'Remove from list (files on disk are not touched)';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void showRemoveProjectConfirm(p).then((yes) => { if (yes) removeProject(p.path); });
    });
    removeProjectBtn = removeBtn;
  }
  actions.appendChild(pinBtn);
  actions.appendChild(moreBtn);
  actions.appendChild(editBtn);
  actions.appendChild(newBtn);

  row.appendChild(icon);
  if (missingIcon) row.appendChild(missingIcon);
  row.appendChild(nameSpan);
  if (dirtyBadge) row.appendChild(dirtyBadge);
  if (removeProjectBtn) row.appendChild(removeProjectBtn);
  row.appendChild(actions);

  // #115: placeholder for the project's select-all box. It is populated after the child rows
  // are built below (their keys are what it toggles) and removed again if nothing is visible.
  let projectBox: HTMLElement | null = null;
  if (sessionSelectionMode && isExpanded) {
    projectBox = document.createElement('span');
    projectBox.className = 'nav-session-checkbox nav-project-checkbox';
    row.insertBefore(projectBox, icon);
  }

  // Clicking the row (name / non-button area) both SELECTS the project (drives the RIGHT file panel)
  // and toggles its expand/collapse state. Action buttons stopPropagation so they don't toggle.
  row.addEventListener('click', () => {
    const willExpand = !expandedProjects.has(key);
    if (expandedProjects.has(key)) {
      setProjectExpanded(key, false);
    } else {
      setProjectExpanded(key, true);
      if (!backendProjects.has(key) && !projectsDataLoading) void refreshProjectsData();
    }
    // During search, record an explicit collapse so it survives the next render (which would
    // otherwise re-force-expand matching projects). Expanding again drops the record so the
    // project re-opens. These records are cleared with the query — they never persist.
    if (projectSearchQuery.length > 0) {
      if (willExpand) searchCollapsedProjects.delete(key);
      else searchCollapsedProjects.add(key);
    }
    // selectProject sets the selection + re-renders the nav (reflecting the new expand state).
    selectProject(p.path);
  });

  sessionList.appendChild(row);

  if (!isExpanded) return;

  // Expanded: render sessions DIRECTLY under the project (no agent sub-headers).
  // The active agent tab scopes which families are shown; in "All", every family
  // is shown and each row carries a small agent tag.
  const groups = getProjectSessions(p.path);
  const families = visibleAgentFamilies(groups.keys(), activeAgentTab);

  // Flatten the selected families into one list. SORT STABILITY (#45): live sessions
  // are ordered by their CREATE time (fixed), NOT their update time — otherwise every
  // heartbeat/token re-sorted live rows and the list churned constantly. The active
  // session is floated to the very top of its project. Closed/history use their fixed
  // closedAt/mtime (those don't change during activity).
  const rows: Array<{ time: number; active: boolean; el: HTMLElement }> = [];
  const tagged = activeAgentTab === 'all';
  for (const family of families) {
    const g = groups.get(family)!;
    // Pinned sessions are extracted into the top "Pinned" section, so skip them here.
    for (const id of g.lives) {
      if (isSessionPinned(liveSessionPinKey(id))) continue;
      const el = buildLiveSessionRow(id, activeId);
      if (tagged) appendAgentTag(el, family);
      rows.push({ time: sessionCreateTimes.get(id) || sessionUpdateTimes.get(id) || 0, active: id === activeId, el });
    }
    for (const cs of g.closed) {
      if (isSessionPinned(closedSessionPinKey(cs))) continue;
      const el = buildClosedSessionRow(cs);
      if (tagged) appendAgentTag(el, family);
      rows.push({ time: cs.closedAt || 0, active: false, el });
    }
    for (const s of g.history) {
      if (isSessionPinned(historySessionPinKey(s))) continue;
      const el = buildHistorySessionTree(s);
      if (tagged) {
        const parentRow = el.querySelector<HTMLElement>('.nav-session');
        if (parentRow) appendAgentTag(parentRow, family);
      }
      rows.push({ time: s.mtimeMs || 0, active: false, el });
    }
  }

  if (rows.length === 0) {
    projectBox?.remove();
    const empty = document.createElement('div');
    empty.className = 'nav-project-empty';
    empty.textContent = 'No conversations yet';
    sessionList.appendChild(empty);
    return;
  }

  rows.sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || b.time - a.time);
  for (const r of rows) sessionList.appendChild(r.el);

  if (projectBox) {
    const keys = rows.flatMap((r) => {
      const own = r.el.dataset.selectKey ? [r.el.dataset.selectKey] : [];
      return own.concat(Array.from(r.el.querySelectorAll<HTMLElement>('[data-select-key]')).map((node) => node.dataset.selectKey || '').filter(Boolean));
    });
    if (keys.length === 0) projectBox.remove();
    else decorateProjectSelectAll(projectBox, Array.from(new Set(keys)));
  }
}

// Gather every pinned session across all projects into time-desc rows for the top
// "Pinned" section. Pinned sessions are filtered by the active agent tab
// and each row carries an agent tag since they're mixed. Deduped by conversationKey.
function collectPinnedSessionRows(activeId: string | null): Array<{ time: number; el: HTMLElement }> {
  const out: Array<{ time: number; el: HTMLElement }> = [];
  const seen = new Set<string>();
  for (const p of projects) {
    const groups = getProjectSessions(p.path);
    for (const [family, g] of groups) {
      if (!agentFamilyMatchesTab(family, activeAgentTab)) continue;
      for (const id of g.lives) {
        const k = liveSessionPinKey(id);
        if (!isSessionPinned(k) || seen.has(k)) continue;
        seen.add(k);
        const el = buildLiveSessionRow(id, activeId); appendAgentTag(el, family); appendProjectTag(el, id);
        out.push({ time: sessionUpdateTimes.get(id) || 0, el });
      }
      for (const cs of g.closed) {
        const k = closedSessionPinKey(cs);
        if (!isSessionPinned(k) || seen.has(k)) continue;
        seen.add(k);
        const el = buildClosedSessionRow(cs); appendAgentTag(el, family); appendProjectTagForCwd(el, cs.cwd || '');
        out.push({ time: cs.closedAt || 0, el });
      }
      for (const s of g.history) {
        const k = historySessionPinKey(s);
        if (!isSessionPinned(k) || seen.has(k)) continue;
        seen.add(k);
        const el = buildHistorySessionRow(s); appendAgentTag(el, family); appendProjectTagForCwd(el, s.cwd || '');
        out.push({ time: s.mtimeMs || 0, el });
      }
    }
  }
  out.sort((a, b) => b.time - a.time);
  return out;
}

// Gather EVERY live session across all projects into time-desc rows for the top
// "Active Sessions" section (#28). Like Pinned, it is filtered by the active agent tab —
// each row carrying an agent tag (mixed agents) + a project chip (#29).
// Deduped by liveSessionPinKey. A pinned live session may also appear in Pinned; that overlap
// is intentional (not deduped across sections), so this collector does not skip pinned rows.
function collectActiveSessionRows(activeId: string | null): Array<{ time: number; el: HTMLElement }> {
  const out: Array<{ time: number; projectKey: string; el: HTMLElement }> = [];
  const seen = new Set<string>();
  for (const p of projects) {
    const groups = getProjectSessions(p.path);
    for (const [family, g] of groups) {
      if (!agentFamilyMatchesTab(family, activeAgentTab)) continue;
      for (const id of g.lives) {
        const k = liveSessionPinKey(id);
        if (seen.has(k)) continue;
        seen.add(k);
        const el = buildLiveSessionRow(id, activeId); appendAgentTag(el, family); appendProjectTag(el, id);
        out.push({
          time: sessionUpdateTimes.get(id) || 0,
          projectKey: canonicalProjectKey(sessionCwds.get(id) || ''),
          el,
        });
      }
    }
  }

  if (activeSessionSortMode === 'project') {
    // Group by owning project; each group ordered by latest activity desc, and groups
    // themselves ordered by their own most-recent activity desc (mirrors sortProjects's
    // "Recent" semantics so the two sort controls stay conceptually consistent).
    const groupMax = new Map<string, number>();
    for (const row of out) {
      const cur = groupMax.get(row.projectKey) ?? -Infinity;
      if (row.time > cur) groupMax.set(row.projectKey, row.time);
    }
    out.sort((a, b) => {
      const gDiff = (groupMax.get(b.projectKey) ?? 0) - (groupMax.get(a.projectKey) ?? 0);
      if (gDiff !== 0) return gDiff;
      if (a.projectKey !== b.projectKey) return a.projectKey < b.projectKey ? -1 : 1;
      return b.time - a.time;
    });
    // Insert visible group headers so the grouping is perceptible (#98: the old bare
    // re-ordering looked like "the sort does nothing"). Header label = project name.
    const withHeaders: Array<{ time: number; el: HTMLElement }> = [];
    let lastGroup: string | null = null;
    for (const row of out) {
      if (row.projectKey !== lastGroup) {
        lastGroup = row.projectKey;
        withHeaders.push({ time: row.time, el: makeActiveGroupHeader(row.projectKey ? (projectNameByKey(row.projectKey) || cwdShortName(row.projectKey)) : 'No project') });
      }
      withHeaders.push({ time: row.time, el: row.el });
    }
    return withHeaders;
  }

  if (activeSessionSortMode === 'status') {
    // Group by live status using the same precedence as the status dot: waiting for input →
    // working → unread → idle. Groups render in that fixed order; rows within a group by
    // latest activity desc. Group headers carry the matching dot color.
    const statusOf = (el: HTMLElement): 'waiting' | 'working' | 'unread' | 'idle' => {
      const id = el.dataset.sessionId || '';
      if (sessionWaiting.has(id)) return 'waiting';
      if (sessionBusy.has(id)) return 'working';
      if (sessionUnread.has(id)) return 'unread';
      return 'idle';
    };
    const ORDER: Array<{ key: 'waiting' | 'working' | 'unread' | 'idle'; label: string; color: string }> = [
      { key: 'waiting', label: 'Waiting for input', color: '#ff5c4d' },
      { key: 'working', label: 'Working', color: '#e5a100' },
      { key: 'unread', label: 'Unread', color: '#73c991' },
      { key: 'idle', label: 'Idle', color: '#8a93a6' },
    ];
    const withHeaders: Array<{ time: number; el: HTMLElement }> = [];
    for (const group of ORDER) {
      const rows = out.filter((row) => statusOf(row.el) === group.key).sort((a, b) => b.time - a.time);
      if (rows.length === 0) continue;
      withHeaders.push({ time: rows[0].time, el: makeActiveGroupHeader(group.label, group.color) });
      for (const row of rows) withHeaders.push({ time: row.time, el: row.el });
    }
    return withHeaders;
  }

  out.sort((a, b) => b.time - a.time);
  return out.map((row) => ({ time: row.time, el: row.el }));
}

// Copilot-style group header row for the Active Sessions section (#98). Reuses the
// .session-group-header visual system (dot + name + count) already used by agent groups.
function makeActiveGroupHeader(label: string, dotColor?: string): HTMLElement {
  const header = document.createElement('div');
  header.className = 'session-group-header active-group-header';
  if (dotColor) {
    const dot = document.createElement('span');
    dot.className = 'session-group-dot';
    dot.style.backgroundColor = dotColor;
    header.appendChild(dot);
  }
  const name = document.createElement('span');
  name.className = 'session-group-name';
  name.textContent = label;
  header.appendChild(name);
  return header;
}

// Resolve a canonical project key back to its display name via the projects list.
function projectNameByKey(key: string): string {
  const p = projects.find((proj) => canonicalProjectKey(proj.path) === key);
  return p ? projectDisplayName(p) : '';
}

// Copilot-style "Group by" popup for the Active Sessions section (#98). Anchored to the
// header button; reuses the host-switcher menu visual system (items + active check).
function openActiveGroupMenu(anchor: HTMLElement, labels: Record<ActiveSessionGroupMode, string>): void {
  document.getElementById('active-group-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'active-group-menu';
  menu.className = 'host-switcher-menu';
  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.left = `${Math.max(8, rect.left - 60)}px`;
  const title = document.createElement('div');
  title.className = 'host-switcher-item host-switcher-menu-title';
  title.innerHTML = '<span class="host-switcher-name">Group by</span>';
  menu.appendChild(title);
  for (const mode of ['recent', 'project', 'status'] as ActiveSessionGroupMode[]) {
    const item = document.createElement('div');
    item.className = 'host-switcher-item' + (mode === activeSessionSortMode ? ' active' : '');
    const check = document.createElement('span');
    check.className = 'host-switcher-check';
    check.textContent = mode === activeSessionSortMode ? '✓' : '';
    const name = document.createElement('span');
    name.className = 'host-switcher-name';
    name.textContent = labels[mode];
    item.appendChild(check);
    item.appendChild(name);
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      document.getElementById('active-group-menu')?.remove();
      if (mode === activeSessionSortMode) return;
      activeSessionSortMode = mode;
      try { localStorage.setItem(ACTIVE_SESSION_SORT_STORAGE_KEY, mode); } catch { /* ignore */ }
      renderSessionList();
    });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  const onOutside = (ev: MouseEvent): void => {
    if (!menu.contains(ev.target as Node) && ev.target !== anchor && !anchor.contains(ev.target as Node)) {
      menu.remove();
      document.removeEventListener('click', onOutside, true);
    }
  };
  setTimeout(() => document.addEventListener('click', onOutside, true), 0);
}

// Flatten the nine most recently active conversations across live and closed sessions.
// Live wins when the same resumable conversation also has a stale closed record.
function collectRecentSessionRows(): Array<{ time: number; el: HTMLElement }> {
  const out: Array<{ time: number; el: HTMLElement }> = [];
  const seen = new Set<string>();

  for (const id of sessionTitles.keys()) {
    const family = agentFamilyFromDisplayName(sessionDisplayNames.get(id) || '');
    if (!agentFamilyMatchesTab(family, activeAgentTab)) continue;
    const resumeId = sessionResumeId.get(id) || sessionAgentId.get(id);
    const k = resumeId ? `resume:${conversationKey(resumeId)}` : `live:${id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const el = buildLiveSessionRow(id, getActiveSessionId());
    appendAgentTag(el, family);
    appendProjectTag(el, id);
    out.push({ time: sessionUpdateTimes.get(id) || sessionCreateTimes.get(id) || 0, el });
  }

  const sorted = [...closedSessions].sort((a, b) => b.closedAt - a.closedAt);
  for (const cs of sorted) {
    if (cs.resumeId && removedHistoryKeys.has(conversationKey(cs.resumeId))) continue;
    if (!agentFamilyMatchesTab(agentFamilyFromDisplayName(cs.displayName || ''), activeAgentTab)) continue;
    const k = closedSessionRecentKey(cs);
    if (seen.has(k)) continue;
    seen.add(k);
    const el = buildClosedSessionRow(cs);
    appendAgentTag(el, agentFamilyFromDisplayName(cs.displayName || ''));
    appendProjectTagForCwd(el, cs.cwd || '');
    out.push({ time: cs.closedAt || 0, el });
  }
  out.sort((a, b) => b.time - a.time);
  return out.slice(0, 9);
}

function renderSessionList(): void {
  const activeId = getActiveSessionId();
  // `searching` was only defined inside renderProjectEntry; the section-collapse guards added
  // in #127 referenced it here in renderSessionList scope → ReferenceError on every render,
  // which is what truncated the sidebar to a single section. Define it once for the whole fn.
  const searching = projectSearchQuery.length > 0;
  statusDbg('render', activeId || '', `liveCount=${sessionTitles.size}`);

  // Sync session status to the main process (read by the mobile client)
  syncSessionStatusToMain();

  // If a title is being edited, check whether the input is still in the DOM
  if (editingTitleId) {
    const existingInput = sessionList.querySelector(`input[data-session-id="${editingTitleId}"]`) as HTMLInputElement | null;
    if (existingInput && document.activeElement === existingInput) {
      // Currently editing; skip the full rebuild to preserve the edit state, but a busy/unread/
      // waiting transition on a DIFFERENT session must still show up immediately — patch that
      // row's dot in place instead of waiting for the edit to end or the 60s relative-time timer.
      sessionList.querySelectorAll('.nav-session[data-session-type="pty"]').forEach((row) => {
        const rowId = (row as HTMLElement).dataset.sessionId;
        if (rowId && rowId !== editingTitleId) refreshLiveDotInPlace(rowId);
      });
      return;
    }
    editingTitleId = null;
  }
  // Preserve scroll position across the full teardown/rebuild (#45): the list
  // re-renders on every live heartbeat/status change, which otherwise snapped the
  // user back to the top mid-scroll.
  const prevScroll = sessionList.scrollTop;
  sessionList.innerHTML = '';

  // Fresh per-render session memo, then (re)build the agent tab strip.
  projectSessionsCache = new Map();
  // #115: the selectable registry is scoped to THIS render pass, so it always mirrors the
  // rows the user can actually see (agent tab + search + collapsed sections + archive).
  selectableTargets = new Map();
  renderAgentTabs();

  // Search and agent filters compose: a project must satisfy both when both are active.
  const tabFilter = (p: ProjectEntry) => projectVisibleUnderTab(p);

  // Order by a FROZEN recency rank so live activity doesn't reshuffle the list each render.
  const rank = projectRank();
  const pinned = orderByRank(projects.filter(p => p.pinned && projectMatchesSearch(p) && tabFilter(p)), rank);
  const rest = orderByRank(projects.filter(p => !p.pinned && projectMatchesSearch(p) && tabFilter(p)), rank);

  // ========== Active Sessions section ==========
  // Every live session across all projects, flattened to the very top (#28). Mirrors the
  // Pinned section's header/collapse pattern but keyed 'active'. Only rendered when ≥1 live
  // session exists. Overlap with Pinned is intentional (a pinned live session shows in both).
  const activeSessionRows = collectActiveSessionRows(activeId);
  if (activeSessionRows.length > 0) {
    const activeCollapsed = collapsedSections.has('active');
    const header = document.createElement('div');
    header.className = 'nav-section-header' + (activeCollapsed ? ' collapsed' : '');
    const label = document.createElement('span');
    label.className = 'nav-section-label';
    const actIcon = document.createElement('span');
    actIcon.className = 'nav-section-icon';
    actIcon.innerHTML = ICON.activity;
    const actText = document.createElement('span');
    actText.textContent = 'Active Sessions';
    label.appendChild(actIcon);
    label.appendChild(actText);
    header.appendChild(label);
    const GROUP_LABELS: Record<ActiveSessionGroupMode, string> = {
      recent: 'Last updated',
      project: 'Project',
      status: 'Status',
    };
    const groupBtn = document.createElement('button');
    groupBtn.type = 'button';
    groupBtn.id = 'active-session-sort';
    groupBtn.className = 'nav-section-sort-btn';
    groupBtn.innerHTML = `<span class="nav-section-sort-glyph">${ICON.sort}</span><span class="nav-section-sort-label">Group: ${GROUP_LABELS[activeSessionSortMode]}</span>`;
    groupBtn.title = `Group Active Sessions (current: ${GROUP_LABELS[activeSessionSortMode]}) — click to change`;
    groupBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openActiveGroupMenu(groupBtn, GROUP_LABELS);
    });
    header.appendChild(groupBtn);
    header.addEventListener('click', () => toggleSectionCollapsed('active'));
    sessionList.appendChild(header);
    if (!activeCollapsed || (searching && activeSessionRows.length > 0)) {
      for (const r of activeSessionRows) sessionList.appendChild(r.el);
    }
  }

  // ========== Recent section ==========
  // Quick-access live/closed list (most-recent-first), deduped by conversation id.
  const recentSessionRows = collectRecentSessionRows();
  if (recentSessionRows.length > 0) {
    const recentCollapsed = collapsedSections.has('recent');
    const header = document.createElement('div');
    header.className = 'nav-section-header' + (recentCollapsed ? ' collapsed' : '');
    const label = document.createElement('span');
    label.className = 'nav-section-label';
    const icon = document.createElement('span');
    icon.className = 'nav-section-icon';
    icon.innerHTML = ICON.activity;
    const text = document.createElement('span');
    text.textContent = `Recent (${recentSessionRows.length})`;
    label.appendChild(icon);
    label.appendChild(text);
    header.appendChild(label);
    header.addEventListener('click', () => toggleSectionCollapsed('recent'));
    sessionList.appendChild(header);
    if (!recentCollapsed || (searching && recentSessionRows.length > 0)) {
      for (const r of recentSessionRows) sessionList.appendChild(r.el);
    }
  }

  // ========== Pinned section ==========
  // Pinned SESSIONS float to the very top (above all folders), then pinned project
  // folders — all under one collapsible "Pinned" header.
  const pinnedSessionRows = collectPinnedSessionRows(activeId);
  if (pinnedSessionRows.length > 0 || pinned.length > 0) {
    const pinnedCollapsed = collapsedSections.has('pinned');
    const header = document.createElement('div');
    header.className = 'nav-section-header' + (pinnedCollapsed ? ' collapsed' : '');
    const label = document.createElement('span');
    label.className = 'nav-section-label';
    const pinIcon = document.createElement('span');
    pinIcon.className = 'nav-section-icon';
    pinIcon.innerHTML = ICON.pin;
    const pinText = document.createElement('span');
    pinText.textContent = 'Pinned';
    label.appendChild(pinIcon);
    label.appendChild(pinText);
    header.appendChild(label);
    // Clicking the header toggles the whole section's collapsed state.
    header.addEventListener('click', () => toggleSectionCollapsed('pinned'));
    sessionList.appendChild(header);
    if (!pinnedCollapsed || (searching && (pinnedSessionRows.length > 0 || pinned.length > 0))) {
      for (const r of pinnedSessionRows) sessionList.appendChild(r.el);
      for (const p of pinned) renderProjectEntry(p, activeId);
    }
  }

  // ========== Projects section ==========
  const projectsCollapsed = collapsedSections.has('projects');
  const header = document.createElement('div');
  header.className = 'nav-section-header nav-section-projects' + (projectsCollapsed ? ' collapsed' : '');
  // Clicking the header (excluding its action buttons, which stopPropagation) toggles the section.
  header.addEventListener('click', () => toggleSectionCollapsed('projects'));
  const label = document.createElement('span');
  label.className = 'nav-section-label';
  const folderIcon = document.createElement('span');
  folderIcon.className = 'nav-section-icon';
  folderIcon.innerHTML = ICON.folder;
  const projectsText = document.createElement('span');
  projectsText.textContent = 'Projects';
  label.appendChild(folderIcon);
  label.appendChild(projectsText);

  const actions = document.createElement('span');
  actions.className = 'nav-section-actions';

  const collapseAllBtn = document.createElement('button');
  collapseAllBtn.className = 'nav-section-action';
  collapseAllBtn.innerHTML = ICON.collapse;
  collapseAllBtn.title = 'Collapse all';
  collapseAllBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    expandedProjects.clear();
    expandedAgentGroups.clear();
    searchCollapsedProjects.clear();
    saveExpandState();
    renderSessionList();
  });

  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'nav-section-action';
  refreshBtn.innerHTML = ICON.refresh;
  refreshBtn.title = 'Refresh projects';
  refreshBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    invalidateProjectOrder();   // explicit refresh → re-sort by fresh recency
    void refreshProjectsData();
  });

  const addBtn = document.createElement('button');
  addBtn.className = 'nav-section-action';
  addBtn.innerHTML = ICON.plus;
  addBtn.title = 'Add project';
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    showAddProjectMenu(e as MouseEvent);
  });

  actions.appendChild(collapseAllBtn);
  actions.appendChild(refreshBtn);
  actions.appendChild(addBtn);
  header.appendChild(label);
  header.appendChild(actions);
  sessionList.appendChild(header);

  if (!projectsCollapsed || (searching && rest.length > 0)) {
    if (rest.length === 0 && pinned.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'nav-project-empty';
      empty.textContent = projectSearchQuery ? 'No matching projects' : 'Add a project folder to get started';
      sessionList.appendChild(empty);
    } else {
      for (const p of rest) renderProjectEntry(p, activeId);
    }
  }

  // ========== Chat sessions (project-independent) ==========
  if (chatSessionTitles.size > 0) {
    const chatHeader = document.createElement('div');
    chatHeader.className = 'nav-section-header';
    const chatLabel = document.createElement('span');
    chatLabel.className = 'nav-section-label';
    chatLabel.textContent = '💬 Chat';
    chatHeader.appendChild(chatLabel);
    sessionList.appendChild(chatHeader);

    const sortedChatIds = Array.from(chatSessionTitles.keys()).sort((a, b) =>
      (chatSessionCreateTimes.get(b) || 0) - (chatSessionCreateTimes.get(a) || 0)
    );

    for (const id of sortedChatIds) {
      const title = chatSessionTitles.get(id)! || '';
      const item = document.createElement('div');
      item.className = 'nav-session' + (id === activeChatId ? ' active' : '');
      item.dataset.sessionId = id;
      item.dataset.sessionType = 'chat';

      const dot = document.createElement('span');
      dot.className = 'nav-session-dot';
      dot.style.backgroundColor = '#a78bfa';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'nav-session-title';
      titleSpan.textContent = title || 'New Chat';
      titleSpan.style.opacity = title ? '1' : '0.6';

      const timeSpan = document.createElement('span');
      timeSpan.className = 'nav-session-time';
      timeSpan.textContent = relativeTimeShort(chatSessionCreateTimes.get(id) || Date.now());

      const delBtn = makeSessionActionButton(ICON.x, 'Delete chat');
      delBtn.addEventListener('click', (e) => { e.stopPropagation(); void handleChatCloseClick(id); });

      item.appendChild(dot);
      item.appendChild(titleSpan);
      item.appendChild(timeSpan);
      item.appendChild(delBtn);
      item.addEventListener('click', () => { switchToTerminal(); switchToChat(id); });
      sessionList.appendChild(item);
    }
  }

  // ========== Closed chat sessions (resumable) ==========
  if (closedChatSessions.length > 0) {
    const header2 = document.createElement('div');
    header2.className = 'nav-section-header';
    const label2 = document.createElement('span');
    label2.className = 'nav-section-label';
    label2.textContent = `💬 Closed Chats (${closedChatSessions.length})`;

    const clearBtn = document.createElement('button');
    clearBtn.className = 'nav-section-action';
    clearBtn.textContent = '✕';
    clearBtn.title = 'Clear all';
    clearBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      closedChatSessions = await window.posse.closedChatClear();
      renderSessionList();
    });
    header2.appendChild(label2);
    header2.appendChild(clearBtn);
    sessionList.appendChild(header2);

    const sorted = [...closedChatSessions].sort((a, b) => b.closedAt - a.closedAt);
    for (const cs of sorted) {
      const item = document.createElement('div');
      item.className = 'nav-session nav-session-closed';

      const dot = document.createElement('span');
      dot.className = 'nav-session-dot';
      dot.style.backgroundColor = '#a78bfa';

      const titleSpan = document.createElement('span');
      titleSpan.className = 'nav-session-title';
      titleSpan.textContent = cs.title || 'New Chat';
      titleSpan.style.opacity = cs.title ? '1' : '0.6';

      const timeSpan = document.createElement('span');
      timeSpan.className = 'nav-session-time';
      timeSpan.textContent = relativeTimeShort(cs.closedAt);

      const resumeBtn = makeSessionActionButton(ICON.resume, 'Resume chat');
      resumeBtn.addEventListener('click', (e) => { e.stopPropagation(); restoreClosedChatSession(cs); });

      const delBtn = makeSessionActionButton(ICON.x, 'Delete record');
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        closedChatSessions = await window.posse.closedChatRemove(cs.id);
        renderSessionList();
      });

      item.appendChild(dot);
      item.appendChild(titleSpan);
      item.appendChild(timeSpan);
      item.appendChild(resumeBtn);
      item.appendChild(delBtn);
      item.addEventListener('click', () => { restoreClosedChatSession(cs); });
      sessionList.appendChild(item);
    }
  }

  // #115: prune the selection to what this pass actually rendered, then repaint the
  // selection bar. Anything filtered out of view is dropped from the selection, so a
  // batch delete can only ever act on sessions the user can see right now.
  for (const key of Array.from(selectedSessionKeys)) {
    if (!selectableTargets.has(key)) selectedSessionKeys.delete(key);
  }
  renderSessionSelectionUI();

  // Restore the pre-render scroll position (#45). Clamp happens automatically.
  sessionList.scrollTop = prevScroll;
}

// ========== Project / agent-picker menus ==========

function dismissNavMenus(): void {
  document.querySelectorAll('.nav-popup-menu').forEach(m => m.remove());
}

// Remap a project's recorded (old) cwd to a moved/renamed folder. Opens a native folder picker
// for the NEW location, stores the remap in the main process, then refreshes so historical
// sessions re-attach to the new folder and the dead old project disappears.
async function remapProjectPath(oldPath: string): Promise<void> {
  if (!oldPath) return;
  const newFolder = await window.posse.selectFolder(oldPath);
  if (!newFolder) return;
  if (normalizeCwd(newFolder) === normalizeCwd(oldPath)) return;
  const res = await window.posse.projectRemap(oldPath, newFolder);
  if (!res?.ok) {
    window.alert(`Remap failed: ${res?.error || 'unknown error'}`);
    return;
  }
  // Drop the old tracked-folder entry (its sessions now live under the new path) and ensure the
  // new folder is tracked + selected so it shows immediately.
  removeProject(oldPath);
  addProject(newFolder);
  selectProject(newFolder);
  await refreshProjectsData();
}

function showProjectMenu(e: MouseEvent, p: ProjectEntry): void {
  dismissNavMenus();
  const menu = document.createElement('div');
  menu.className = 'term-context-menu nav-popup-menu';
  const archivedOn = isShowArchived(normalizeCwd(p.path));
  const items: Array<{ label: string; action: () => void }> = [
    { label: 'New conversation', action: () => showAgentPicker(e, p.path) },
    { label: p.pinned ? 'Unpin' : 'Pin', action: () => togglePinProject(p.path) },
    { label: 'Rename', action: () => renameProject(p.path) },
    { label: 'Remap to a moved/renamed folder…', action: () => void remapProjectPath(p.path) },
    { label: archivedOn ? '✓ Show Archived' : 'Show Archived', action: () => setShowArchived(p.path, !archivedOn) },
    { label: 'Reveal in Finder', action: () => window.posse.openFolder(p.path) },
    { label: 'Remove project', action: () => removeProject(p.path) },
  ];
  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'term-context-item';
    el.textContent = it.label;
    el.addEventListener('click', () => { menu.remove(); it.action(); });
    menu.appendChild(el);
  }
  positionNavMenu(menu, e);
}

// Minimal inline toast: a transient confirmation banner pinned to the bottom of the sidebar.
// Used for "project added" / "already in list" feedback — no general notification system, just a
// short-lived div with a fade-in/fade-out transition that auto-removes after durationMs.
function showToast(message: string, durationMs = 2000): void {
  // Avoid stacking duplicates: clear any toast already on screen.
  document.querySelectorAll('.nav-toast').forEach(el => el.remove());
  const toast = document.createElement('div');
  toast.className = 'nav-toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  // Trigger fade-in on the next frame so the transition runs.
  requestAnimationFrame(() => toast.classList.add('nav-toast-visible'));
  window.setTimeout(() => {
    toast.classList.remove('nav-toast-visible');
    window.setTimeout(() => toast.remove(), 250);
  }, durationMs);
}

// "+" on the Projects header → dropdown to add a project.
// "Start from scratch" creates a brand-new GitHub repo via `gh repo create --clone`, then adds the
// local clone as a project. "Use an existing folder" opens the native folder picker and adds the
// chosen folder. Both add a folder to the persisted project list.
function showAddProjectMenu(e: MouseEvent): void {
  dismissNavMenus();
  const menu = document.createElement('div');
  menu.className = 'term-context-menu nav-popup-menu';
  const items: Array<{ label: string; action: () => Promise<void> }> = [
    {
      label: 'Start from scratch',
      action: async () => { await openCreateRepoDialog(); },
    },
    {
      label: 'Use an existing folder',
      action: async () => {
        const folder = await window.posse.selectFolder(currentCwd || undefined);
        if (!folder) return; // user cancelled the folder picker — silent
        const existing = !!findProject(folder);
        const name = folder.split('/').pop() || folder;
        addProject(folder);
        selectProject(folder);
        void refreshProjectsData();
        showToast(existing ? `Already in project list: ${name}` : `Project added: ${name}`);
        // Scroll the newly added/selected project row into view after the re-render settles.
        window.setTimeout(() => {
          const row = document.querySelector('.nav-project-row.selected') as HTMLElement | null;
          if (row) row.scrollIntoView({ block: 'nearest' });
        }, 100);
      },
    },
  ];
  for (const it of items) {
    const el = document.createElement('div');
    el.className = 'term-context-item';
    el.textContent = it.label;
    el.addEventListener('click', () => { menu.remove(); void it.action(); });
    menu.appendChild(el);
  }
  positionNavMenu(menu, e);
}

// "Start from scratch" → create a new GitHub repo (gh repo create --clone) and add the clone as a
// project. Fields: name, visibility (private default), parent folder to clone into.
function openCreateRepoDialog(): Promise<void> {
  return new Promise((resolve) => {
    let parentDir = currentCwd || '';
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Create New GitHub Repo</h3>
      <div class="preset-form">
        <div class="preset-form-field">
          <label>Repository name</label>
          <input type="text" id="repo-name-input" placeholder="e.g. my-new-app" />
        </div>
        <div class="preset-form-field">
          <label>Visibility</label>
          <div class="segmented" id="repo-visibility">
            <button type="button" class="segmented-btn active" data-value="private">Private</button>
            <button type="button" class="segmented-btn" data-value="public">Public</button>
          </div>
        </div>
        <div class="preset-form-field">
          <label>Clone into</label>
          <div class="field-row">
            <span id="repo-parent-path" class="field-path"></span>
            <button class="btn-secondary" id="repo-choose-folder" type="button">Choose…</button>
          </div>
        </div>
        <div class="form-error" id="repo-create-error" hidden></div>
      </div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" style="background:var(--accent)">Create</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const nameInput = dialog.querySelector('#repo-name-input') as HTMLInputElement;
    const parentPathEl = dialog.querySelector('#repo-parent-path') as HTMLElement;
    const chooseBtn = dialog.querySelector('#repo-choose-folder') as HTMLButtonElement;
    const errorEl = dialog.querySelector('#repo-create-error') as HTMLElement;
    const visibilityGroup = dialog.querySelector('#repo-visibility') as HTMLElement;
    const createBtn = dialog.querySelector('.btn-close-confirm') as HTMLButtonElement;
    nameInput.focus();

    let visibility: 'private' | 'public' = 'private';
    visibilityGroup.querySelectorAll<HTMLButtonElement>('.segmented-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        visibility = (btn.dataset.value as 'private' | 'public') || 'private';
        visibilityGroup.querySelectorAll('.segmented-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    const showError = (msg: string) => {
      errorEl.textContent = msg;
      if (msg) errorEl.removeAttribute('hidden');
      else errorEl.setAttribute('hidden', '');
    };

    const renderParent = () => { parentPathEl.textContent = parentDir || '(choose a folder)'; };
    renderParent();

    const cleanup = () => { overlay.remove(); resolve(); };

    chooseBtn.addEventListener('click', () => {
      void (async () => {
        const folder = await window.posse.selectFolder(parentDir || undefined);
        if (folder) { parentDir = folder; renderParent(); }
      })();
    });

    const onCreate = async () => {
      const name = nameInput.value.trim();
      if (!name) { nameInput.style.borderColor = 'var(--danger)'; return; }
      if (!parentDir) { showError('Choose a folder to clone into'); return; }
      createBtn.disabled = true;
      createBtn.textContent = 'Creating repo…';
      showError('');
      const res = await window.posse.projectCreateGithubRepo({ name, visibility, parentDir });
      if (!res.ok || !res.path) {
        showError(res.error || 'Failed to create repository');
        createBtn.disabled = false;
        createBtn.textContent = 'Create';
        return;
      }
      const repoPath = res.path;
      cleanup();
      addProject(repoPath);
      selectProject(repoPath);
      void refreshProjectsData();
    };

    dialog.querySelector('.confirm-buttons .btn-cancel')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (ev) => { if (ev.target === overlay) cleanup(); });
    createBtn.addEventListener('click', () => { void onCreate(); });
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Enter') { void onCreate(); }
      if (ev.key === 'Escape') cleanup();
    };
    nameInput.addEventListener('keydown', onKey);
  });
}

// Build the agent option list (built-ins + custom presets) for the new-conversation picker
function getAgentPickerOptions(): Array<{ label: string; command: string }> {
  const opts: Array<{ label: string; command: string }> = [
    { label: 'Claude Code', command: 'claude --dangerously-skip-permissions' },
    { label: 'Codex', command: 'codex -c sandbox_mode="danger-full-access" -c approval="never" -c network="enabled"' },
    { label: 'Copilot', command: 'copilot --allow-all --autopilot' },
    { label: 'Devin', command: 'devin --permission-mode dangerous' },
    { label: 'Kiro', command: 'kiro-cli chat --trust-all-tools' },
  ];
  for (const cp of getCustomPresets()) {
    const command = cp.autoFlag ? `${cp.command} ${cp.autoFlag}` : cp.command;
    const label = cp.autoFlag ? `${cp.name} (auto)` : cp.name;
    opts.push({ label, command });
  }
  opts.push({ label: 'Empty Terminal', command: '' });
  return opts;
}

function showAgentPicker(e: MouseEvent, projPath: string): void {
  dismissNavMenus();
  const menu = document.createElement('div');
  menu.className = 'term-context-menu nav-popup-menu';
  for (const opt of getAgentPickerOptions()) {
    const el = document.createElement('div');
    el.className = 'term-context-item';
    el.textContent = opt.label;
    el.addEventListener('click', () => {
      menu.remove();
      void createSessionInProject(projPath, opt.command);
    });
    menu.appendChild(el);
  }
  positionNavMenu(menu, e);
}

function positionNavMenu(menu: HTMLElement, e: MouseEvent): void {
  menu.style.left = `${e.clientX}px`;
  menu.style.top = `${e.clientY}px`;
  document.body.appendChild(menu);
  const dismiss = (ev: Event) => {
    if (!menu.contains(ev.target as Node)) { menu.remove(); document.removeEventListener('mousedown', dismiss); }
  };
  setTimeout(() => document.addEventListener('mousedown', dismiss), 0);
}

// Create a new terminal in a project's cwd with the given preset command (mirrors createSession bookkeeping)
async function createSessionInProject(cwd: string, presetCommand: string): Promise<void> {
  if (!cwd) return;
  addRecentCwd(cwd);

  // Check if this agent supports ACP (structured session view) and the user hasn't disabled it
  const isAcp = useAcpForEligibleAgents && await window.posse.acpCheck(presetCommand);

  if (isAcp) {
    // Create an ACP session instead of a PTY session
    const acpId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // Derive a display name from the preset command (e.g. "claude" → "Claude")
    const lower = presetCommand.toLowerCase();
    let agentLabel = presetCommand;
    if (lower.includes('claude')) agentLabel = 'Claude';
    else if (lower.includes('codex')) agentLabel = 'Codex';
    else if (lower.includes('copilot')) agentLabel = 'Copilot';
    else if (lower.includes('kiro')) agentLabel = 'Kiro';
    else if (lower.includes('opencode')) agentLabel = 'OpenCode';
    // Check for auto/bypass flags
    if (lower.includes('dangerously-skip') || lower.includes('full-auto') || lower.includes('allow-all') || lower.includes('trust-all')) {
      agentLabel += ' (auto)';
    }
    acpSessionIds.add(acpId);
    acpPresetCommands.set(acpId, presetCommand);
    sessionDisplayNames.set(acpId, agentLabel);
    sessionTitles.set(acpId, `${agentLabel} — ${cwd.split('/').pop()}`);
    sessionCwds.set(acpId, cwd);
    sessionCreateTimes.set(acpId, Date.now());
    sessionUpdateTimes.set(acpId, Date.now());

    // Create the ACP session view
    const view = new AcpSessionView(acpId, agentLabel, cwd, conversationPreferences, openSessionLink);
    acpViews.set(acpId, view);
    acpContent.appendChild(view.getElement());

    // Start the ACP agent process
    window.posse.acpCreate(acpId, presetCommand, cwd, undefined).then((info) => {
      if (info.sessionId) {
        sessionResumeId.set(acpId, info.sessionId);
        sessionAgentId.set(acpId, info.sessionId);
        durableAcpSessionIds.add(acpId);
        persistActiveAcpSession(acpId);
      }
      view.handleStatus(info);
    }).catch((err) => {
      view.handleStatus({ status: 'error', errorMessage: err instanceof Error ? err.message : String(err) });
    });

    // Switch to the ACP view
    switchToAcp(acpId);

    // Update sidebar. #90: do NOT reset the agent filter to 'all' when opening an EXISTING
    // session — switch the tab to that session's family instead (keeps the filter useful and
    // the session visible); leave the tab untouched when the family can't be derived.
    const loadedFamily = agentFamilyFromDisplayName(sessionDisplayNames.get(acpId) || '');
    if (loadedFamily && loadedFamily !== 'Terminal' && loadedFamily !== activeAgentTab) setActiveAgentTab(loadedFamily);
    if (!findProject(cwd)) {
      projects.push({ path: cwd, pinned: false, addedAt: Date.now() });
      saveProjects();
    }
    setProjectExpanded(normalizeCwd(cwd), true);
    selectedProjectPath = cwd;

    updateEmptyState();
    renderSessionList();
    updateSessionTitleBar();
    void renderFileTree();
    return;
  }

  // PTY fallback (existing path)
  const themeId = resolveThemeId(currentThemeId, cwd);
  const result = await window.posse.createPty(cwd, presetCommand, themeId, undefined, useSubscriptionFlag());
  ptyPresetCommands.set(result.id, presetCommand);
  const now = Date.now();
  attachPtySession(result, now);

  // Custom preset: override the backend fallback with the user-defined name
  const customPreset = getCustomPresets().find(p =>
    presetCommand === p.command || (p.autoFlag && presetCommand === p.command + ' ' + p.autoFlag)
  );
  if (customPreset) {
    const isAuto = customPreset.autoFlag && presetCommand === customPreset.command + ' ' + customPreset.autoFlag;
    sessionDisplayNames.set(result.id, isAuto ? customPreset.name + ' auto' : customPreset.name);
  }

  // The user just picked an agent — switch the sidebar's agent tab to that family so the new
  // session is visible. Without this, a non-matching active tab (e.g. 'Claude' when picking
  // Devin) filters the whole project out via projectVisibleUnderTab and the new session never
  // appears (#61). Fall back to 'all' if the family can't be derived or is a bare 'Terminal'.
  const newFamily = agentFamilyFromDisplayName(sessionDisplayNames.get(result.id) || '');
  if (newFamily && newFamily !== 'Terminal' && newFamily !== activeAgentTab) {
    setActiveAgentTab(newFamily);
  } else if ((!newFamily || newFamily === 'Terminal') && activeAgentTab !== 'all') {
    setActiveAgentTab('all');
  }

  // Ensure the project is registered, selected & expanded so the new session is visible
  if (!findProject(cwd)) {
    projects.push({ path: cwd, pinned: false, addedAt: now });
    saveProjects();
  }
  setProjectExpanded(normalizeCwd(cwd), true);
  selectedProjectPath = cwd;

  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  setTimeout(() => {
    const dims = termManager.getActiveDimensions();
    if (dims) window.posse.resizePty(result.id, dims.cols, dims.rows);
  }, 100);
  // A fresh agent run writes its on-disk session file shortly after spawn; the daemon resolves the
  // uuid asynchronously. Re-sync the live -> agent-id map a few seconds later so the new live session
  // dedups against its own (now-discoverable) history row instead of showing twice.
  setTimeout(() => { void refreshProjectsData(); }, 7000);
}


// ========== Core operations ==========

function attachPtySession(info: PtySessionInfo, createdAt: number, replayRawBuffer = false): void {
  sessionTitles.set(info.id, info.title);
  sessionThemes.set(info.id, info.themeId);
  statusDbg('time-bump', info.id, 'cause=attach');
  // Sort time = real last-activity when the backend reports it (restored sessions), else createdAt.
  // Without this, restoreDaemonSessions passes createdAt=now() for ALL restored sessions, so every
  // Active row sorted to the top showing "now". sessionCreateTimes stays createdAt (true create order).
  sessionUpdateTimes.set(info.id, info.lastActivityMs ?? createdAt);
  sessionCreateTimes.set(info.id, createdAt);
  sessionCwds.set(info.id, info.cwd);
  sessionDisplayNames.set(info.id, info.displayName);
  if (info.provider) sessionProviders.set(info.id, info.provider);
  const attachUuid = info.agentSessionId || info.resumeId;
  if (attachUuid) {
    sessionAgentId.set(info.id, attachUuid);
    sessionResumeId.set(info.id, attachUuid);
  }
  // Record when this session was (re)attached so onPtyData can treat the immediate rawBuffer replay
  // burst as cosmetic (historical scrollback must not flip busy/unread or bump the sort time).
  sessionLastAttachAt.set(info.id, Date.now());
  termManager.create(info.id, info.themeId, info.cwd, (data) => { writePtyWithInputTracking(info.id, data); });
  if (replayRawBuffer && info.rawBuffer) {
    writeTerminalOutput(info.id, info.rawBuffer);
  }
  // A live/restored session may be the only reference to this checkout.
  void refreshProjectsData();
}

function mountLoadedAcpSessionView(
  acpId: string,
  agentLabel: string,
  cwd: string,
  presetCommand: string,
  acpSessionId: string,
): AcpSessionView {
  const retry = (): void => {
    mountLoadedAcpSessionView(acpId, agentLabel, cwd, presetCommand, acpSessionId);
  };
  const view = new AcpSessionView(
    acpId,
    agentLabel,
    cwd,
    conversationPreferences,
    openSessionLink,
    retry,
  );
  const previous = acpViews.get(acpId);
  if (previous) {
    const previousElement = previous.getElement();
    view.getElement().style.display = previousElement.style.display;
    // #113: swap the element in BEFORE destroying the old view. destroy() calls
    // container.remove(), which detaches previousElement — a replaceWith() after that
    // is a silent no-op and the retried view never enters the DOM (blank stuck panel).
    previousElement.replaceWith(view.getElement());
    previous.destroy();
    // Fallback: if the old element was already detached, replaceWith did nothing.
    if (!view.getElement().parentNode) acpContent.appendChild(view.getElement());
  } else {
    acpContent.appendChild(view.getElement());
  }
  acpViews.set(acpId, view);
  view.handleStatus({ status: 'initializing', startupPhase: 'loading-session' });
  // ACP status can reach the renderer before acpLoad resolves. Hold the ready/idle transition
  // until the ordered replay has been painted so the composer cannot accept a prompt early.
  view.beginReplayHistory();

  void window.posse.acpLoad(acpId, presetCommand, cwd, acpSessionId, undefined).then(async (info) => {
    if (acpViews.get(acpId) !== view) return;
    // Drain the complete ordered load stream before painting it. The view buffers live updates
    // while this happens, so replay remains ordered without losing notifications that arrive
    // after the main process switches the manager to live delivery.

    const replayUpdates = [...(info.replayUpdates || [])];
    while (acpViews.get(acpId) === view) {
      const pending = await window.posse.acpDrainReplay(acpId);
      if (pending.length === 0) break;
      replayUpdates.push(...pending);
    }
    view.restoreMissingUserPrompts(acpSessionId, replayUpdates);
    await view.replayUpdates(replayUpdates);
    if (acpViews.get(acpId) === view) view.handleStatus(info);
  }).catch((error) => {
    if (acpViews.get(acpId) !== view) return;
    view.finishReplayHistory();
    const raw = error instanceof Error ? error.message : String(error);

    // Session expired / deleted on the agent side — unrecoverable, remove silently.
    const isGone = /Resource not found|session.*not found|session.*expired|session.*deleted/i.test(raw);
    if (isGone) {
      removeLiveSessionFromRenderer(acpId);
      return;
    }

    // Claude can reject a resumed history after the adapter rebuilds its upstream API
    // request. Retrying the same persisted history cannot repair malformed JSON or a
    // request that has grown beyond the provider's limit, so tell the user how to recover.
    const isInvalidHistoryRequest = /request body is not valid JSON|invalid (?:escaped character|json)|request (?:body )?(?:too large|exceeds? (?:the )?(?:maximum )?(?:allowed )?size)|payload too large|maximum context length/i.test(raw);
    if (isInvalidHistoryRequest) {
      view.handleStatus({
        status: 'error',
        errorMessage: 'This session history cannot be sent to the agent (the request is malformed or too large). Start a new conversation; the recent session was kept for reference.',
      });
      return;
    }

    // Adapter-internal errors (bugs in the agent's ACP process) — the session MAY recover
    // on retry (e.g. after agent restarts), so keep it but show a clear message.
    const isAdapterInternal = /is not a function|is not defined|Cannot read propert|unexpected token/i.test(raw);
    const message = isAdapterInternal
      ? `Session failed to load (agent internal error). Close and reopen it, or start a new conversation.`
      : raw;
    view.handleStatus({ status: 'error', errorMessage: message });
  });
  return view;
}

// Resume a session via ACP session/load instead of PTY --resume.
// Returns true if the ACP path was taken, false to fall back to PTY.
async function tryResumeViaAcp(
  cwd: string,
  presetCommand: string,
  acpSessionId: string,
  displayName: string,
  title?: string,
  restore?: { activate?: boolean; createdAt?: number; updatedAt?: number },
): Promise<boolean> {
  // Only local connections support ACP
  if (activeConnectionIsRemote) return false;
  // Respect the user's ACP/PTY preference — when disabled, never resume via ACP
  if (!useAcpForEligibleAgents) return false;
  // Check if the preset command is ACP-eligible
  const isAcp = await window.posse.acpCheck(presetCommand);
  if (!isAcp) return false;

  const acpId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  // Derive agent label
  const lower = presetCommand.toLowerCase();
  let agentLabel = displayName || presetCommand;
  if (lower.includes('claude')) agentLabel = 'Claude';
  else if (lower.includes('codex')) agentLabel = 'Codex';
  else if (lower.includes('copilot')) agentLabel = 'Copilot';
  else if (lower.includes('kiro')) agentLabel = 'Kiro';
  else if (lower.includes('opencode')) agentLabel = 'OpenCode';

  acpSessionIds.add(acpId);
  acpPresetCommands.set(acpId, presetCommand);
  sessionDisplayNames.set(acpId, agentLabel);
  sessionTitles.set(acpId, title || `${agentLabel} — ${(cwd || '').split('/').pop()}`);
  sessionCwds.set(acpId, cwd);
  sessionCreateTimes.set(acpId, restore?.createdAt || Date.now());
  sessionUpdateTimes.set(acpId, restore?.updatedAt || Date.now());
  sessionResumeId.set(acpId, acpSessionId);
  sessionAgentId.set(acpId, acpSessionId);
  durableAcpSessionIds.add(acpId);

  const view = mountLoadedAcpSessionView(acpId, agentLabel, cwd, presetCommand, acpSessionId);

  if (restore?.activate !== false) {
    switchToAcp(acpId);
    saveAcpForeground(acpId);
  } else {
    view.getElement().style.display = 'none';
    persistActiveAcpSession(acpId);
  }

  // Update sidebar. #90: same rule as the load path above — resuming an existing session
  // must not reset the agent filter; follow the session's family instead.
  const resumedFamily = agentFamilyFromDisplayName(sessionDisplayNames.get(acpId) || '');
  if (resumedFamily && resumedFamily !== 'Terminal' && resumedFamily !== activeAgentTab) setActiveAgentTab(resumedFamily);
  if (cwd) { selectedProjectPath = cwd; setProjectExpanded(canonicalProjectKey(cwd), true); }

  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  return true;
}

// Extract the agent + session id from a captured resume command, so we can
// verify the on-disk session exists before resuming.
function parseResumeCommand(cmd: string): { agent: string; id: string } | null {
  const c = String(cmd || '').trim();
  let m: RegExpMatchArray | null;
  if ((m = c.match(/\bclaude\b.*?--resume\s+(\S+)/))) return { agent: 'claude', id: m[1] };
  if ((m = c.match(/\bcodex\b\s+resume\s+(\S+)/))) return { agent: 'codex', id: m[1] };
  if ((m = c.match(/\bcopilot\b.*?--resume\s+(\S+)/))) return { agent: 'copilot', id: m[1] };
  if ((m = c.match(/\bkiro-cli\b.*?--resume-id\s+(\S+)/))) return { agent: 'kiro', id: m[1] };
  // Devin: "devin -r <id>" / "devin --resume <id>"
  if ((m = c.match(/\bdevin\b(?:\s+(?:-r|--resume))\s+([\w-]+)/))) return { agent: 'devin', id: m[1] };
  return null;
}

// Brief, non-blocking inline notice (bottom-center). Auto-dismisses; used for
// fail-safe events like "this session no longer exists, removed from the list".
let staleToastEl: HTMLDivElement | null = null;
let staleToastTimer: number | null = null;
function showBriefNotice(message: string): void {
  if (!staleToastEl) {
    staleToastEl = document.createElement('div');
    staleToastEl.style.cssText =
      'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);' +
      'max-width:80vw;padding:8px 14px;border-radius:8px;z-index:99999;' +
      'background:rgba(30,30,30,0.92);color:#eee;font-size:13px;' +
      'box-shadow:0 4px 16px rgba(0,0,0,0.4);pointer-events:none;' +
      'transition:opacity 0.2s;opacity:0;';
    document.body.appendChild(staleToastEl);
  }
  staleToastEl.textContent = message;
  staleToastEl.style.opacity = '1';
  if (staleToastTimer !== null) clearTimeout(staleToastTimer);
  staleToastTimer = window.setTimeout(() => {
    if (staleToastEl) staleToastEl.style.opacity = '0';
  }, 3200);
}

// Returns true if the session is resumable in cwd, OR if it can't be verified
// (fail-open). Only returns false when the agent confirms the session is absent.
async function verifyResumableSession(agent: string, cwd: string, sessionId: string): Promise<boolean> {
  try {
    const res = await window.posse.verifyResumable(agent, cwd, sessionId);
    return res.exists !== false;
  } catch {
    return true;
  }
}

// Resume a closed session
// A title is "meaningful" (worth locking on the daemon) when it is a real, user-recognizable
// label — not empty, not a generic placeholder, and not Claude's replayed "Caveat:" preamble
// (which the daemon's title-ai would otherwise pick up from the resumed buffer).
function isMeaningfulTitle(t: string | undefined | null): boolean {
  if (!t) return false;
  const trimmed = t.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('Caveat:')) return false;
  // A bare session UUID is a fallback id (history/closed rows use the uuid as title when no real
  // label exists), not a real, user-recognizable label — never lock it on the daemon.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return false;
  const placeholders = new Set(['New session', 'New conversation', 'Terminal']);
  return !placeholders.has(trimmed);
}

// Find a live PTY already bound to this agent-session uuid (checks both maps;
// resumed sessions land in sessionResumeId via resumeId fallback). Returns ptyId or null.
function findLivePtyForUuid(uuid: string): string | null {
  if (!uuid) return null;
  for (const [ptyId, agentId] of sessionAgentId) {
    if (agentId === uuid && sessionTitles.has(ptyId)) return ptyId;
  }
  for (const [ptyId, rid] of sessionResumeId) {
    if (rid === uuid && sessionTitles.has(ptyId)) return ptyId;
  }
  return null;
}

async function restoreClosedSession(cs: ClosedSessionInfo): Promise<void> {
  // If this agent conversation is already open as a live PTY, just focus it — never spawn a duplicate.
  if (cs.resumeId) {
    const existing = findLivePtyForUuid(cs.resumeId);
    if (existing) { switchSession(existing); return; }
    // A prior click on this same row is still restoring (createPty hasn't resolved yet,
    // so sessionResumeId isn't set). Await it instead of spawning a second agent process —
    // the agent's own session lock would otherwise reject the duplicate ("already open
    // in another process"), e.g. Devin/`devin -r <name>` sqlite session_locks.
    const inflight = restoreInFlight.get(cs.resumeId);
    if (inflight) {
      const liveId = await inflight;
      if (liveId) switchSession(liveId);
      return;
    }
  }

  const cwd = cs.cwd || sessionCwds.get(termManager.getActiveId() || '') || '';
  const themeId = resolveThemeId(currentThemeId, cwd);

  // Decide between a true resume vs a fresh re-open in the original folder.
  let command: string;
  const hasResume = Boolean(cs.resumeId || cs.resumeCommand);

  // Try ACP session/load for ACP-eligible agents with a resume id
  if (hasResume && cs.resumeId && cs.presetCommand) {
    const presetForAcp = cs.presetCommand;
    const resumedViaAcp = await tryResumeViaAcp(cwd, presetForAcp, cs.resumeId, cs.displayName, cs.title);
    if (resumedViaAcp) {
      // Remove from the closed list — ACP took over
      try { closedSessions = await window.posse.closedSessionsRemove(cs.id); } catch { /* ignore */ }
      renderSessionList();
      return;
    }
    // ACP not available (remote or not eligible) — fall through to PTY
  }

  if (hasResume) {
    // Prefer the full resume command captured from terminal output, fall back to building one
    command = cs.resumeCommand
      || (cs.presetCommand
        ? `${cs.presetCommand} --resume ${cs.resumeId}`
        : `claude --resume ${cs.resumeId}`);

    // Validate the session still exists in this cwd before resuming, else warn
    // instead of silently spawning a fresh empty session.
    const parsed = parseResumeCommand(command);
    if (parsed && !(await verifyResumableSession(parsed.agent, cwd, parsed.id))) {
      // Definitive not-found: the backing conversation no longer exists. Drop the
      // dead row from the closed list + store instead of leaving it around.
      console.warn(`[posse] Closed session ${cs.id} (resume ${parsed.id}) no longer exists in ${cwd}; removing row.`);
      try { closedSessions = await window.posse.closedSessionsRemove(cs.id); } catch { /* ignore */ }
      renderSessionList();
      showBriefNotice('Session no longer exists — removed from the list.');
      return;
    }
  } else {
    // No resume id: re-open a fresh terminal in the original folder running the
    // original command (or a plain shell when no preset was recorded).
    command = cs.presetCommand || '';
  }

  // Guard the async spawn so concurrent clicks on the same row await the first restore
  // instead of each spawning its own agent process. Resolves to the live ptyId (or null
  // if the restore aborted, e.g. session-not-found above) so waiters can focus it.
  const resumeKey = cs.resumeId || cs.id;
  const done = (async (): Promise<string | null> => {
  const result = await window.posse.createPty(cwd, command, themeId, undefined, useSubscriptionFlag());
  ptyPresetCommands.set(result.id, command);
  const now = Date.now();
  // Pick a displayName that always carries the agent name so the rail shows the agent immediately,
  // before runtime provider detection: prefer the captured displayName, else the spawned command's
  // displayName, else the resume/preset command (which contains 'claude'/'codex'/...).
  const restoredDisplayName =
    cs.displayName || result.displayName || command || cs.resumeCommand || cs.presetCommand || '';
  attachPtySession({ ...result, title: isMeaningfulTitle(cs.title) ? cs.title : result.title, displayName: restoredDisplayName }, now);
  // Record the correlation so a future click on this same conversation dedups to this live PTY.
  if (cs.resumeId) { sessionAgentId.set(result.id, cs.resumeId); sessionResumeId.set(result.id, cs.resumeId); }
  // For a true resume, lock the known-good title on the daemon so its title-ai cannot
  // overwrite it from the replayed buffer (which starts with Claude's "Caveat:" preamble).
  if (cs.resumeId && isMeaningfulTitle(cs.title)) {
    window.posse.renamePty(result.id, cs.title);
  }
  if (cwd) { selectedProjectPath = cwd; setProjectExpanded(canonicalProjectKey(cwd), true); }

  // Remove from the closed list
  closedSessions = await window.posse.closedSessionsRemove(cs.id);

  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  setTimeout(() => {
    const dims = termManager.getActiveDimensions();
    if (dims) window.posse.resizePty(result.id, dims.cols, dims.rows);
  }, 100);
  return result.id;
  })();
  restoreInFlight.set(resumeKey, done);
  try {
    await done;
  } finally {
    // Clear only if this promise is still the guard (a later, valid second restore
    // after the first settled should be allowed to run fresh).
    if (restoreInFlight.get(resumeKey) === done) restoreInFlight.delete(resumeKey);
  }
}

// Load the native Claude Code session history for the currently opened directory
async function loadClaudeHistory(cwd: string): Promise<void> {
  if (!cwd) {
    claudeHistorySessions = [];
    claudeHistoryCwd = '';
    renderSessionList();
    return;
  }
  try {
    const list = await window.posse.claudeSessionsList(cwd);
    claudeHistorySessions = list;
    claudeHistoryCwd = cwd;
  } catch {
    claudeHistorySessions = [];
    claudeHistoryCwd = cwd;
  }
  renderSessionList();
}

// One-click resume of a native agent history session (Claude / Codex)
async function resumeAgentSession(s: ClaudeHistorySession): Promise<void> {
  // If this on-disk session is already open as a live PTY, just focus it — never spawn a duplicate.
  const existing = findLivePtyForUuid(s.id);
  if (existing) { switchSession(existing); return; }
  // A prior click on this same history row is still restoring (createPty hasn't resolved,
  // so sessionResumeId isn't set yet). Await it instead of spawning a second agent process —
  // same race as restoreClosedSession; Devin/`devin -r` rejects duplicate session_locks.
  const inflight = restoreInFlight.get(s.id);
  if (inflight) {
    const liveId = await inflight;
    if (liveId) switchSession(liveId);
    return;
  }

  // Validate the on-disk session exists in this cwd before resuming, else warn
  // instead of silently launching a fresh empty session.
  // Prefer the true backend agent (storeAgent) when available — ClaudeHistorySession.agent
  // is narrowed to claude/codex, but kiro/copilot/devin flow through storeAgent.
  const verifyAgent = s.storeAgent || s.agent;
  if (!(await verifyResumableSession(verifyAgent, s.cwd, s.id))) {
    // Definitive not-found: drop this id from the history cache so the dead row
    // disappears instead of being clickable into a failing resume.
    console.warn(`[posse] History session ${s.id} no longer exists in ${s.cwd}; removing row.`);
    claudeHistorySessions = claudeHistorySessions.filter(h => h.id !== s.id);
    removedHistoryKeys.add(conversationKey(s.id));
    renderSessionList();
    showBriefNotice('Session no longer exists — removed from the list.');
    return;
  }

  // Try ACP session/load for ACP-eligible agents
  // Extract the preset command from the resume command (strip --resume <id>)
  const presetFromResume = s.resumeCommand
    ? s.resumeCommand.replace(/\s+--resume\s+\S+/, '').replace(/\s+resume\s+\S+/, '').replace(/\s+--resume-id\s+\S+/, '').trim()
    : '';
  if (presetFromResume) {
    const resumedViaAcp = await tryResumeViaAcp(s.cwd, presetFromResume, s.id, s.title || s.agent, s.title);
    if (resumedViaAcp) return;
  }

  const themeId = resolveThemeId(currentThemeId, s.cwd);
  const resumeKey = s.id;
  const done = (async (): Promise<string | null> => {
  const result = await window.posse.createPty(s.cwd, s.resumeCommand, themeId, undefined, useSubscriptionFlag());
  ptyPresetCommands.set(result.id, presetFromResume || s.resumeCommand);
  const now = Date.now();
  // Ensure the rail shows the agent immediately: fall back to the resume command (contains the agent
  // name) / s.agent if the spawned displayName is missing, before runtime provider detection.
  const resumedDisplayName = result.displayName || s.resumeCommand || s.agent || '';
  attachPtySession({ ...result, title: isMeaningfulTitle(s.title) ? s.title : result.title, displayName: resumedDisplayName }, now);
  // Record the correlation immediately (we launched via a resume command for s.id) so a second
  // click focuses this session and the history row dedups right away.
  sessionAgentId.set(result.id, s.id);
  sessionResumeId.set(result.id, s.id);
  // Lock the known-good history title on the daemon so its title-ai cannot overwrite it from
  // the replayed buffer (which starts with Claude's "Caveat:" preamble).
  if (isMeaningfulTitle(s.title)) {
    window.posse.renamePty(result.id, s.title);
  }
  if (s.cwd) { selectedProjectPath = s.cwd; setProjectExpanded(canonicalProjectKey(s.cwd), true); }

  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  setTimeout(() => {
    const dims = termManager.getActiveDimensions();
    if (dims) window.posse.resizePty(result.id, dims.cols, dims.rows);
  }, 100);
  return result.id;
  })();
  restoreInFlight.set(resumeKey, done);
  try {
    await done;
  } finally {
    if (restoreInFlight.get(resumeKey) === done) restoreInFlight.delete(resumeKey);
  }
}

// Resume a closed chat session
async function restoreClosedChatSession(cs: ClosedChatSessionInfo): Promise<void> {
  try {
    const result = await window.posse.chatRestore(cs.id);
    if (!result) return;
    const now = Date.now();
    chatSessionTitles.set(result.id, result.title);
    chatSessionCreateTimes.set(result.id, now);
    // Remove from the closed list
    closedChatSessions = await window.posse.closedChatRemove(cs.id);
    switchToTerminal();
    switchToChat(result.id);
    renderSessionList();
  } catch (e) {
    console.error('Failed to resume chat session:', e);
  }
}

async function createSession(): Promise<boolean> {
  if (!currentCwd) {
    await browseCwd();
    if (!currentCwd) {
      newSessionCreateBtn.textContent = 'Please select a working directory';
      setTimeout(() => { newSessionCreateBtn.textContent = 'Create Terminal'; }, 1500);
      return false;
    }
  }

  addRecentCwd(currentCwd);
  const preset = presetSelect.value;
  lastPreset = preset;
  localStorage.setItem('posse_preset', preset);
  await createSessionInProject(currentCwd, preset);
  return true;
}

function switchSession(id: string): void {
  // If this is an ACP session, switch to the ACP view
  if (acpSessionIds.has(id)) {
    switchToAcp(id);
    statusDbg('switchSession', id, 'acp');
    const sessCwd = sessionCwds.get(id);
    if (sessCwd) { selectedProjectPath = sessCwd; void fetchDirty(sessCwd); }
    sessionUnread.delete(id);
    sessionWaiting.delete(id);
    renderSessionList();
    updateSessionTitleBar();
    void renderFileTree();
    renderFileStatusbar();
    notifySelectedSessionToMain();
    return;
  }

  statusDbg('switchSession', id, `from=${termManager.getActiveId()?.slice(0, 6) || '-'}`);
  // Ensure we switch back from the chat/ACP view to the terminal view
  switchToTerminal();

  // Switching TO a session activates + refits its terminal, which makes the agent emit a
  // full-screen SIGWINCH repaint even when cols/rows are unchanged. Mark the resize up front
  // so that repaint is treated as cosmetic in onPtyData (no busy/unread/timestamp bump).
  sessionLastResizeAt.set(id, Date.now());

  const prev = termManager.getActiveId();
  termManager.switchTo(id);

  // Follow the session's project: align the selected project so the RIGHT file panel + highlight
  // track the terminal the user just switched to.
  const sessCwd = sessionCwds.get(id);
  if (sessCwd) { selectedProjectPath = sessCwd; void fetchDirty(sessCwd); }

  // User switched to this session → clear the "unread" (green) + "waiting" (red) indicators
  // (you're now looking at it). Do NOT clear "busy" (orange): a session you switch to may still
  // be actively working — orange must persist while the agent works; viewing it doesn't stop the
  // work. Clearing busy here made clicking a working session flash grey, then re-orange a second
  // later once the next spinner frame arrived. Busy clears on its own when the agent finishes
  // (prompt detected) or via the idle-timeout once the working indicator is gone.
  statusDbg('unread-clear', id, 'cause=switchSession');
  const hadUnread = sessionUnread.delete(id);
  const hadWaiting = sessionWaiting.delete(id);
  // Only re-render the list when switching to a different session, to avoid rebuilding the DOM and breaking dblclick
  if (prev !== id || hadUnread || hadWaiting) renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  renderFileStatusbar();
  const dims = termManager.getActiveDimensions();
  if (dims) window.posse.resizePty(id, dims.cols, dims.rows);
  notifySelectedSessionToMain();
}

// Show confirmation when clicking ×
async function handleCloseClick(id: string): Promise<void> {
  const title = sessionTitles.get(id) || 'Terminal';
  const action = await showConfirmDialog(title);
  if (action === 'cancel') return;
  if (acpSessionIds.has(id)) clearSavedAcpForeground();
  destroySession(id);
}

// Confirm-free terminate + permanent delete of a LIVE session (PTY or ACP).
// Shared by the row's delete button and the sidebar batch delete (#115): a running
// session is always stopped safely through the backend before its store entry goes.
async function deleteLiveSessionNow(id: string): Promise<{ ok: boolean; error?: string }> {
  const pinKey = liveSessionPinKey(id);
  const nativeSessionId = sessionResumeId.get(id) || sessionAgentId.get(id) || '';
  try {
    const result = acpSessionIds.has(id)
      ? await window.posse.acpDelete(id)
      : await window.posse.deletePty(id);
    if (result.terminated) {
      removePinnedSession(pinKey);
      if (nativeSessionId) removedHistoryKeys.add(conversationKey(nativeSessionId));
      removeLiveSessionFromRenderer(id);
    }
    if (!result.ok) return { ok: false, error: result.error || 'unknown error' };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function handleDeleteClick(id: string): Promise<void> {
  const title = sessionTitles.get(id) || sessionDisplayNames.get(id) || 'Session';
  const confirmed = await confirmDangerDialog(
    'Delete session permanently?',
    `This terminates "${title}" and deletes its stored conversation when available. This cannot be undone.`,
    'Delete',
  );
  if (!confirmed) return;
  const result = await deleteLiveSessionNow(id);
  if (!result.ok) showToast(`Delete failed: ${result.error || 'unknown error'}`, 4000);
}

// #112: restart a session in place — same row id, same cwd/project, same agent.
// ACP: terminate then session/load the SAME sessionId (preserves the conversation where
// supported), or session/new (fresh) when no durable sessionId exists. PTY: kill + create
// a fresh shell in the same cwd/theme. The row stays selected; metadata (title, pin,
// project grouping) is preserved because the id never changes. Never touches the shared
// daemon or any other session.
async function handleRestartClick(id: string): Promise<void> {
  const isAcp = acpSessionIds.has(id);
  const cwd = sessionCwds.get(id);
  const presetCommand = isAcp ? acpPresetCommands.get(id) : (ptyPresetCommands.get(id) || '');
  const themeId = sessionThemes.get(id) || currentThemeId;
  const agentLabel = sessionDisplayNames.get(id) || 'Session';
  const resumeId = sessionResumeId.get(id) || sessionAgentId.get(id) || '';
  const title = sessionTitles.get(id) || agentLabel;
  if (!cwd || (isAcp && !presetCommand)) {
    showToast('Restart failed: missing session configuration.', 4000);
    return;
  }

  // Issue #112 safety: if the agent is actively generating, require explicit confirmation
  // that this session will be interrupted. PTY sessions always prompt (a running command
  // would be killed); idle PTY sessions restart without a prompt to match close behavior.
  const busy = sessionBusy.has(id) || sessionWaiting.has(id);
  if (isAcp) {
    const view = acpViews.get(id);
    const prompting = view?.getStatus?.() === 'prompting';
    if (busy || prompting) {
      const confirmed = await confirmDangerDialog(
        'Restart session?',
        `"${title}" is still running. Restarting will interrupt it. This session only.`,
        'Restart',
      );
      if (!confirmed) return;
    }
  } else if (busy) {
    const confirmed = await confirmDangerDialog(
      'Restart session?',
      `"${title}" is still busy. Restarting will interrupt it and start a fresh shell. This session only.`,
      'Restart',
    );
    if (!confirmed) return;
  }

  // Capture the metadata needed to recreate BEFORE destroy clears it. ACP destroy with
  // a closed-session record preserves the conversation for resume; PTY destroy captures
  // its resumeId from the buffer in main.
  const closedMeta = isAcp ? acpClosedSessionMetadata(id) : undefined;

  // --- Terminate gracefully (main waits for the normal timeout before SIGKILL). ---
  if (isAcp) {
    // Await main-process teardown before reusing this id for session/load. Fire-and-forget
    // destroy races the new adapter: it can delete the freshly-created entry or leave the
    // old process owning the id, making Restart appear to do nothing (#112).
    await window.posse.acpDestroy(id, closedMeta);
  } else {
    // PTY: destroy is a fire-and-forget send; main saves the closed-session record
    // asynchronously. Remove the renderer row/term now so restoreClosedSession (which
    // adds a fresh row) leaves no duplicate (#112 AC6). Pin survives — it is keyed by
    // resumeId, not the ephemeral id.
    window.posse.destroyPty(id);
    removeLiveSessionFromRenderer(id);
  }

  // --- Recreate in place, reusing the SAME id. ---
  try {
    if (isAcp && presetCommand) {
      // Reuse the existing view slot (mountLoadedAcpSessionView replaces the previous
      // view element in place). Resume the SAME conversation when a durable sessionId
      // exists (#112 AC2); otherwise start a fresh session.new.
      if (resumeId) {
        mountLoadedAcpSessionView(id, agentLabel, cwd, presetCommand, resumeId);
      } else {
        // Fresh ACP session: a new view + acp:create, same id.
        const view = new AcpSessionView(id, agentLabel, cwd, conversationPreferences, openSessionLink);
        const previous = acpViews.get(id);
        if (previous) {
          const previousElement = previous.getElement();
          view.getElement().style.display = previousElement.style.display;
          previous.destroy();
          previousElement.replaceWith(view.getElement());
        } else {
          acpContent.appendChild(view.getElement());
        }
        acpViews.set(id, view);
        view.handleStatus({ status: 'initializing', startupPhase: 'creating-session' });
        window.posse.acpCreate(id, presetCommand, cwd, undefined).then((info) => {
          if (info.sessionId) {
            sessionResumeId.set(id, info.sessionId);
            sessionAgentId.set(id, info.sessionId);
            durableAcpSessionIds.add(id);
            persistActiveAcpSession(id);
          }
          if (acpViews.get(id) === view) view.handleStatus(info);
        }).catch((err) => {
          if (acpViews.get(id) === view) {
            view.handleStatus({ status: 'error', errorMessage: err instanceof Error ? err.message : String(err) });
          }
        });
      }
      sessionCreateTimes.set(id, Date.now());
      sessionUpdateTimes.set(id, Date.now());
      if (!acpSessionIds.has(id)) acpSessionIds.add(id);
    } else {
      // PTY: pty:destroy captures the resumeId from the buffer + saves a closed-session
      // record (with resumeCommand) in main. Wait for that record, then resume via the
      // existing restoreClosedSession path — it rebuilds the --resume command from the
      // agent's own pattern, migrates the pin (keyed by resumeId), and restores the title.
      // For a plain shell with no resumeId, fall back to a fresh shell on the same cwd.
      const wasActive = getActiveSessionId() === id;
      const match = await waitForClosedSession(id, resumeId);
      if (match) {
        await restoreClosedSession(match);
        // Keep the restarted session selected if it was active before.
        if (wasActive) {
          const newId = sessionTitles.keys().find(k =>
            (sessionResumeId.get(k) || sessionAgentId.get(k)) === resumeId);
          if (newId) switchSession(newId);
        }
      } else {
        // No durable resumeId (plain shell, or capture raced): create a fresh shell in
        // the same cwd + preset. The backend assigns a new id; the old row was already
        // removed by destroy, so no duplicate (#112 AC6).
        const resolvedTheme = resolveThemeId(themeId, cwd);
        const result = await window.posse.createPty(cwd, presetCommand, resolvedTheme, undefined, useSubscriptionFlag());
        ptyPresetCommands.set(result.id, presetCommand);
        attachPtySession(result, Date.now(), false);
        if (cwd) { selectedProjectPath = cwd; setProjectExpanded(canonicalProjectKey(cwd), true); }
        switchSession(result.id);
      }
    }
    renderSessionList();
  } catch (error) {
    showToast(`Restart failed: ${error instanceof Error ? error.message : String(error)}`, 4000);
  }
}

// #112: poll the closed-sessions list until a record matching this live session's id
// (by resumeId, falling back to the ephemeral id) appears after pty:destroy. pty:destroy
// is a fire-and-forget send; main writes the closed record asynchronously + notifies via
// onClosedSessionsUpdate. Resolves the ClosedSessionInfo, or null after a short timeout
// (e.g. a plain shell with no resumeId leaves no resumable record).
async function waitForClosedSession(oldId: string, resumeId: string): Promise<ClosedSessionInfo | null> {
  const matchBy = (list: ClosedSessionInfo[]): ClosedSessionInfo | undefined => {
    if (resumeId) return list.find(cs => cs.resumeId === resumeId);
    // No resumeId: match by the ephemeral id main recorded (best effort).
    return list.find(cs => cs.id === oldId || cs.cwd === (sessionCwds.get(oldId) || ''));
  };
  const existing = matchBy(closedSessions);
  if (existing) return existing;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const list = await window.posse.closedSessionsList();
    closedSessions = list;
    const found = matchBy(list);
    if (found) return found;
    await new Promise(r => setTimeout(r, 80));
  }
  return null;
}

async function handleChatCloseClick(id: string): Promise<void> {
  const title = chatSessionTitles.get(id) || 'New Chat';
  const action = await showConfirmDialog(title, 'Chat');
  if (action === 'cancel') return;
  destroyChatSession(id);
}

async function closeCurrentSession(): Promise<void> {
  if (document.querySelector('.confirm-overlay')) return;

  if (activeChatId) {
    await handleChatCloseClick(activeChatId);
    return;
  }

  if (activeAcpId) {
    await handleCloseClick(activeAcpId);
    return;
  }

  const activeId = termManager.getActiveId();
  if (activeId) await handleCloseClick(activeId);
}

// Fully close the terminal
function clearSessionState(id: string): void {
  sessionTitles.delete(id);
  sessionThemes.delete(id);
  sessionUpdateTimes.delete(id);
  sessionCreateTimes.delete(id);
  statusDbg('unread-clear', id, 'cause=clearSessionState');
  sessionUnread.delete(id);
  statusDbg('busy-clear', id, 'cause=clearSessionState');
  sessionBusy.delete(id);
  sessionWaiting.delete(id);
  clearTimeout(unreadTimers.get(id));
  unreadTimers.delete(id);
  recentDataBuffer.delete(id);
  workCheckCarry.delete(id);
  sessionLastWorkingAt.delete(id);
  sessionLastAttachAt.delete(id);
  sessionTitleLocked.delete(id);
  sessionContextPct.delete(id);
  // NOTE: don't unpin here — pins are keyed by conversationKey (not the ephemeral
  // pty id) so a pinned session stays pinned after it closes / is resumed (#38).
  sessionCwds.delete(id);
  sessionDisplayNames.delete(id);
  sessionProviders.delete(id);
  const outputFlushTimer = terminalOutputFlushTimers.get(id);
  if (outputFlushTimer !== undefined) clearTimeout(outputFlushTimer);
  terminalOutputFlushTimers.delete(id);
  terminalOutputFilters.delete(id);
  sessionAgentId.delete(id);
  sessionResumeId.delete(id);
  sessionClaudeProviderIds.delete(id);
  acpPresetCommands.delete(id);
  ptyPresetCommands.delete(id);
  durableAcpSessionIds.delete(id);
}

function acpClosedSessionMetadata(id: string): AcpClosedSessionMetadata | undefined {
  const cwd = sessionCwds.get(id);
  const presetCommand = acpPresetCommands.get(id);
  const resumeId = sessionResumeId.get(id) || sessionAgentId.get(id);
  if (!cwd || !presetCommand || !resumeId) return undefined;
  return {
    title: sessionTitles.get(id) || sessionDisplayNames.get(id) || 'Agent session',
    cwd,
    presetCommand,
    resumeId,
    resumeCommand: '',
  };
}

function removeLiveSessionFromRenderer(id: string): void {
  const wasActive = getActiveSessionId() === id;
  if (acpSessionIds.has(id)) {
    removePersistedActiveAcpSession(id);
    const view = acpViews.get(id);
    if (view) {
      view.destroy(false);
      view.getElement().remove();
    }
    acpViews.delete(id);
    acpSessionIds.delete(id);
    clearSessionState(id);
    if (activeAcpId === id) {
      clearSavedAcpForeground();
      activeAcpId = null;
      switchToTerminal();
    }
    updateEmptyState();
    updateSessionTitleBar();
    removeSessionRowsInPlace([id]);
    scheduleSessionChromeRender(wasActive);
    return;
  }

  clearSessionState(id);
  termManager.destroy(id);
  updateEmptyState();
  updateSessionTitleBar();
  removeSessionRowsInPlace([id]);
  scheduleSessionChromeRender(wasActive);
}

function destroySession(id: string): void {
  if (acpSessionIds.has(id)) {
    window.posse.acpDestroy(id, acpClosedSessionMetadata(id));
  } else {
    window.posse.destroyPty(id);
  }
  removeLiveSessionFromRenderer(id);
}

function destroySessions(ids: string[]): void {
  const uniqIds = Array.from(new Set(ids)).filter(id => sessionTitles.has(id));
  if (uniqIds.length === 0) return;
  const activeBefore = getActiveSessionId();
  for (const id of uniqIds) {
    if (acpSessionIds.has(id)) {
      window.posse.acpDestroy(id, acpClosedSessionMetadata(id));
      removePersistedActiveAcpSession(id);
      const view = acpViews.get(id);
      if (view) {
        view.destroy(false);
        view.getElement().remove();
      }
      acpViews.delete(id);
      acpSessionIds.delete(id);
    } else {
      window.posse.destroyPty(id);
      termManager.destroy(id);
    }
    clearSessionState(id);
  }
  if (activeAcpId && uniqIds.includes(activeAcpId)) {
    activeAcpId = null;
    switchToTerminal();
  }
  updateEmptyState();
  updateSessionTitleBar();
  removeSessionRowsInPlace(uniqIds);
  scheduleSessionChromeRender(Boolean(activeBefore && uniqIds.includes(activeBefore)));
}

let sessionChromeRenderScheduled = false;
let sessionChromeNeedsFileTree = false;

function removeSessionRowsInPlace(ids: string[]): void {
  const idSet = new Set(ids);
  for (const row of Array.from(sessionList.querySelectorAll<HTMLElement>('[data-session-id]'))) {
    if (row.dataset.sessionId && idSet.has(row.dataset.sessionId)) row.remove();
  }
}

function scheduleSessionChromeRender(refreshFileTree: boolean): void {
  sessionChromeNeedsFileTree ||= refreshFileTree;
  if (sessionChromeRenderScheduled) return;
  sessionChromeRenderScheduled = true;
  // Let Chromium paint the immediate row removal before doing the expensive full sidebar rebuild.
  requestAnimationFrame(() => {
    window.setTimeout(() => {
      sessionChromeRenderScheduled = false;
      const shouldRefreshFileTree = sessionChromeNeedsFileTree;
      sessionChromeNeedsFileTree = false;
      renderSessionList();
      if (shouldRefreshFileTree) void renderFileTree();
    }, 0);
  });
}

// ========== Chat session management ==========

async function createChatSession(workspace?: string): Promise<void> {
  const ws = workspace || currentCwd || '';
  try {
    const result = await window.posse.chatCreate({ workspace: ws });
    if (!result) return;
    const now = Date.now();
    chatSessionTitles.set(result.id, result.title);
    chatSessionCreateTimes.set(result.id, now);
    switchToChat(result.id);
    renderSessionList();
  } catch (e) {
    console.error('Failed to create chat session:', e);
  }
}

function switchToChat(id: string): void {
  // Hide the terminal and ACP areas, show the chat area
  terminalContent.style.display = 'none';
  acpContent.style.display = 'none';
  chatContent.style.display = 'flex';
  chatContent.style.flexDirection = 'column';
  chatContent.style.height = '100%';
  chatEmptyState.style.display = 'none';

  // Destroy the old chat view
  if (activeChatId && activeChatId !== id) {
    const oldView = chatViews.get(activeChatId);
    oldView?.destroy();
    chatViews.delete(activeChatId);
  }

  activeChatId = id;
  activeAcpId = null;
  clearSavedAcpForeground();

  // Create or restore the chat view
  let view = chatViews.get(id);
  if (!view) {
    view = new ChatView(chatContent, id, {
      onTitleChange: (sessionId, title) => {
        chatSessionTitles.set(sessionId, title);
        renderSessionList();
      },
    });
    chatViews.set(id, view);
  }
  view.focus();
  notifySelectedSessionToMain();
}

function switchToTerminal(preserveSavedAcp = false): void {
  chatContent.style.display = 'none';
  acpContent.style.display = 'none';
  terminalContent.style.display = '';
  activeChatId = null;
  activeAcpId = null;
  if (!preserveSavedAcp) clearSavedAcpForeground();
  updateEmptyState();
  notifySelectedSessionToMain();
}

function switchToAcp(id: string): void {
  // Hide terminal and chat, show ACP
  terminalContent.style.display = 'none';
  chatContent.style.display = 'none';
  acpContent.style.display = 'flex';
  acpContent.style.flexDirection = 'column';
  acpContent.style.height = '100%';
  activeChatId = null;
  activeAcpId = id;
  saveAcpForeground(id);

  // Hide all ACP views, show the selected one
  for (const [viewId, view] of acpViews) {
    view.getElement().style.display = viewId === id ? 'flex' : 'none';
  }

  // Follow the session's project
  const sessCwd = sessionCwds.get(id);
  if (sessCwd) { selectedProjectPath = sessCwd; void fetchDirty(sessCwd); }

  updateEmptyState();
  renderFileStatusbar();
  notifySelectedSessionToMain();
}

function destroyChatSession(id: string): void {
  window.posse.chatDestroy(id);
  const view = chatViews.get(id);
  view?.destroy();
  chatViews.delete(id);
  chatSessionTitles.delete(id);
  chatSessionCreateTimes.delete(id);
  if (activeChatId === id) {
    activeChatId = null;
    switchToTerminal();
  }
  renderSessionList();
}

async function browseCwd(): Promise<void> {
  cwdBrowseBtn.textContent = 'Selecting...';
  cwdBrowseBtn.setAttribute('disabled', 'true');
  try {
    const folder = await window.posse.selectFolder(currentCwd || undefined);
    if (folder) {
      currentCwd = folder;
      cwdInput.value = folder;
      localStorage.setItem('posse_cwd', folder);
      addRecentCwd(folder);
      startFileWatcher(folder);
      void renderFileTree();
    }
  } catch (error) {
    console.error('Failed to select working directory:', error);
    cwdBrowseBtn.textContent = 'Selection failed';
    setTimeout(() => { cwdBrowseBtn.textContent = 'Browse'; }, 1500);
    return;
  } finally {
    cwdBrowseBtn.removeAttribute('disabled');
    if (cwdBrowseBtn.textContent === 'Selecting...') cwdBrowseBtn.textContent = 'Browse';
  }
}

// ========== File watcher ==========

function startFileWatcher(cwd: string): void {
  globalRecentFiles = [];
  renderFileStatusbar();
  window.posse.filewatcherStart(cwd);
}

// ========== Event bindings ==========

cwdBrowseBtn.addEventListener('click', browseCwd);
cwdOpenBtn.addEventListener('click', () => { if (currentCwd) window.posse.openFolder(currentCwd); });

// Recent working directories dropdown
function renderRecentCwdDropdown(): void {
  cwdRecentDropdown.innerHTML = '';
  const list = getRecentCwds();
  if (list.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'cwd-recent-empty';
    empty.textContent = 'No recent directories';
    cwdRecentDropdown.appendChild(empty);
    return;
  }
  for (const path of list) {
    const item = document.createElement('div');
    item.className = 'cwd-recent-item';
    item.textContent = path;
    item.title = path;
    item.addEventListener('click', () => {
      currentCwd = path;
      cwdInput.value = path;
      localStorage.setItem('posse_cwd', path);
      addRecentCwd(path);
      startFileWatcher(path);
      void renderFileTree();
      cwdRecentDropdown.classList.remove('open');
    });
    cwdRecentDropdown.appendChild(item);
  }
}

cwdRecentBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const isOpen = cwdRecentDropdown.classList.contains('open');
  if (isOpen) {
    cwdRecentDropdown.classList.remove('open');
  } else {
    renderRecentCwdDropdown();
    cwdRecentDropdown.classList.add('open');
  }
});

document.addEventListener('click', () => {
  cwdRecentDropdown.classList.remove('open');
});
cwdRecentDropdown.addEventListener('click', (e) => { e.stopPropagation(); });
cwdInput.addEventListener('change', () => {
  const v = cwdInput.value.trim();
  if (v) {
    currentCwd = v;
    localStorage.setItem('posse_cwd', v);
    addRecentCwd(v);
    startFileWatcher(v);
    void renderFileTree();
  }
});
cwdInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') cwdInput.blur(); });

// ========== Panel collapse/expand and resizing ==========

// Workspace inspector collapse/expand
let fileTreeCollapsed = false;
let fileTreeLastWidth = 220;
const PANEL_OVERLAY_BREAKPOINT = 1000;

function isPanelOverlayLayout(): boolean {
  return window.innerWidth <= PANEL_OVERLAY_BREAKPOINT;
}

function updatePanelToggle(button: HTMLElement, visible: boolean): void {
  button.classList.toggle('active', visible);
  button.setAttribute('aria-pressed', String(visible));
}

function setInspectorCollapsed(collapsed: boolean, persist = true): void {
  const wasCollapsed = fileTreeCollapsed;
  fileTreeCollapsed = collapsed;
  if (collapsed) {
    if (!wasCollapsed && !isPanelOverlayLayout()) fileTreeLastWidth = fileTreePanel.offsetWidth;
    fileTreePanel.classList.add('collapsed');
  } else {
    fileTreePanel.style.width = fileTreeLastWidth + 'px';
    fileTreePanel.classList.remove('collapsed');
    if (wasCollapsed && persist) requestAnimationFrame(() => {
      const activeTab = inspectorTabs.find((tab) => tab.classList.contains('active'));
      activeTab?.focus();
    });
  }
  fileTreeResizer.hidden = collapsed;
  updatePanelToggle(fileTreeToggle, !collapsed);
  if (persist) localStorage.setItem('posse_filetree_collapsed', String(fileTreeCollapsed));
}

fileTreeToggle.addEventListener('click', () => {
  setInspectorCollapsed(!fileTreeCollapsed);
});

// Sessions sidebar collapse/expand
let sidebarCollapsed = false;
let sidebarLastWidth = 300;

function setSidebarCollapsed(collapsed: boolean, persist = true): void {
  const wasCollapsed = sidebarCollapsed;
  sidebarCollapsed = collapsed;
  if (collapsed) {
    if (!wasCollapsed && !isPanelOverlayLayout()) sidebarLastWidth = sidebar.offsetWidth;
    sidebar.classList.add('collapsed');
  } else {
    sidebar.style.width = sidebarLastWidth + 'px';
    sidebar.classList.remove('collapsed');
  }
  sidebarResizer.hidden = collapsed;
  updatePanelToggle(sidebarToggle, !collapsed);
  if (persist) localStorage.setItem('posse_sidebar_collapsed', String(sidebarCollapsed));
}

sidebarToggle.addEventListener('click', () => {
  setSidebarCollapsed(!sidebarCollapsed);
});

// Drag to resize width
interface DragState {
  isDragging: boolean;
  panel: HTMLElement | null;
  startX: number;
  startWidth: number;
  minWidth: number;
  maxWidth: number;
}

const dragState: DragState = {
  isDragging: false,
  panel: null,
  startX: 0,
  startWidth: 0,
  minWidth: 0,
  maxWidth: 0
};

// Workspace inspector drag
fileTreeResizer.addEventListener('mousedown', (e) => {
  if (fileTreeCollapsed) return;
  e.preventDefault();
  dragState.isDragging = true;
  dragState.panel = fileTreePanel;
  dragState.startX = e.clientX;
  dragState.startWidth = fileTreePanel.offsetWidth;
  dragState.minWidth = 160;
  dragState.maxWidth = 500;
  fileTreeResizer.classList.add('active');
});

// Right sidebar drag
sidebarResizer.addEventListener('mousedown', (e) => {
  if (sidebarCollapsed) return;
  e.preventDefault();
  dragState.isDragging = true;
  dragState.panel = sidebar;
  dragState.startX = e.clientX;
  dragState.startWidth = sidebar.offsetWidth;
  dragState.minWidth = 180;
  dragState.maxWidth = 500;
  sidebarResizer.classList.add('active');
});

document.addEventListener('mousemove', (e) => {
  if (!dragState.isDragging || !dragState.panel) return;
  const deltaX = e.clientX - dragState.startX;
  let newWidth;
  if (dragState.panel === fileTreePanel) {
    // File tree is on the RIGHT, its resizer is on its left edge → drag right shrinks it
    newWidth = dragState.startWidth - deltaX;
  } else {
    // Sessions sidebar is on the LEFT, its resizer is on its right edge → drag right grows it
    newWidth = dragState.startWidth + deltaX;
  }
  newWidth = Math.max(dragState.minWidth, Math.min(dragState.maxWidth, newWidth));
  dragState.panel.style.width = newWidth + 'px';
});

document.addEventListener('mouseup', () => {
  if (dragState.isDragging) {
    dragState.isDragging = false;
    fileTreeResizer.classList.remove('active');
    sidebarResizer.classList.remove('active');
    if (dragState.panel === fileTreePanel) {
      localStorage.setItem('posse_filetree_width', String(fileTreePanel.offsetWidth));
    } else if (dragState.panel === sidebar) {
      localStorage.setItem('posse_sidebar_width', String(sidebar.offsetWidth));
    }
    dragState.panel = null;
  }
});

// Restore saved panel state
(function restorePanelStates() {
  const savedFileTreeWidth = localStorage.getItem('posse_filetree_width');
  if (savedFileTreeWidth) {
    const width = Math.max(160, Math.min(500, Number.parseInt(savedFileTreeWidth, 10)));
    if (Number.isFinite(width)) {
      fileTreePanel.style.width = width + 'px';
      fileTreeLastWidth = width;
    }
  }
  const savedSidebarWidth = localStorage.getItem('posse_sidebar_width');
  if (savedSidebarWidth) {
    const width = Math.max(180, Math.min(500, Number.parseInt(savedSidebarWidth, 10)));
    if (Number.isFinite(width)) {
      sidebar.style.width = width + 'px';
      sidebarLastWidth = width;
    }
  }
  const savedFileTreeCollapsed = localStorage.getItem('posse_filetree_collapsed');
  const savedSidebarCollapsed = localStorage.getItem('posse_sidebar_collapsed');
  setInspectorCollapsed(savedFileTreeCollapsed === 'true', false);
  setSidebarCollapsed(savedSidebarCollapsed === 'true', false);
})();

fileTreeRefreshBtn.addEventListener('click', () => { void refreshFileTree(true); });

// Show the Upload affordance only when the active connection is a REMOTE host. On a local
// connection the tree IS the local FS, so no transfer is needed. Driven by the same
// `activeConnectionIsRemote` flag that gates the subscription toggle, refreshed on
// connection change (see onConnectionChanged + updateTransferAffordances()).
function updateTransferAffordances(): void {
  if (fileTreeUploadBtn) fileTreeUploadBtn.hidden = !activeConnectionIsRemote;
}

fileTreeUploadBtn?.addEventListener('click', async () => {
  if (!activeConnectionIsRemote) return;
  const destDir = fileTreeRootCwd || getActiveSessionCwd();
  if (!destDir) { showBriefNotice('Open a session directory first'); return; }
  try {
    const res = await window.posse.remoteUploadFiles({ destDir });
    if (res.ok) {
      const skippedNote = res.skipped && res.skipped.length ? ` (${res.skipped.length} skipped)` : '';
      showBriefNotice(`Uploaded ${res.uploaded.length} file(s)${skippedNote}`);
      await refreshFileTree(true);
    } else if (res.error && res.error !== 'canceled') {
      showBriefNotice(`Upload failed: ${res.error}`);
    }
  } catch (err) {
    console.error('remoteUploadFiles failed', err);
    showBriefNotice('Upload failed');
  }
});

// Directory auto-refresh - refresh every 30 seconds
let fileTreeAutoRefreshTimer: ReturnType<typeof setInterval> | null = null;
function startFileTreeAutoRefresh(): void {
  if (fileTreeAutoRefreshTimer) return;
  fileTreeAutoRefreshTimer = setInterval(() => {
    const activeId = termManager.getActiveId();
    if (activeId) {
      void refreshFileTree(true);
    }
  }, 30000);
}
function stopFileTreeAutoRefresh(): void {
  if (fileTreeAutoRefreshTimer) {
    clearInterval(fileTreeAutoRefreshTimer);
    fileTreeAutoRefreshTimer = null;
  }
}
// Start auto-refresh
startFileTreeAutoRefresh();

// Desktop: dragging files onto the terminal area auto-pastes their paths
// Listen at the document level so drops inside xterm are captured too
document.addEventListener('dragover', (e) => {
  if (!e.dataTransfer) return;
  // Only handle data that comes from external files
  if (e.dataTransfer.types.includes('Files')) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    terminalArea.classList.add('drag-over');
  }
});

document.addEventListener('dragleave', (e) => {
  if (e.target === document && !terminalArea.contains(e.relatedTarget as Node)) {
    terminalArea.classList.remove('drag-over');
  }
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  terminalArea.classList.remove('drag-over');
  // Only handle data that comes from external files
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  const activeId = getActiveSessionId();
  if (!activeId) {
    alert('Please select a terminal session first');
    return;
  }
  const payload = files.map((f) => quotePathForShell(f.path)).join(' ') + ' ';
  writePtyWithInputTracking(activeId, payload);
});

function openNewSessionDialog(cwd?: string): void {
  const targetCwd = (cwd || currentCwd || '').trim();
  cwdInput.value = targetCwd;
  // Setting the value programmatically doesn't fire a change event, so sync currentCwd manually;
  // otherwise terminals created via the group-header "+" would still use the old currentCwd
  if (targetCwd && targetCwd !== currentCwd) {
    currentCwd = targetCwd;
    localStorage.setItem('posse_cwd', targetCwd);
    addRecentCwd(targetCwd);
    startFileWatcher(targetCwd);
    void renderFileTree();
  }
  presetSelect.value = lastPreset || presetSelect.value || '';
  setThemeValue(currentThemeId);
  newSessionOverlay.classList.add('active');
  setTimeout(() => cwdInput.focus(), 0);
}

function closeNewSessionDialog(): void {
  newSessionOverlay.classList.remove('active');
  cwdRecentDropdown.classList.remove('open');
  themeSelect.classList.remove('open');
}

toolbarTerminalClientBtn.addEventListener('click', async () => {
  const url = await window.posse.getTerminalClientUrl();
  await window.posse.openUrl(url);
});

// Remove every locally-attached terminal session (used after a daemon restart,
// when all live PTYs are gone but saved as resumable history).
function clearAllLocalSessions(): void {
  for (const id of Array.from(sessionTitles.keys())) {
    clearSessionState(id);
    termManager.destroy(id);
  }
  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
}

// Graceful daemon restart: confirm via a small popover (the toolbar button stays an
// icon — never overwrite it with text), spin the icon while restarting, then refresh.
if (toolbarRestartDaemonBtn) {
  const runDaemonRestart = async (): Promise<void> => {
    toolbarRestartDaemonBtn.disabled = true;
    toolbarRestartDaemonBtn.classList.add('spinning');
    try {
      const result = await window.posse.daemonRestart();
      if (result.ok) {
        // Live sessions are gone; drop their terminals locally, then re-pull
        // daemon sessions (now empty) and refresh the saved-session history.
        clearAllLocalSessions();
        await restoreDaemonSessions();
        await refreshProjectsData();
        showBriefNotice('Daemon restarted — live sessions saved as resumable.');
      } else {
        console.error('[Renderer] Daemon restart failed:', result.error);
        showBriefNotice('Daemon restart failed: ' + (result.error || 'unknown error'));
      }
    } catch (error) {
      console.error('[Renderer] Daemon restart error:', error);
      showBriefNotice('Daemon restart failed.');
    } finally {
      toolbarRestartDaemonBtn.disabled = false;
      toolbarRestartDaemonBtn.classList.remove('spinning');
    }
  };

  toolbarRestartDaemonBtn.addEventListener('click', () => {
    dismissNavMenus();
    const menu = document.createElement('div');
    menu.className = 'term-context-menu nav-popup-menu nav-confirm-menu';

    const text = document.createElement('div');
    text.className = 'nav-confirm-text';
    text.textContent = 'Restart the terminal daemon? Live terminals close but are saved as resumable.';
    menu.appendChild(text);

    const confirmItem = document.createElement('div');
    confirmItem.className = 'term-context-item danger separated';
    confirmItem.textContent = 'Restart daemon';
    confirmItem.addEventListener('click', () => { menu.remove(); void runDaemonRestart(); });
    menu.appendChild(confirmItem);

    const cancelItem = document.createElement('div');
    cancelItem.className = 'term-context-item';
    cancelItem.textContent = 'Cancel';
    cancelItem.addEventListener('click', () => menu.remove());
    menu.appendChild(cancelItem);

    // Anchor below the toolbar button, right-aligned so it never overflows the edge.
    document.body.appendChild(menu);
    const rect = toolbarRestartDaemonBtn.getBoundingClientRect();
    menu.style.top = `${rect.bottom + 4}px`;
    menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
    const dismiss = (ev: Event): void => {
      if (!menu.contains(ev.target as Node) && ev.target !== toolbarRestartDaemonBtn) {
        menu.remove();
        document.removeEventListener('mousedown', dismiss);
      }
    };
    setTimeout(() => document.addEventListener('mousedown', dismiss), 0);
  });
}

// Main process signals a completed daemon restart (e.g. triggered elsewhere):
// drop stale local terminals and re-pull the now-empty live session list.
window.posse.onDaemonRestarted(() => {
  clearAllLocalSessions();
  void restoreDaemonSessions();
  void refreshProjectsData();
});
newSessionCloseBtn.addEventListener('click', () => { closeNewSessionDialog(); });
newSessionCancelBtn.addEventListener('click', () => { closeNewSessionDialog(); });
newSessionOverlay.addEventListener('click', (e) => {
  if (e.target === newSessionOverlay) closeNewSessionDialog();
});
newSessionCreateBtn.addEventListener('click', async () => {
  const ok = await createSession();
  if (ok) closeNewSessionDialog();
});

// Custom preset buttons
presetAddBtn.addEventListener('click', async () => {
  const result = await showPresetDialog();
  if (result) {
    const list = getCustomPresets();
    list.push(result);
    saveCustomPresets(list);
    renderPresetSelect();
    // Auto-select the newly created preset
    presetSelect.value = result.autoFlag ? result.command + ' ' + result.autoFlag : result.command;
  }
});

presetManageBtn.addEventListener('click', () => {
  showPresetManageDialog();
});

// SSH host picker: lists Host aliases from ~/.ssh/config and opens a plain SSH terminal
// (a local pty running `ssh <host>`) on pick. Delegates auth/keys/known_hosts to system ssh.
const sshHostBtn = document.getElementById('ssh-host-btn');
sshHostBtn?.addEventListener('click', async (e) => {
  dismissNavMenus();
  let hosts: Array<{ host: string; hostName?: string; user?: string }> = [];
  try {
    hosts = await window.posse.sshListHosts();
  } catch {
    hosts = [];
  }
  const menu = document.createElement('div');
  menu.className = 'term-context-menu nav-popup-menu ssh-host-menu';
  if (hosts.length === 0) {
    const el = document.createElement('div');
    el.className = 'term-context-item ssh-host-empty';
    el.textContent = 'No hosts in ~/.ssh/config';
    menu.appendChild(el);
  } else {
    for (const h of hosts) {
      const el = document.createElement('div');
      el.className = 'term-context-item';
      const detail = h.hostName ? `${h.user ? h.user + '@' : ''}${h.hostName}` : '';
      el.innerHTML = `<span class="ssh-host-name"></span>${detail ? '<span class="ssh-host-detail"></span>' : ''}`;
      (el.querySelector('.ssh-host-name') as HTMLElement).textContent = h.host;
      if (detail) (el.querySelector('.ssh-host-detail') as HTMLElement).textContent = detail;
      el.addEventListener('click', () => {
        menu.remove();
        void openSshSession(h.host);
      });
      menu.appendChild(el);
    }
  }
  positionNavMenu(menu, e);
});

// Spawn a terminal running `ssh <host>` in a local pty. Auth/keys/known_hosts are
// delegated to the system ssh binary (it reads ~/.ssh/config natively). The session
// shows in the list with a distinguishable "ssh: <host>" title. Local cwd only matters
// before the remote shell takes over; an empty cwd makes the daemon fall back to HOME.
async function openSshSession(host: string): Promise<void> {
  // ssh aliases are normally bare tokens; quote defensively if odd chars sneak in.
  const safeHost = /^[A-Za-z0-9._@-]+$/.test(host) ? host : `'${host.replace(/'/g, `'\\''`)}'`;
  const presetCommand = `ssh ${safeHost}`;
  const cwd = currentCwd || cwdInput.value.trim() || '';
  const themeId = resolveThemeId(currentThemeId, cwd || host);
  const result = await window.posse.createPty(cwd, presetCommand, themeId);
  const now = Date.now();
  attachPtySession(result, now);
  sessionDisplayNames.set(result.id, `ssh: ${host}`);
  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  setTimeout(() => {
    const dims = termManager.getActiveDimensions();
    if (dims) window.posse.resizePty(result.id, dims.cols, dims.rows);
  }, 100);
}

// ========== IPC listeners ==========

window.posse.onPtyData((id, data) => {
  writeTerminalOutput(id, data);
  if (STATUS_DBG) {
    const hex = Array.from(data.slice(0, 40)).map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    statusDbg('onPtyData', id, `len=${data.length} hex=${hex}`);
  }
  // Track status for all sessions (busy/waiting), so the state survives switching away and back
  const activeId = termManager.getActiveId();
  if (sessionTitles.has(id)) {
    // Ignore purely cosmetic output (cursor moves, OSC title sequences, spinner-stop
    // redraws, stray control bytes) AND echoed user keystrokes. Such chunks must NOT flip a
    // viewed, quiet session back to busy/unread (green), NOR re-rank/promote the row by
    // bumping its sort timestamp. Strip ANSI/control sequences (including mouse reports,
    // bracketed-paste markers and focus events) and check for residual VISIBLE content.
    const stripped = data
      .replace(/\x1b\[<[0-9;]*[Mm]/g, '') // SGR mouse reports (e.g. \x1b[<0;33;15M)
      .replace(/\x1b\[M[\s\S]{0,3}/g, '') // normal X10/normal mouse reports
      .replace(/\x1b\[20[01]~/g, '') // bracketed-paste start/end markers
      .replace(/\x1b\[[IO]/g, '') // focus in / focus out events
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC (terminated)
      .replace(/\x1b\][^\x07\x1b]*$/g, '') // OSC dangling: terminator split into next chunk
      .replace(/\x1b[@-_]/g, '') // other escapes
      .replace(/[\x00-\x1f\x7f]/g, ''); // remaining C0 control chars

    // Echo suppression: the PTY echoes the user's typed visible characters back through
    // onPtyData. If the residual visible content is a subset of what we recently SENT to this
    // session (tight 500ms window), treat it as echo — not agent output. Conservative: only
    // suppress when the residual is fully contained in recent input; if there is extra content
    // beyond the echo, that's real agent output and must flip busy + bump the sort time.
    let visible = stripped;
    // Debug-only: track WHICH suppressor zeroed the chunk (echo|mouse|resize|strip).
    let zeroedBy = 'strip';
    const recentInput = sessionRecentInput.get(id);
    if (visible.trim().length > 0 && recentInput && Date.now() - recentInput.at < 500) {
      const trimmed = visible.trim();
      if (recentInput.data.includes(trimmed)) {
        visible = ''; // echoed keystrokes only — cosmetic
        zeroedBy = 'echo';
      }
    }
    // Mouse-redraw suppression: if visible content arrives within 250ms of US sending a mouse
    // report (the user moved the mouse over a TUI with motion tracking on), it's the agent
    // redrawing in response to the cursor position — not real work. Treat as cosmetic so idle
    // mouse movement doesn't pulse the dot. Real agent output keeps flowing after the window,
    // and any non-mouse-coincident chunk still flips busy.
    const lastMouseAt = sessionLastMouseInputAt.get(id);
    if (visible.trim().length > 0 && lastMouseAt !== undefined && Date.now() - lastMouseAt < 250) {
      visible = '';
      zeroedBy = 'mouse';
    }
    // Resize-repaint suppression: if visible content arrives within 1000ms of US resizing/
    // refitting this session (ResizeObserver, focus, periodic fit, or switching to it), it's
    // the agent's SIGWINCH-driven full-screen clear+redraw — not real work. Treat as cosmetic
    // so clicking a session doesn't pulse the dot orange. Window is wider than the mouse one
    // (250ms) because the repaint can lag the SIGWINCH. Genuine agent output >1s after a
    // resize still flips busy normally — the agent isn't full-screen repainting except right
    // after a resize. A session truly WORKING when switched to is suppressed for 1s only, then
    // re-flips busy on its next real chunk.
    const lastResizeAt = sessionLastResizeAt.get(id);
    if (visible.trim().length > 0 && lastResizeAt !== undefined && Date.now() - lastResizeAt < 1000) {
      visible = '';
      zeroedBy = 'resize';
    }
    // Replay-burst suppression: right after an app restart the backend replays the session's full
    // rawBuffer scrollback through onPtyData. That historical text includes the agent's PAST spinner
    // lines ("Embellishing…", "Waiting for N background agent…"), which WORKING_RE would match and flip
    // an idle restored session to busy/orange. Treat any visible content within 4000ms of (re)attach as
    // cosmetic so the replayed scrollback can't flip busy/unread or bump the sort time. The window is
    // wide (4s) because replay can arrive as several large chunks over a second or two. A session that is
    // genuinely WORKING at restart re-flips busy on its next live spinner frame after the replay settles.
    const lastAttachAt = sessionLastAttachAt.get(id);
    if (visible.trim().length > 0 && lastAttachAt !== undefined && Date.now() - lastAttachAt < 4000) {
      visible = '';
      zeroedBy = 'replay';
    }

    const cosmeticOnly = visible.trim().length === 0;
    if (cosmeticOnly) {
      // zeroedBy = the suppressor that emptied the chunk: echo|mouse|resize, or 'strip' when it
      // was purely ANSI/control bytes (no explicit suppressor fired).
      statusDbg('cosmetic', id, `which=${zeroedBy}`);
      // Still accumulate recent data so cross-chunk prompt detection keeps working.
      // Note: deliberately do NOT bump sessionUpdateTimes here — cosmetic/echo traffic must
      // not promote/re-rank the session row.
      const prev = recentDataBuffer.get(id) || '';
      recentDataBuffer.set(id, (prev + data).slice(-500));
      return; // no busy/unread/waiting mutation, no prompt/timeout logic, no render
    }

    // ROOT-CAUSE busy gate: drive "busy" (orange dot) from a real WORKING indicator, not from
    // raw visible bytes. Idle agent TUIs continuously repaint a status line/spinner, so "any
    // visible output = busy" pulsed orange on idle sessions (and 3s later, via the busy idle-
    // timeout, flipped them green).
    //
    // CRITICAL (#34 follow-up): test WORKING against the CURRENT chunk plus only a tiny carryover,
    // NOT the 500-char recentDataBuffer history. A working agent re-emits its spinner in essentially
    // every chunk, so the current chunk (or the 64-char carry bridging a spinner split across two
    // chunks) matches while it's working. A FINISHED agent emits result/prompt text that fills the
    // carry and pushes the old spinner word out of the 64-char window — so a later idle repaint no
    // longer re-matches stale spinner text and the dot can resolve. (The old 2000-char window kept
    // a just-finished "Architecting…" alive and re-matched it forever.)
    const carry = workCheckCarry.get(id) || '';
    const plainChunk = data
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, ''); // OSC (terminated or dangling)
    const plainWin = carry + plainChunk;
    // Carry only the last readable tail (not raw ANSI bytes), else tiny cursor/color fragments from
    // multiple chunks can accidentally concatenate into a fake working word (seen with a silent
    // session whose carry assembled a bogus 'thinking…'). 32 visible chars is enough to bridge a
    // spinner split across chunks (e.g. 'Capitulating…') while making accidental cross-chunk word
    // formation much harder.
    workCheckCarry.set(id, plainWin.slice(-32));
    const visibleForWork = plainWin.trim();
    const working = visibleForWork.length >= 6 && WORKING_RE.test(visibleForWork);
    if (STATUS_DBG) {
      statusDbg('work-check', id, `working=${working} tail=${JSON.stringify(plainWin.slice(-60))}`);
    }

    if (working) {
      // Real agent work → bump the sort timestamp (re-rank the row), show "busy" (orange dot)
      // and clear the old "pending" (green dot).
      statusDbg('time-bump', id, 'cause=ptydata');
      sessionUpdateTimes.set(id, Date.now());
      // Record the last REAL working signal — the busy idle-timeout decays off this timestamp.
      sessionLastWorkingAt.set(id, Date.now());
      const prevBusy = sessionBusy.has(id);
      const prevUnread = sessionUnread.has(id);
      statusDbg('busy-set', id, 'cause=ptydata');
      sessionBusy.add(id);
      statusDbg('unread-clear', id, 'cause=ptydata-working');
      sessionUnread.delete(id);
      if (!prevBusy || prevUnread) renderSessionList();
    }
    // If NOT working: non-work output (idle status repaint, a final result line, an OSC, etc.).
    // Do NOT add busy and do NOT bump the sort timestamp. Still accumulate recentDataBuffer and
    // run the prompt/waiting detection below (so "waiting for input"/prompt → red and the
    // inactive→unread-on-prompt path keep working).

    // Accumulate recent data for prompt detection (keep the last 500 chars)
    const prev = recentDataBuffer.get(id) || '';
    recentDataBuffer.set(id, (prev + data).slice(-500));

    // Detect the AI CLI prompt after stripping ANSI escapes
    // Improvement: only match real prompts, excluding false positives like HTML tags
    const plain = recentDataBuffer.get(id)!.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
    // Context-usage % extraction. plain is ANSI-stripped and bridges chunk boundaries via the
    // 500-char recentDataBuffer carry, so a status line split across chunks still matches. Only
    // re-render when the percentage actually changes (no storm on every chunk). "remaining"/"left"
    // phrasings are inverted to "used" so the chip always means "how full".
    for (const pat of CONTEXT_PATTERNS) {
      const m = pat.re.exec(plain);
      if (!m) continue;
      let pct = Math.round(Number(m[1]));
      if (!Number.isFinite(pct)) break;
      pct = Math.max(0, Math.min(100, pat.invert ? 100 - pct : pct));
      if (sessionContextPct.get(id) !== pct) {
        sessionContextPct.set(id, pct);
        renderSessionList();
      }
      break; // first match wins
    }

    // Prompt detection: split by line and check whether the last few lines contain a prompt
    const lines = plain.split('\n').map(l => l.trimEnd()).filter(l => l.length > 0);
    const lastLines = lines.slice(-3).join('\n');

    // Detect "waiting for user decision": the AI paused on an interactive choice (e.g.
    // "Do you want to proceed? 1. Yes 2. No"). Best-effort heuristic — can have false
    // positives/negatives across different CLIs.
    const recentLines = lines.slice(-6).join('\n');
    const decisionPrompt =
      /Do you want to .*\?/.test(plain) ||
      (/^\s*❯?\s*\d+\.\s/m.test(recentLines) && /\?/.test(recentLines));
    if (decisionPrompt) {
      // Awaiting the user's decision. Waiting takes priority over busy/unread.
      clearTimeout(unreadTimers.get(id));
      unreadTimers.delete(id);
      const wasWaiting = sessionWaiting.has(id);
      sessionWaiting.add(id);
      statusDbg('busy-clear', id, 'cause=decision-prompt');
      const wasBusy = sessionBusy.delete(id);
      statusDbg('unread-clear', id, 'cause=decision-prompt');
      const wasUnread = sessionUnread.delete(id);
      if (!wasWaiting || wasBusy || wasUnread) renderSessionList();
      return;
    }
    // New output that is not a decision prompt → leave the waiting state before normal logic runs
    sessionWaiting.delete(id);
    // Exclude Claude Code's busy state: spinner patterns like xxx… (xxx)
    const cliWorking = /\w+…\s*\(/.test(lastLines);
    // Shell prompt
    const promptLike = /(^|[\s\n])(❯|›|▷|\$|>|%|➜)\s*$/.test(lastLines) && !/>\s*[a-zA-Z]/.test(lastLines);
    const shellPrompt = /[\]#$%>❯›]\s*$/.test(lastLines);
    const hasPrompt = (promptLike || shellPrompt) && !cliWorking;

    if (hasPrompt) {
      // Prompt detected → move from busy to waiting-for-input (yellow → green/gray)
      clearTimeout(unreadTimers.get(id));
      unreadTimers.delete(id);
      recentDataBuffer.delete(id);
      statusDbg('busy-clear', id, 'cause=prompt');
      const wasBusy = sessionBusy.delete(id);
      const hadUnread = sessionUnread.has(id);
      // The active session goes straight to gray (the user is watching it); inactive sessions are marked pending (green dot)
      const currentActiveId = termManager.getActiveId();
      if (id !== currentActiveId && !sessionUnread.has(id)) {
        statusDbg('unread-set', id, 'cause=prompt');
        sessionUnread.add(id);
      }
      const nowUnread = sessionUnread.has(id);
      if (wasBusy || hadUnread !== nowUnread) renderSessionList();
    } else {
      // No prompt detected: fall back to an idle timeout (no new output for 15s → yellow → green/gray)
      // Avoids being stuck on the yellow dot forever when the prompt isn't matched
      clearTimeout(unreadTimers.get(id));
      unreadTimers.set(id, function recheckBusy() {
        return setTimeout(() => {
          unreadTimers.delete(id);
          if (!sessionBusy.has(id)) return;
          // Before greening: is the session STILL working? During a work gap (a tool running, or
          // "Waiting for N background agent to finish") there's no NEW output for 3s, but the
          // spinner keeps being repainted. Decay off the LAST REAL working signal instead of re-
          // testing a buffer: if a working chunk arrived within the last ~3.5s the agent is still
          // working (just quiet between repaints) → keep orange and re-check. Once the spinner
          // stops being repainted, no fresh working chunk arrives, the timestamp ages out, and the
          // dot resolves — even though stale spinner text may still sit in some buffer (#34).
          if (Date.now() - (sessionLastWorkingAt.get(id) ?? 0) < 3500) {
            statusDbg('busy-timeout-stillworking', id, 'cause=busy-timeout');
            unreadTimers.set(id, recheckBusy());
            return;
          }
          // No fresh working signal → the agent finished. Resolve the dot.
          recentDataBuffer.delete(id);
          statusDbg('busy-timeout-clear', id, 'cause=busy-timeout');
          sessionBusy.delete(id);
          const currentActiveId = termManager.getActiveId();
          if (id !== currentActiveId) {
            statusDbg('unread-set', id, 'cause=busy-timeout');
            sessionUnread.add(id);
          }
          renderSessionList();
        }, 3000);
      }());
    }
  }
});

window.posse.onTitleUpdate((id, title) => {
  if (sessionTitleLocked.has(id)) return;
  if (sessionTitles.has(id)) {
    sessionTitles.set(id, title);
    renderSessionList();
    updateSessionTitleBar();
  }
});

// Chat session title updates (handled globally so they aren't lost when only ChatView listens)
window.posse.onChatTitleUpdate((id, title) => {
  if (chatSessionTitles.has(id)) {
    chatSessionTitles.set(id, title);
    renderSessionList();
  }
});

window.posse.onPtyExit((id) => {
  const wasActive = getActiveSessionId() === id;
  clearSessionState(id);
  termManager.destroy(id);
  updateEmptyState();
  updateSessionTitleBar();
  scheduleSessionChromeRender(wasActive);
});

// A session was created remotely from mobile; mirror it on the desktop
window.posse.onRemoteCreated((info) => {
  if (sessionTitles.has(info.id)) return;
  const now = Date.now();
  attachPtySession(info, now);
  updateEmptyState();
  renderSessionList();
  updateSessionTitleBar();
  void renderFileTree();
  setTimeout(() => {
    const dims = termManager.getActiveDimensions();
    if (dims) window.posse.resizePty(info.id, dims.cols, dims.rows);
  }, 100);
});

async function restoreDaemonSessions(): Promise<void> {
  try {
    const sessions = await window.posse.getSessions();
    const now = Date.now();
    // Sort by lastActivityMs descending so the most-recently-active session is restored LAST
    // (termManager.create() calls switchTo() internally, so the last-created becomes active).
    // Without this, the daemon's arbitrary iteration order decides which session gets focus on
    // startup — often an old session instead of the user's most recent one.
    const sorted = [...sessions].sort((a, b) =>
      (a.lastActivityMs ?? 0) - (b.lastActivityMs ?? 0)
    );
    for (const info of sorted) {
      if (sessionTitles.has(info.id)) continue;
      attachPtySession(info, now, true);
    }
    updateEmptyState();
    renderSessionList();
    updateSessionTitleBar();
    void renderFileTree();
    setTimeout(() => {
      const activeId = termManager.getActiveId();
      const dims = termManager.getActiveDimensions();
      if (activeId && dims) window.posse.resizePty(activeId, dims.cols, dims.rows);
    }, 100);
  } catch (error) {
    console.error('[Renderer] Failed to restore PTY daemon sessions:', error);
  }
}

async function restoreActiveAcpSessions(): Promise<void> {
  if (activeConnectionIsRemote) return;
  let raw: string | null = null;
  try { raw = localStorage.getItem(LAST_FOREGROUND_SESSION_KEY); } catch { /* ignore */ }
  const foreground = parsePersistedAcpForeground(raw);
  let sessions = loadPersistedActiveAcpSessions();
  if (sessions.length === 0 && foreground) {
    const now = Date.now();
    sessions = [{ ...foreground, createdAt: now, updatedAt: now }];
  }
  if (sessions.length === 0) return;

  sessions.sort((a, b) => a.updatedAt - b.updatedAt);
  const target = sessions.find(item => foreground
    && item.sessionId === foreground.sessionId
    && item.presetCommand === foreground.presetCommand
    && item.cwd === foreground.cwd) || sessions[sessions.length - 1];
  const survivors: PersistedActiveAcpSession[] = [];
  // #82: restore the session the user will actually be looking at first. Loads are gated to
  // a few at a time, so leaving the foreground session in updatedAt order could park it
  // behind a dozen background restores before it becomes interactive.
  const restoreOrder = [target, ...sessions.filter(saved => saved !== target)];
  for (const saved of restoreOrder) {
    try {
      const restored = await tryResumeViaAcp(
        saved.cwd,
        saved.presetCommand,
        saved.sessionId,
        saved.displayName,
        saved.title,
        {
          activate: saved === target,
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt,
        },
      );
      if (restored) survivors.push(saved);
    } catch (error) {
      console.error('[Renderer] Failed to restore ACP session:', saved.sessionId, error);
    }
  }
  writePersistedActiveAcpSessions(survivors);
  if (survivors.length === 0) clearSavedAcpForeground();
}

async function restoreStartupSessions(): Promise<void> {
  await restoreDaemonSessions();
  // ACP sessions are NOT auto-restored on startup. Unlike PTY sessions (which keep their
  // process alive in the daemon), ACP adapters die with the app — so "restoring" them
  // just re-spawns the adapter and calls session/load, which is identical to clicking
  // a Recent Session entry. Skipping this avoids slow startup from loading stale/expired
  // sessions and eliminates "Resource not found" errors on launch.
  // Users can resume any ACP session from the sidebar history on demand.
  await refreshProjectsData();
}

void restoreStartupSessions();

// Remote server info handling: merge pushed/pulled presets
async function handleRemoteServerInfo(info: typeof remoteServerInfo) {
  if (!info) return;
  console.log('[Renderer] Remote server info:', info);
  remoteServerInfo = info;
  renderRemoteServerInfo();
  startPresetSyncTimer();
  
  console.log('[Preset Sync] Remote server started, initiating preset sync');
  await reconcilePresetsWithServer('remote-ready');
}

// Method 1: IPC push (may be lost to a race)
window.posse.onRemoteServerInfo(handleRemoteServerInfo);

// Method 2: the renderer actively pulls after load; server startup and page load both race, so retry briefly.
async function waitForRemoteServerInfo(): Promise<void> {
  for (let i = 0; i < 40 && !remoteServerInfo; i++) {
    const info = await window.posse.getRemoteServerInfo();
    if (info && !remoteServerInfo) {
      await handleRemoteServerInfo(info);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  if (!remoteServerInfo) {
    console.warn('[Preset Sync] Remote server info unavailable after retry, presets may not sync to mobile');
  }
}

void waitForRemoteServerInfo();

// ========== Closed sessions: load on startup + live updates ==========
window.posse.closedSessionsList().then(sessions => {
  closedSessions = sessions;
  renderSessionList();
  void refreshProjectsData();
});
window.posse.onClosedSessionsUpdate((sessions) => {
  closedSessions = sessions;
  renderSessionList();
  void refreshProjectsData();
});

// ========== Closed chat sessions: load on startup + live updates ==========
window.posse.closedChatList().then(sessions => {
  closedChatSessions = sessions;
  renderSessionList();
});
window.posse.onClosedChatUpdate((sessions) => {
  closedChatSessions = sessions;
  renderSessionList();
});

// Listen for file changes (attributed to the currently active session)
window.posse.onFileChange((filename) => {
  const idx = globalRecentFiles.indexOf(filename);
  if (idx !== -1) globalRecentFiles.splice(idx, 1);
  globalRecentFiles.unshift(filename);
  if (globalRecentFiles.length > MAX_RECENT_FILES) {
    globalRecentFiles.length = MAX_RECENT_FILES;
  }
  renderFileStatusbar();
});

// Right-click the statusbar → switch editor
fileStatusbar.addEventListener('contextmenu', async (e) => {
  e.preventDefault();
  await selectEditor();
});

async function selectEditor(): Promise<void> {
  const editorPath = await window.posse.filewatcherSelectEditor();
  if (editorPath) {
    currentEditorName = editorPath.split(/[/\\]/).pop()?.replace(/\.(app|exe)$/, '') || editorPath;
    updateEditorStatusbar();
  }
}

function updateEditorStatusbar(): void {
  const icon = document.getElementById('file-statusbar-icon')!;
  if (currentEditorName) {
    icon.title = `Editor: ${currentEditorName} (right-click to change)`;
  } else {
    icon.title = 'Click to select an editor';
  }
}

function renderFileStatusbar(): void {
  fileStatusbarFiles.innerHTML = '';
  const files = globalRecentFiles;
  // #106: no "Waiting for file changes..." placeholder — hide the whole bar until the
  // watcher has produced a file. The watcher itself is untouched; the bar reappears on
  // the first real file event.
  if (files.length === 0) {
    fileStatusbar.classList.add('file-statusbar-empty');
    return;
  }
  fileStatusbar.classList.remove('file-statusbar-empty');
  for (const filePath of files) {
    const item = document.createElement('span');
    item.className = 'file-statusbar-item';
    item.textContent = filePath;
    item.title = filePath;
    item.addEventListener('click', async () => {
      if (!currentCwd) return;
      if (!currentEditorName) {
        await selectEditor();
        if (!currentEditorName) return;
      }
      window.posse.filewatcherOpen(currentCwd + '/' + filePath);
    });
    fileStatusbarFiles.appendChild(item);
  }
}

// On startup, if a working directory already exists, start watching it
if (currentCwd) {
  startFileWatcher(currentCwd);
}
void renderFileTree();

// On startup, load the saved editor preference
window.posse.filewatcherGetEditor().then((editorPath) => {
  if (editorPath) {
    currentEditorName = editorPath.split(/[/\\]/).pop()?.replace(/\.(app|exe)$/, '') || editorPath;
    updateEditorStatusbar();
  }
});

// Refresh the relative time display every 60 seconds
setInterval(() => {
  if (sessionTitles.size > 0) renderSessionList();
}, 60000);

// The active cwd's git branch can change (user checks out a new branch in the terminal).
// Periodically re-fetch just the active cwd's branch; fetchBranch repaints only when it changed.
setInterval(() => {
  const cwd = getActiveSessionCwd();
  if (cwd) void fetchBranch(cwd, /*repaint*/ true);
}, 20000);

// The working tree can become dirty/clean as the user works in a terminal (#31). Coarsely
// re-check all known projects on an interval — NOT in the render loop. fetchDirty repaints
// only when a value changed and is a no-op on remote connections.
setInterval(() => { refreshDirtyForVisibleProjects(); }, 20000);
// Also refresh on window focus (the user likely committed/changed files in another app/terminal).
window.addEventListener('focus', () => { statusDbg('focus', termManager.getActiveId() || ''); refreshDirtyForVisibleProjects(); });
// First pass shortly after load so badges/title populate without waiting a full interval.
setTimeout(() => { refreshDirtyForVisibleProjects(); }, 1500);

// ========== Status-dot debug logger: fetch enabled state ONCE at startup ==========
// When the flag is on (POSSE_STATUS_DEBUG=1 or ~/.posse-debug/ON exists), statusDbg() starts
// writing to ~/.posse-debug/status.log. Toggling ON at runtime requires reopening Posse so the
// renderer re-fetches this value.
window.posse.debugStatusEnabled().then((v) => { STATUS_DBG = v; }).catch(() => { /* default OFF */ });

// ========== ACP event listeners ==========
const ACP_SIDEBAR_RENDER_INTERVAL_MS = 250;
let acpSidebarRenderTimer: number | null = null;
let lastAcpSidebarRenderAt = 0;

function scheduleAcpSidebarRender(): void {
  if (acpSidebarRenderTimer !== null) return;
  const elapsed = Date.now() - lastAcpSidebarRenderAt;
  const delay = Math.max(0, ACP_SIDEBAR_RENDER_INTERVAL_MS - elapsed);
  acpSidebarRenderTimer = window.setTimeout(() => {
    acpSidebarRenderTimer = null;
    lastAcpSidebarRenderAt = Date.now();
    renderSessionList();
  }, delay);
}

window.posse.onAcpUpdate((id, update) => {
  const view = acpViews.get(id);
  if (view) view.handleUpdate(update);
  durableAcpSessionIds.add(id);
  // Update session recency timestamp so sidebar sort treats ACP sessions like PTY ones
  sessionUpdateTimes.set(id, Date.now());
  schedulePersistActiveAcpSession(id);
  if (activeAcpId === id) saveAcpForeground(id);
  scheduleAcpSidebarRender();
});

window.posse.onAcpStatus((id, info) => {
  const view = acpViews.get(id);
  if (view) view.handleStatus(info);
  // Update sidebar status indicators for ACP sessions
  if (info.status === 'prompting') {
    sessionBusy.add(id);
    renderSessionList();
  } else if (info.status === 'idle' || info.status === 'error' || info.status === 'closed') {
    sessionBusy.delete(id);
    renderSessionList();
  }
  // When an ACP session closes, clean up the view and switch away
  if (info.status === 'closed' || info.status === 'error') {
    if (info.status === 'closed') {
      removePersistedActiveAcpSession(id);
      const v = acpViews.get(id);
      if (v) v.getElement().remove();
      acpViews.delete(id);
      acpSessionIds.delete(id);
      if (activeAcpId === id) {
        activeAcpId = null;
        switchToTerminal(true);
      }
      clearSessionState(id);
      updateEmptyState();
      updateSessionTitleBar();
      removeSessionRowsInPlace([id]);
      scheduleSessionChromeRender(true);
    }
  }
});

// Permission request from agent → forward to the ACP session view
window.posse.onAcpPermission((id, request) => {
  const view = acpViews.get(id);
  if (view) view.showPermissionPrompt(request.toolCallId, request.toolName, request.options);
});

// ========== Sidebar arrow-key session switching ==========

// Switch to the previous/next session relative to the active one (skipping non-navigable items like closed ones)
function navigateSession(direction: 'up' | 'down'): void {
  const items = sessionList.querySelectorAll<HTMLElement>('.nav-session');
  if (items.length === 0) return;

  // Collect only navigable items (those with data-session-id; closed/history rows are skipped)
  const navigable = Array.from(items).filter(el => el.dataset.sessionId);
  if (navigable.length === 0) return;

  // Find the active item's index in the navigable list
  let activeIdx = -1;
  for (let i = 0; i < navigable.length; i++) {
    if (navigable[i].classList.contains('active')) {
      activeIdx = i;
      break;
    }
  }

  // Compute the target index
  let targetIdx: number;
  if (activeIdx === -1) {
    targetIdx = direction === 'down' ? 0 : navigable.length - 1;
  } else {
    targetIdx = direction === 'down' ? activeIdx + 1 : activeIdx - 1;
  }

  if (targetIdx < 0 || targetIdx >= navigable.length) return;

  const targetItem = navigable[targetIdx];
  const sessionId = targetItem.dataset.sessionId!;
  const sessionType = targetItem.dataset.sessionType;

  // Trigger the switch
  if (sessionType === 'chat') {
    switchToTerminal();
    switchToChat(sessionId);
  } else {
    switchSession(sessionId);
  }

  // Scroll into view
  targetItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

// renderSessionList tags each session-item with data attributes
// (the PTY and Chat rendering at the end of renderSessionList already wire click handlers;
//  sessionId and sessionType are marked when the DOM is created)

// Global keyboard listener: intercept up/down arrows when the sidebar has focus
sessionList.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    navigateSession(e.key === 'ArrowUp' ? 'up' : 'down');
  }
});

// Make sessionList focusable (required for arrow navigation)
sessionList.setAttribute('tabindex', '0');

window.posse.onCloseCurrentSession(() => {
  void closeCurrentSession();
});

// ========== Host switcher (remote host add / switch) ==========
// Minimal MVP: a topbar button shows the active connection's label; clicking opens a small
// menu of connections (Local + remotes) with an "active" check plus an "Add remote…" item.
// Switching active makes the main process re-route projects:list / file IPC to that host;
// connection:changed then refreshes the navigator + file tree so the sidebar reflects it.
const hostSwitcherBtn = document.getElementById('host-switcher-btn');
const hostSwitcherLabel = document.getElementById('host-switcher-label');

// "Use my Claude subscription" for new REMOTE sessions. Only meaningful when the active
// connection is remote AND a subscription token is stored. When true, createPty is asked
// to inject CLAUDE_CODE_OAUTH_TOKEN on the remote (main process gates this to remote-only).
let useSubscriptionForNew = false;
let activeConnectionIsRemote = false;
let subscriptionTokenIsSet = false;

// #124: this window's bound connection id. Used to build the connection-scoped PTY
// session identity (`<connectionId>\0<sessionId>`) that main matches against the
// focused window's selected session for desktop-alert suppression. ACP ids are
// globally unique so they are passed through unmodified.
let currentWindowConnectionId: string | null = null;

// Whether the "Use my Claude subscription" toggle is applicable in the current state.
function subscriptionToggleApplicable(): boolean {
  return activeConnectionIsRemote && subscriptionTokenIsSet;
}

// The effective useSubscription flag for a NEW agent session: only when the toggle is on
// AND it's applicable (remote + token set). Main process re-gates this to remote-only.
function useSubscriptionFlag(): boolean {
  return useSubscriptionForNew && subscriptionToggleApplicable();
}

async function refreshSubscriptionState(): Promise<void> {
  try {
    const list = await window.posse.connectionsList();
    const active = list.find((c) => c.active) || list[0];
    activeConnectionIsRemote = !!active && active.kind === 'remote';
    // #124: track this window's bound connection id so PTY session identities can be
    // built connection-scoped (`<connectionId>\0<sessionId>`), matching main's
    // connectionSessionKey. Falls back to 'local' (the LOCAL_CONNECTION_ID constant)
    // when no connection is active yet.
    currentWindowConnectionId = active ? active.id : 'local';
  } catch {
    activeConnectionIsRemote = false;
    currentWindowConnectionId = null;
  }
  try {
    const status = await window.posse.subscriptionTokenStatus();
    subscriptionTokenIsSet = !!status.set;
  } catch {
    subscriptionTokenIsSet = false;
  }
  if (!subscriptionToggleApplicable()) useSubscriptionForNew = false;
}

async function refreshHostSwitcherLabel(): Promise<void> {
  try {
    const list = await window.posse.connectionsList();
    const active = list.find((c) => c.active) || list[0];
    if (hostSwitcherLabel) hostSwitcherLabel.textContent = active ? active.label : 'Local';
    const nextRemote = active && active.kind === 'remote' ? active.label : '';
    if (nextRemote !== currentRemoteHostLabel) {
      // Connection changed → drop the local-git dirty cache (a remote cwd has no local git,
      // and switching back to local should re-verify rather than show a stale flag) (#31).
      dirtyCache.clear();
    }
    currentRemoteHostLabel = nextRemote;
  } catch {
    if (hostSwitcherLabel) hostSwitcherLabel.textContent = 'Local';
    currentRemoteHostLabel = '';
  }
  updateSessionTitleBar();
  refreshDirtyForVisibleProjects();
}

function closeHostMenu(): void {
  document.getElementById('host-switcher-menu')?.remove();
  document.removeEventListener('click', onHostMenuOutsideClick, true);
}

function onHostMenuOutsideClick(e: MouseEvent): void {
  const menu = document.getElementById('host-switcher-menu');
  if (menu && !menu.contains(e.target as Node) && e.target !== hostSwitcherBtn && !hostSwitcherBtn?.contains(e.target as Node)) {
    closeHostMenu();
  }
}

async function openHostMenu(): Promise<void> {
  closeHostMenu();
  if (!hostSwitcherBtn) return;
  let list: Array<{ id: string; label: string; kind: 'local' | 'remote'; active: boolean }> = [];
  try { list = await window.posse.connectionsList(); } catch { /* ignore */ }

  const menu = document.createElement('div');
  menu.id = 'host-switcher-menu';
  menu.className = 'host-switcher-menu';
  const rect = hostSwitcherBtn.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.left = `${rect.left}px`;

  for (const c of list) {
    const item = document.createElement('div');
    item.className = 'host-switcher-item' + (c.active ? ' active' : '');
    const check = document.createElement('span');
    check.className = 'host-switcher-check';
    check.textContent = c.active ? '✓' : '';
    const name = document.createElement('span');
    name.className = 'host-switcher-name';
    name.textContent = c.label;
    item.appendChild(check);
    item.appendChild(name);
    // "Open this host in a new window" — spawns a second window bound to this connection so
    // multiple hosts run in parallel (each window stays "one host").
    const newWin = document.createElement('button');
    newWin.className = 'host-switcher-newwin';
    newWin.title = 'Open this host in a new window';
    newWin.textContent = '⧉';
    newWin.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      closeHostMenu();
      const res = await window.posse.windowOpenWithConnection(c.id);
      if (!res.ok) console.error('open-with-connection failed', res.error);
    });
    item.appendChild(newWin);
    if (c.kind === 'remote') {
      const rm = document.createElement('button');
      rm.className = 'host-switcher-remove';
      rm.title = 'Remove this host';
      rm.textContent = '×';
      rm.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await window.posse.connectionsRemove(c.id);
        await openHostMenu();
        await refreshHostSwitcherLabel();
      });
      item.appendChild(rm);
    }
    item.addEventListener('click', async () => {
      closeHostMenu();
      if (c.active) return;
      // Bind THIS window to the chosen host (in-window switch). connection:changed then
      // refreshes this window's navigator + file tree.
      const res = await window.posse.connectionsBindWindow(c.id);
      if (!res.ok) { console.error('bind-window failed', res.error); return; }
      await refreshHostSwitcherLabel();
    });
    menu.appendChild(item);
  }

  // Version check + re-bootstrap for the active remote connection. Compares the remote
  // backend's version to the app's version; if mismatched (and the connection was bootstrapped
  // via SSH), offers to re-bootstrap with the current app version (coexist-drain: live 24/7
  // sessions on the old version keep running; new sessions land on the new version).
  const activeConn = list.find((c) => c.active);
  if (activeConn && activeConn.kind === 'remote') {
    const versionItem = document.createElement('div');
    versionItem.className = 'host-switcher-item host-switcher-version';
    versionItem.innerHTML = '<span class="host-switcher-check">⟳</span><span class="host-switcher-name">Check backend version…</span>';
    versionItem.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      try {
        const res = await window.posse.connectionsCheckVersion(activeConn.id);
        if (!res.ok) {
          void showVersionResult(activeConn.label, `Check failed: ${res.error || 'unknown error'}`);
          return;
        }
        if (res.matched) {
          void showVersionResult(activeConn.label, `Up to date (v${res.remoteVersion}).`);
        } else if (res.canRebootstrap) {
          void showVersionMismatchDialog(activeConn, res.remoteVersion || 'unknown', res.appVersion || 'unknown');
        } else {
          void showVersionResult(activeConn.label, `Version mismatch (remote: ${res.remoteVersion}, app: ${res.appVersion}). Re-bootstrap unavailable (manual add).`);
        }
      } catch (err) {
        void showVersionResult(activeConn.label, `Check failed: ${(err as Error).message}`);
      }
    });
    menu.appendChild(versionItem);
  }

  const addItem = document.createElement('div');
  addItem.className = 'host-switcher-item host-switcher-add';
  addItem.innerHTML = '<span class="host-switcher-check">+</span><span class="host-switcher-name">Add remote…</span>';
  addItem.addEventListener('click', () => {
    closeHostMenu();
    void openAddRemoteDialog();
  });
  menu.appendChild(addItem);

  const bootstrapItem = document.createElement('div');
  bootstrapItem.className = 'host-switcher-item host-switcher-add';
  bootstrapItem.innerHTML = '<span class="host-switcher-check">+</span><span class="host-switcher-name">Bootstrap an SSH host…</span>';
  bootstrapItem.addEventListener('click', () => {
    closeHostMenu();
    void openBootstrapSshDialog();
  });
  menu.appendChild(bootstrapItem);

  await refreshSubscriptionState();

  // "Use my Claude subscription" toggle — only when active connection is remote AND a token
  // is stored. Toggles whether NEW remote sessions inject CLAUDE_CODE_OAUTH_TOKEN.
  if (subscriptionToggleApplicable()) {
    const toggle = document.createElement('div');
    toggle.className = 'host-switcher-item' + (useSubscriptionForNew ? ' active' : '');
    toggle.innerHTML = `<span class="host-switcher-check">${useSubscriptionForNew ? '✓' : ''}</span><span class="host-switcher-name">Use my Claude subscription (new sessions)</span>`;
    toggle.addEventListener('click', (ev) => {
      ev.stopPropagation();
      useSubscriptionForNew = !useSubscriptionForNew;
      void openHostMenu();
    });
    menu.appendChild(toggle);
  }

  // Manage the stored Claude subscription token (paste from `claude setup-token`).
  const tokenItem = document.createElement('div');
  tokenItem.className = 'host-switcher-item host-switcher-add';
  const tokenLabel = subscriptionTokenIsSet ? 'Claude subscription token (set ✓)…' : 'Claude subscription token…';
  tokenItem.innerHTML = `<span class="host-switcher-check">⚿</span><span class="host-switcher-name">${tokenLabel}</span>`;
  tokenItem.addEventListener('click', () => {
    closeHostMenu();
    void openSubscriptionTokenDialog();
  });
  menu.appendChild(tokenItem);

  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener('click', onHostMenuOutsideClick, true), 0);
}

function openAddRemoteDialog(): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Add Remote Host</h3>
      <div class="preset-form">
        <div class="preset-form-field">
          <label>Label</label>
          <input type="text" id="remote-label-input" placeholder="e.g. my-mac" />
        </div>
        <div class="preset-form-field">
          <label>Base URL</label>
          <input type="text" id="remote-url-input" placeholder="http://100.x.y.z:9800" />
        </div>
        <div class="preset-form-field">
          <label>Token</label>
          <input type="text" id="remote-token-input" placeholder="remote-server access token" />
        </div>
        <div class="preset-form-error" id="remote-add-error" style="color:var(--danger);min-height:16px;font-size:12px"></div>
      </div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" style="background:var(--accent)">Connect</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const labelInput = dialog.querySelector('#remote-label-input') as HTMLInputElement;
    const urlInput = dialog.querySelector('#remote-url-input') as HTMLInputElement;
    const tokenInput = dialog.querySelector('#remote-token-input') as HTMLInputElement;
    const errorEl = dialog.querySelector('#remote-add-error') as HTMLElement;
    const connectBtn = dialog.querySelector('.btn-close-confirm') as HTMLButtonElement;
    urlInput.focus();

    const cleanup = () => { overlay.remove(); resolve(); };

    const onConnect = async () => {
      const baseUrl = urlInput.value.trim();
      const token = tokenInput.value.trim();
      if (!baseUrl || !token) {
        urlInput.style.borderColor = baseUrl ? '' : 'var(--danger)';
        tokenInput.style.borderColor = token ? '' : 'var(--danger)';
        return;
      }
      connectBtn.disabled = true;
      connectBtn.textContent = 'Connecting…';
      errorEl.textContent = '';
      const res = await window.posse.connectionsAdd({ label: labelInput.value.trim(), baseUrl, token });
      if (!res.ok) {
        errorEl.textContent = res.error || 'Failed to connect';
        connectBtn.disabled = false;
        connectBtn.textContent = 'Connect';
        return;
      }
      await refreshHostSwitcherLabel();
      cleanup();
    };

    dialog.querySelector('.btn-cancel')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(); });
    connectBtn.addEventListener('click', () => { void onConnect(); });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Enter') { void onConnect(); }
      if (e.key === 'Escape') cleanup();
    };
    labelInput.addEventListener('keydown', onKey);
    urlInput.addEventListener('keydown', onKey);
    tokenInput.addEventListener('keydown', onKey);
  });
}

// Paste/save/clear the Claude subscription OAuth token (from `claude setup-token`).
// The token is stored in the main process (file mode 0600); the renderer only ever sees
// { set, maskedSuffix } — never the full token after it's saved.
function openSubscriptionTokenDialog(): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Claude Subscription Token</h3>
      <div class="preset-form">
        <div class="preset-form-field" style="font-size:12px;color:var(--text-secondary);line-height:1.5">
          Run <code>claude setup-token</code> in a terminal, then paste the token here.
          It lets remote agents use your Claude subscription (truly 24/7).
        </div>
        <div class="preset-form-field">
          <label>Status</label>
          <div id="sub-token-status" style="font-size:13px"></div>
        </div>
        <div class="preset-form-field">
          <label>Token</label>
          <input type="password" id="sub-token-input" placeholder="paste token from claude setup-token" autocomplete="off" />
        </div>
        <div class="preset-form-error" id="sub-token-error" style="color:var(--danger);min-height:16px;font-size:12px"></div>
      </div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Close</button>
        <button class="btn-sub-clear" style="background:var(--danger)">Clear</button>
        <button class="btn-sub-save" style="background:var(--accent)">Save</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const statusEl = dialog.querySelector('#sub-token-status') as HTMLElement;
    const tokenInput = dialog.querySelector('#sub-token-input') as HTMLInputElement;
    const errorEl = dialog.querySelector('#sub-token-error') as HTMLElement;
    const saveBtn = dialog.querySelector('.btn-sub-save') as HTMLButtonElement;
    const clearBtn = dialog.querySelector('.btn-sub-clear') as HTMLButtonElement;
    tokenInput.focus();

    const cleanup = () => { overlay.remove(); void refreshSubscriptionState(); resolve(); };

    const renderStatus = (s: { set: boolean; maskedSuffix?: string }) => {
      statusEl.textContent = s.set
        ? `Set ✓ (…${s.maskedSuffix || ''})`
        : 'Not set';
      clearBtn.style.display = s.set ? '' : 'none';
    };

    void window.posse.subscriptionTokenStatus().then(renderStatus).catch(() => renderStatus({ set: false }));

    const onSave = async () => {
      const token = tokenInput.value.trim();
      if (!token) { errorEl.textContent = 'Paste a token first.'; return; }
      errorEl.textContent = '';
      saveBtn.disabled = true;
      const res = await window.posse.subscriptionTokenSet(token);
      saveBtn.disabled = false;
      if (!res.ok) { errorEl.textContent = res.error || 'Failed to save'; return; }
      tokenInput.value = '';
      if (res.status) renderStatus(res.status);
    };

    const onClear = async () => {
      errorEl.textContent = '';
      const res = await window.posse.subscriptionTokenClear();
      if (!res.ok) { errorEl.textContent = res.error || 'Failed to clear'; return; }
      tokenInput.value = '';
      if (res.status) renderStatus(res.status);
    };

    dialog.querySelector('.btn-cancel')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(); });
    saveBtn.addEventListener('click', () => { void onSave(); });
    clearBtn.addEventListener('click', () => { void onClear(); });
    tokenInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { void onSave(); }
      if (e.key === 'Escape') cleanup();
    });
  });
}

// Pick a host from ~/.ssh/config, then deploy + start the headless backend on it and connect.
// One-click version of "Add remote" — no manual URL/token entry; the bootstrap produces both.
function openBootstrapSshDialog(): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Bootstrap an SSH Host</h3>
      <div class="preset-form">
        <div class="preset-form-field">
          <label>SSH Host (from ~/.ssh/config)</label>
          <select id="bootstrap-host-select"></select>
        </div>
        <div class="preset-form-status" id="bootstrap-status" style="min-height:16px;font-size:12px;color:var(--text-secondary)"></div>
        <div class="preset-form-error" id="bootstrap-error" style="color:var(--danger);min-height:16px;font-size:12px"></div>
      </div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" style="background:var(--accent)">Bootstrap &amp; Connect</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);

    const select = dialog.querySelector('#bootstrap-host-select') as HTMLSelectElement;
    const statusEl = dialog.querySelector('#bootstrap-status') as HTMLElement;
    const errorEl = dialog.querySelector('#bootstrap-error') as HTMLElement;
    const goBtn = dialog.querySelector('.btn-close-confirm') as HTMLButtonElement;

    const cleanup = () => { overlay.remove(); resolve(); };

    void (async () => {
      try {
        const hosts = await window.posse.sshListHosts();
        if (!hosts.length) {
          select.innerHTML = '<option value="">(no hosts in ~/.ssh/config)</option>';
          goBtn.disabled = true;
          return;
        }
        select.innerHTML = hosts
          .map((h) => `<option value="${h.host}">${h.host}${h.hostName ? ` (${h.hostName})` : ''}</option>`)
          .join('');
      } catch {
        errorEl.textContent = 'Failed to read ~/.ssh/config';
        goBtn.disabled = true;
      }
    })();

    const onGo = async () => {
      const host = select.value.trim();
      if (!host) return;
      goBtn.disabled = true;
      goBtn.textContent = 'Bootstrapping…';
      errorEl.textContent = '';
      statusEl.textContent = `Deploying backend to ${host} (this can take a minute)…`;
      const res = await window.posse.connectionsBootstrapSshHost(host);
      if (!res.ok) {
        errorEl.textContent = res.error || 'Bootstrap failed';
        statusEl.textContent = '';
        goBtn.disabled = false;
        goBtn.textContent = 'Bootstrap & Connect';
        return;
      }
      await refreshHostSwitcherLabel();
      cleanup();
    };

    dialog.querySelector('.btn-cancel')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(); });
    goBtn.addEventListener('click', () => { void onGo(); });
    dialog.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Escape') cleanup(); });
  });
}

/** Simple OK dialog showing a version-check result (no action). */
function showVersionResult(hostLabel: string, message: string): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>${hostLabel}</h3>
      <div style="font-size:13px;color:var(--text-secondary);line-height:1.5">${message}</div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-close-confirm" style="background:var(--accent)">OK</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const cleanup = () => { overlay.remove(); resolve(); };
    dialog.querySelector('.btn-close-confirm')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(); });
    dialog.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Escape') cleanup(); });
  });
}

/** Version mismatch dialog — offers to re-bootstrap the remote backend with the current app version. */
function showVersionMismatchDialog(conn: { id: string; label: string }, remoteVersion: string, appVersion: string): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'confirm-overlay';
    const dialog = document.createElement('div');
    dialog.className = 'confirm-dialog';
    dialog.innerHTML = `
      <h3>Update Remote Backend</h3>
      <div style="font-size:13px;color:var(--text-secondary);line-height:1.5">
        <strong>${conn.label}</strong> is running backend v${remoteVersion}, but your app expects v${appVersion}.<br><br>
        Re-bootstrap will deploy the current backend alongside the old one (coexist). Live 24/7 sessions keep running on the old version; new sessions use v${appVersion}.
      </div>
      <div class="preset-form-error" id="rebootstrap-error" style="color:var(--danger);min-height:16px;font-size:12px"></div>
      <div class="confirm-buttons" style="margin-top:16px">
        <button class="btn-cancel">Cancel</button>
        <button class="btn-close-confirm" style="background:var(--accent)">Re-bootstrap</button>
      </div>`;
    overlay.appendChild(dialog);
    document.body.appendChild(overlay);
    const errorEl = dialog.querySelector('#rebootstrap-error') as HTMLElement;
    const goBtn = dialog.querySelector('.btn-close-confirm') as HTMLButtonElement;
    const cleanup = () => { overlay.remove(); resolve(); };
    const onGo = async () => {
      goBtn.disabled = true;
      goBtn.textContent = 'Re-bootstrapping…';
      errorEl.textContent = '';
      const res = await window.posse.connectionsRebootstrap(conn.id);
      if (!res.ok) {
        errorEl.textContent = res.error || 'Re-bootstrap failed';
        goBtn.disabled = false;
        goBtn.textContent = 'Re-bootstrap';
        return;
      }
      await refreshHostSwitcherLabel();
      cleanup();
    };
    dialog.querySelector('.btn-cancel')!.addEventListener('click', cleanup);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) cleanup(); });
    goBtn.addEventListener('click', () => { void onGo(); });
    dialog.addEventListener('keydown', (e) => { if ((e as KeyboardEvent).key === 'Escape') cleanup(); });
  });
}

if (hostSwitcherBtn) {
  hostSwitcherBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (document.getElementById('host-switcher-menu')) closeHostMenu();
    else void openHostMenu();
  });
}

// ========== Application Settings ==========

const toolbarSettingsBtn = document.getElementById('toolbar-settings-btn') as HTMLButtonElement | null;

function updateConversationPreferences(next: ConversationPreferences): void {
  conversationPreferences = { ...next };
  saveConversationPreferences(conversationPreferences);
  for (const view of acpViews.values()) view.setConversationPreferences(conversationPreferences);
}

async function openSettingsDialog(): Promise<void> {
  const existing = document.getElementById('app-settings-overlay');
  if (existing) return;

  // #124: main owns persisted desktop-alert policy; default ON if IPC is unavailable.
  let desktopAlertsEnabled = true;
  try { desktopAlertsEnabled = await window.posse.desktopAlertsGetEnabled(); }
  catch { /* Settings remains usable even if the policy read fails. */ }
  // ACP mode policy (server-side persisted). Default ON.
  let acpModeEnabled = true;
  try { acpModeEnabled = await window.posse.acpModeGet(); }
  catch { /* Settings remains usable even if the policy read fails. */ }
  // The async policy read may have raced another Settings open.
  if (document.getElementById('app-settings-overlay')) return;

  const overlay = document.createElement('div');
  overlay.id = 'app-settings-overlay';
  overlay.className = 'settings-dialog__overlay';

  const dialog = document.createElement('section');
  dialog.className = 'settings-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'settings-dialog-title');
  dialog.innerHTML = `
    <header class="settings-dialog__header">
      <div>
        <h2 id="settings-dialog-title">Settings</h2>
        <p>Preferences for this Posse installation.</p>
      </div>
      <button type="button" class="settings-dialog__close" aria-label="Close settings" title="Close">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </header>
    <div class="settings-dialog__body">
      <section class="settings-section" aria-labelledby="settings-conversation-title">
        <div class="settings-section__heading">
          <h3 id="settings-conversation-title">Conversation</h3>
          <p>Choose how much agent activity is shown when a conversation opens.</p>
        </div>
        <label class="settings-toggle">
          <span class="settings-toggle__copy">
            <span class="settings-toggle__title">Expand thoughts by default</span>
            <span class="settings-toggle__description">Show reasoning details without opening each Thought row.</span>
          </span>
          <input type="checkbox" data-setting="thoughts" ${conversationPreferences.expandThoughtsByDefault ? 'checked' : ''}>
          <span class="settings-toggle__control" aria-hidden="true"></span>
        </label>
        <label class="settings-toggle">
          <span class="settings-toggle__copy">
            <span class="settings-toggle__title">Expand tool activity by default</span>
            <span class="settings-toggle__description">Show command and tool output as soon as it arrives.</span>
          </span>
          <input type="checkbox" data-setting="tools" ${conversationPreferences.expandToolsByDefault ? 'checked' : ''}>
          <span class="settings-toggle__control" aria-hidden="true"></span>
        </label>
      </section>
      <section class="settings-section" aria-labelledby="settings-agent-sessions-title">
        <div class="settings-section__heading">
          <h3 id="settings-agent-sessions-title">Agent sessions</h3>
          <p>Choose how supported agents (Claude, Codex, Copilot, Kiro, OpenCode) open.</p>
        </div>
        <label class="settings-toggle">
          <span class="settings-toggle__copy">
            <span class="settings-toggle__title">Use structured ACP view</span>
            <span class="settings-toggle__description">When on, supported agents open in the structured session view. Turn off to always open them as raw terminals.</span>
          </span>
          <input type="checkbox" data-setting="use-acp" ${acpModeEnabled ? 'checked' : ''}>
          <span class="settings-toggle__control" aria-hidden="true"></span>
        </label>
      </section>
      <section class="settings-section" aria-labelledby="settings-notifications-title">
        <div class="settings-section__heading">
          <h3 id="settings-notifications-title">Notifications</h3>
          <p>Control local desktop completion alerts. Phone push and iMessage stay enabled.</p>
        </div>
        <label class="settings-toggle">
          <span class="settings-toggle__copy">
            <span class="settings-toggle__title">Desktop alerts</span>
            <span class="settings-toggle__description">Show native notifications with one OS-controlled sound when an agent needs attention.</span>
          </span>
          <input type="checkbox" data-setting="desktop-alerts" ${desktopAlertsEnabled ? 'checked' : ''}>
          <span class="settings-toggle__control" aria-hidden="true"></span>
        </label>
      </section>
    </div>`;

  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  const closeButton = dialog.querySelector<HTMLButtonElement>('.settings-dialog__close');
  const thoughtInput = dialog.querySelector<HTMLInputElement>('[data-setting="thoughts"]');
  const toolInput = dialog.querySelector<HTMLInputElement>('[data-setting="tools"]');
  const useAcpInput = dialog.querySelector<HTMLInputElement>('[data-setting="use-acp"]');
  const desktopAlertsInput = dialog.querySelector<HTMLInputElement>('[data-setting="desktop-alerts"]');

  const cleanup = (): void => {
    overlay.remove();
    toolbarSettingsBtn?.focus();
  };

  closeButton?.addEventListener('click', cleanup);
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) cleanup();
  });
  thoughtInput?.addEventListener('change', () => {
    updateConversationPreferences({
      ...conversationPreferences,
      expandThoughtsByDefault: thoughtInput.checked,
    });
  });
  toolInput?.addEventListener('change', () => {
    updateConversationPreferences({
      ...conversationPreferences,
      expandToolsByDefault: toolInput.checked,
    });
  });
  useAcpInput?.addEventListener('change', async () => {
    const requested = useAcpInput.checked;
    const saved = await window.posse.acpModeSet(requested);
    if (saved) {
      useAcpForEligibleAgents = requested;
    } else {
      useAcpInput.checked = !requested;
    }
  });
  desktopAlertsInput?.addEventListener('change', async () => {
    const requested = desktopAlertsInput.checked;
    const saved = await window.posse.desktopAlertsSetEnabled(requested);
    // Persist failure: immediately restore the checkbox to the known policy value.
    if (!saved) desktopAlertsInput.checked = !requested;
  });

  dialog.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      cleanup();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>('button, input, [tabindex]:not([tabindex="-1"])'));
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  thoughtInput?.focus();
}

toolbarSettingsBtn?.addEventListener('click', openSettingsDialog);

// When the active connection changes (switch / add / remove), refetch the navigator + file
// tree so the sidebar reflects the new host's sessions and the file panel reroots.
window.posse.onConnectionChanged((id) => {
  currentWindowConnectionId = id || null;
  // #124: connection changed — the previously-selected session belongs to the old
  // connection, so clear suppression. The new selection will be reported on the
  // next switchSession call.
  window.posse.notifySelectedSession(null);
  // Clear the local project selection — the new connection's sessions/projects are
  // independent, so the old selectedProjectPath would be sent to the new backend
  // (e.g. remote fsList) where that path doesn't exist, yielding an empty file tree.
  selectedProjectPath = null;
  void refreshHostSwitcherLabel();
  void refreshSubscriptionState().then(updateTransferAffordances);
  void refreshProjectsData();
  void renderFileTree();
});

void refreshHostSwitcherLabel();
void refreshSubscriptionState().then(updateTransferAffordances);

// ========== Mobile Access collapse toggle ==========

const MOBILE_ACCESS_EXPANDED_KEY = 'posse_mobile_access_expanded';
const remoteInfoToggleEl = document.getElementById('remote-info-toggle');
const remoteInfoBodyEl = document.getElementById('remote-info-body');

function applyMobileAccessExpanded(expanded: boolean): void {
  if (!remoteInfoToggleEl || !remoteInfoBodyEl) return;
  remoteInfoToggleEl.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  remoteInfoBodyEl.hidden = !expanded;
}

if (remoteInfoToggleEl && remoteInfoBodyEl) {
  const stored = localStorage.getItem(MOBILE_ACCESS_EXPANDED_KEY) === 'true';
  applyMobileAccessExpanded(stored);

  remoteInfoToggleEl.addEventListener('click', () => {
    const next = remoteInfoToggleEl.getAttribute('aria-expanded') !== 'true';
    applyMobileAccessExpanded(next);
    localStorage.setItem(MOBILE_ACCESS_EXPANDED_KEY, next ? 'true' : 'false');
    // Re-render so the QR is (re)generated if server info arrived while collapsed.
    if (next) renderRemoteServerInfo();
  });
}

// ========== Footer interactions ==========

// GitHub link
document.getElementById('footer-github')!.addEventListener('click', (e) => {
  e.preventDefault();
  window.posse.openUrl('https://github.com/Fei2-Labs/posse');
});

// Check for updates — queries GitHub for the latest commit on this build's branch.
const updateCheckEl = document.getElementById('footer-update-check') as HTMLAnchorElement | null;
if (updateCheckEl) {
  let updateChecking = false;
  updateCheckEl.addEventListener('click', async (e) => {
    e.preventDefault();
    if (updateChecking) return;
    updateChecking = true;
    const originalText = updateCheckEl.textContent;
    updateCheckEl.textContent = 'Checking…';
    try {
      const res = await window.posse.checkForUpdates();
      if (!res.ok) {
        showBriefNotice(`Couldn't check for updates (offline?): ${res.error || 'unknown error'}`);
      } else if (res.upToDate) {
        showBriefNotice('✓ Up to date');
      } else if (typeof res.behindBy === 'number' && res.behindBy > 0) {
        showBriefNotice(`⬆ Update available — ${res.behindBy} new commit${res.behindBy === 1 ? '' : 's'}. Pull & rebuild: git pull && npm run build:mac`);
        if (res.latestUrl) window.posse.openUrl(res.latestUrl);
      } else {
        // Can't compare (local-only / dirty build not on remote).
        showBriefNotice('Local build — can\'t compare against the remote. Pull & rebuild to be sure.');
        if (res.latestUrl) window.posse.openUrl(res.latestUrl);
      }
    } catch {
      showBriefNotice('Couldn\'t check for updates.');
    } finally {
      updateChecking = false;
      updateCheckEl.textContent = originalText;
    }
  });
}

const appBuildEl = document.getElementById('app-build');
window.posse.getBuildInfo().then((info) => {
  appVersionEl.textContent = `v${info.version} ${info.packaged ? '(release)' : '(dev)'}`;
  if (appBuildEl) {
    let when = info.builtAt;
    try {
      const d = new Date(info.builtAt);
      const p = (n: number) => String(n).padStart(2, '0');
      when = `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    } catch { /* keep ISO */ }
    appBuildEl.textContent = `${info.sha}${info.dirty ? '*' : ''} · ${when}`;
  }
}).catch(() => {
  appVersionEl.textContent = 'v?';
});

// ===== App-wide mood color themes (chrome only; terminal xterm colors are separate) =====
(function initAppThemePicker() {
  const THEMES = APP_THEMES;
  const KEY = 'posse_app_theme';
  const select = document.getElementById('app-theme-select') as HTMLSelectElement | null;
  const getStored = (): string => { try { return localStorage.getItem(KEY) || 'midnight'; } catch { return 'midnight'; } };
  const apply = (id: string): void => {
    const theme = THEMES.find((t) => t.id === id) || THEMES[0];
    const root = document.documentElement.style;
    for (const [k, v] of Object.entries(theme.vars)) root.setProperty(k, v);
    document.documentElement.dataset.appTheme = theme.id;
    document.documentElement.style.colorScheme = theme.id === 'daylight' ? 'light' : 'dark';
    try { termManager.applyTerminalTheme(theme.term); } catch { /* terminals may not exist yet */ }
    try { localStorage.setItem(KEY, theme.id); } catch { /* ignore */ }
    if (select && select.value !== theme.id) select.value = theme.id;
    document.dispatchEvent(new CustomEvent('posse:theme-changed', { detail: { id: theme.id } }));
  };
  if (select) {
    select.innerHTML = '';
    for (const t of THEMES) {
      const opt = document.createElement('option');
      opt.value = t.id; opt.textContent = t.name;
      select.appendChild(opt);
    }
    select.value = getStored();
    select.addEventListener('change', () => apply(select.value));
  }
  apply(getStored());
})();
