import { contextBridge, ipcRenderer } from 'electron';
import type { ContentBlock, PermissionOption, PromptCapabilities, SessionConfigOption, SessionModeState, SessionUpdate } from '@agentclientprotocol/sdk';

type AcpSessionInfo = {
  id: string;
  agentLabel: string;
  cwd: string;
  sessionId: string | null;
  configOptions: SessionConfigOption[];
  modes: SessionModeState | null;
  promptCapabilities: PromptCapabilities | null;
  status: 'initializing' | 'ready' | 'prompting' | 'idle' | 'error' | 'closed';
  errorMessage?: string;
  startupPhase?: 'loading-adapter' | 'spawning-adapter' | 'connecting' | 'initializing-protocol' | 'authenticating' | 'creating-session' | 'loading-session' | 'applying-config' | 'ready';
  startupTimingsMs?: Partial<Record<string, number>>;
  supportsPromptRollback?: boolean;
  replayUpdates?: SessionUpdate[];
};

type AcpPermissionRequest = {
  toolCallId: string;
  toolName: string;
  options: PermissionOption[];
};

type AcpClosedSessionMetadata = {
  title: string;
  cwd: string;
  presetCommand: string;
  resumeId: string;
  resumeCommand: string;
};

contextBridge.exposeInMainWorld('posse', {
  // Set window title
  setWindowTitle: (title: string) => ipcRenderer.send('window:set-title', title),
  onCloseCurrentSession: (cb: () => void) =>
    ipcRenderer.on('app:close-current-session', () => cb()),

  // Create terminal
  createPty: (cwd: string, presetCommand: string, themeId: string, providerEnv?: Record<string, string>, useSubscription?: boolean) =>
    ipcRenderer.invoke('pty:create', cwd, presetCommand, themeId, providerEnv, useSubscription),

  // Write data (changed to invoke to await completion)
  writePty: (id: string, data: string) =>
    ipcRenderer.invoke('pty:write', id, data),

  // Resize (changed to invoke to await completion)
  resizePty: (id: string, cols: number, rows: number) =>
    ipcRenderer.invoke('pty:resize', id, cols, rows),

  // Destroy terminal
  destroyPty: (id: string) =>
    ipcRenderer.send('pty:destroy', id),
  deletePty: (id: string) =>
    ipcRenderer.invoke('pty:delete', id) as Promise<{ ok: boolean; terminated: boolean; error?: string }>,

  // Rename terminal
  renamePty: (id: string, title: string) =>
    ipcRenderer.send('pty:rename', id, title),

  // Regenerate title with AI
  regenerateTitle: (id: string) =>
    ipcRenderer.invoke('pty:regenerate-title', id),

  // Get all sessions
  getSessions: () => ipcRenderer.invoke('pty:sessions'),

  // Gracefully restart the background PTY daemon (saves live sessions as resumable first)
  daemonRestart: () => ipcRenderer.invoke('daemon:restart'),

  // Select folder
  selectFolder: (currentPath?: string) => ipcRenderer.invoke('dialog:select-folder', currentPath),
  // Create a new GitHub repo via `gh repo create --clone` and return its local clone path
  projectCreateGithubRepo: (opts: { name: string; visibility: 'private' | 'public'; parentDir: string }) =>
    ipcRenderer.invoke('project:create-github-repo', opts) as Promise<{ ok: boolean; path?: string; error?: string }>,
  // List SSH host aliases from ~/.ssh/config (Phase 1 SSH terminal picker)
  sshListHosts: () => ipcRenderer.invoke('ssh:list-hosts'),
  // Read directory tree (for the left-side file tree)
  fileTreeListDir: (dirPath: string) => ipcRenderer.invoke('file-tree:list-dir', dirPath),
  // Move a file/folder to the OS trash (recoverable)
  fileTreeTrash: (p: string) => ipcRenderer.invoke('file-tree:trash', p),
  // Read file contents (for the right-side read-only preview panel)
  readFile: (filePath: string) => ipcRenderer.invoke('fs:read-file', filePath) as Promise<{ ok: boolean; content?: string; size?: number; ext?: string; mtimeMs?: number; error?: string }>,
  // Write file contents (for the in-app editable preview). `expectedMtimeMs` enables
  // optimistic-concurrency conflict detection (server returns { ok:false, error:'conflict', mtimeMs }).
  writeFile: (filePath: string, content: string, expectedMtimeMs?: number) =>
    ipcRenderer.invoke('fs:write-file', filePath, content, expectedMtimeMs),
  // Read a (binary) file as a base64 data URL — used for image previews
  readFileBase64: (filePath: string) => ipcRenderer.invoke('fs:read-file-base64', filePath),
  inspectorRegisterProjectRoot: (rootPath: string) =>
    ipcRenderer.invoke('inspector:register-project-root', rootPath) as Promise<{ ok: boolean; token?: string; rootName?: string; error?: string }>,
  inspectorProjectPreviewUrl: (token: string, relativePath: string) =>
    ipcRenderer.invoke('inspector:project-preview-url', token, relativePath) as Promise<{ ok: boolean; url?: string; error?: string }>,
  inspectorGitStatus: (rootPath: string) =>
    ipcRenderer.invoke('inspector:git-status', rootPath) as Promise<{
      ok: boolean; error?: string; notARepo?: boolean;
      branch?: string; ahead?: number; behind?: number;
      files?: Array<{ path: string; group: 'staged' | 'unstaged' | 'untracked' | 'conflicted'; code: string; oldPath?: string }>;
    }>,
  inspectorGitDiff: (rootPath: string, relPath: string, staged: boolean, untracked: boolean) =>
    ipcRenderer.invoke('inspector:git-diff', rootPath, relPath, staged, untracked) as Promise<{ ok: boolean; error?: string; diff?: string; truncated?: boolean }>,
  browserSetBounds: (bounds: { x: number; y: number; width: number; height: number; visible: boolean }) =>
    ipcRenderer.send('browser:set-bounds', bounds),
  browserGetState: () => ipcRenderer.invoke('browser:get-state') as Promise<{
    tabId?: string; url: string; title: string; faviconUrl?: string; isLoading: boolean; canGoBack: boolean; canGoForward: boolean;
    security: 'secure' | 'local' | 'insecure' | 'neutral'; error?: string;
  } | null>,
  browserGetTabs: () => ipcRenderer.invoke('browser:get-tabs') as Promise<{
    tabs: Array<{
      id: string; url: string; title: string; faviconUrl?: string; profileId: string;
      isLoading: boolean; canGoBack: boolean; canGoForward: boolean;
      security: 'secure' | 'local' | 'insecure' | 'neutral'; error?: string;
      openerTabId?: string; isPopup: boolean; hasDownload: boolean; agentControlled: boolean;
    }>;
    activeTabId: string | null; agentControlledTabId: string | null; closedTabCount: number;
  } | null>,
  browserCreateTab: (input?: string, profileId?: string) =>
    ipcRenderer.invoke('browser:create-tab', input, profileId) as Promise<{ ok: boolean; error?: string }>,
  browserActivateTab: (tabId: string) => ipcRenderer.invoke('browser:activate-tab', tabId) as Promise<boolean>,
  browserCloseTab: (tabId: string, force?: boolean) =>
    ipcRenderer.invoke('browser:close-tab', tabId, force === true) as Promise<{ ok: boolean; confirm?: 'form' | 'download'; error?: string }>,
  browserDuplicateTab: (tabId: string) => ipcRenderer.invoke('browser:duplicate-tab', tabId) as Promise<{ ok: boolean }>,
  browserReorderTab: (tabId: string, toIndex: number) => ipcRenderer.invoke('browser:reorder-tab', tabId, toIndex) as Promise<boolean>,
  browserReopenTab: () => ipcRenderer.invoke('browser:reopen-tab') as Promise<{ ok: boolean }>,
  browserHistoryList: (profileId: string, query?: string) =>
    ipcRenderer.invoke('browser:history-list', profileId, query) as Promise<Array<{
      id: string; url: string; title: string; origin: string; visitedAt: number;
    }>>,
  browserHistoryDelete: (profileId: string, entryId: string) =>
    ipcRenderer.invoke('browser:history-delete', profileId, entryId) as Promise<boolean>,
  browserHistoryClearRange: (profileId: string, from?: number, to?: number) =>
    ipcRenderer.invoke('browser:history-clear-range', profileId, from, to) as Promise<number>,
  browserHistoryClearAll: (profileId: string) =>
    ipcRenderer.invoke('browser:history-clear-all', profileId) as Promise<number>,
  browserNavigate: (input: string) =>
    ipcRenderer.invoke('browser:navigate', input) as Promise<{ ok: boolean; error?: string }>,
  browserCredentialCandidates: () => ipcRenderer.invoke('browser:credential-candidates') as Promise<{
    ok: boolean;
    code?: string;
    candidates?: Array<{ token: string; id: string; name: string; username?: string; folder?: string; organization?: string; collection?: string; match: 'exact-origin' | 'same-host' | 'search'; offItemOrigin: boolean }>;
  }>,
  browserCredentialSearch: (query: string) => ipcRenderer.invoke('browser:credential-search', query) as Promise<{
    ok: boolean;
    code?: string;
    candidates?: Array<{ token: string; id: string; name: string; username?: string; folder?: string; organization?: string; collection?: string; match: 'exact-origin' | 'same-host' | 'search'; offItemOrigin: boolean }>;
  }>,
  browserCredentialFillLogin: (token: string) =>
    ipcRenderer.invoke('browser:credential-fill-login', token) as Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>,
  browserCredentialFillTotp: (token: string, autoSubmit: boolean) =>
    ipcRenderer.invoke('browser:credential-fill-totp', token, autoSubmit) as Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>,
  browserCredentialAcknowledgeOffOrigin: (token: string) =>
    ipcRenderer.invoke('browser:credential-acknowledge-off-origin', token) as Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>,
  browserCredentialRemember: (token: string) =>
    ipcRenderer.invoke('browser:credential-remember', token) as Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>,
  browserCredentialMappingsList: () => ipcRenderer.invoke('browser:credential-mappings-list') as Promise<{
    ok: boolean; code?: string; mappings?: Array<{ origin: string; itemId: string; name: string; username?: string }>;
  }>,
  browserCredentialMappingRemove: (origin: string) =>
    ipcRenderer.invoke('browser:credential-mapping-remove', origin) as Promise<{ ok: boolean; code?: string; status?: 'filled' | 'submitted' | 'site-submitted' }>,
  browserBack: () => ipcRenderer.send('browser:back'),
  browserForward: () => ipcRenderer.send('browser:forward'),
  browserReloadOrStop: () => ipcRenderer.send('browser:reload-or-stop'),
  browserOpenExternal: (input?: string) => ipcRenderer.invoke('browser:open-external', input) as Promise<{ ok: boolean; error?: string }>,
  browserOpenDevTools: () => ipcRenderer.send('browser:devtools'),
  browserClearProfile: () => ipcRenderer.invoke('browser:clear-profile') as Promise<{ ok: boolean; error?: string }>,
  browserResolvePermission: (requestId: string, allow: boolean) =>
    ipcRenderer.invoke('browser:resolve-permission', requestId, allow) as Promise<boolean>,
  onBrowserState: (cb: (state: {
    tabId?: string; url: string; title: string; faviconUrl?: string; isLoading: boolean; canGoBack: boolean; canGoForward: boolean;
    security: 'secure' | 'local' | 'insecure' | 'neutral'; error?: string;
  }) => void) => ipcRenderer.on('browser:state', (_event, state) => cb(state)),
  onBrowserTabs: (cb: (state: {
    tabs: Array<{
      id: string; url: string; title: string; faviconUrl?: string; profileId: string;
      isLoading: boolean; canGoBack: boolean; canGoForward: boolean;
      security: 'secure' | 'local' | 'insecure' | 'neutral'; error?: string;
      openerTabId?: string; isPopup: boolean; hasDownload: boolean; agentControlled: boolean;
    }>;
    activeTabId: string | null; agentControlledTabId: string | null; closedTabCount: number;
  }) => void) => ipcRenderer.on('browser:tabs', (_event, state) => cb(state)),
  // #109: which ACP session currently owns browser control (null = none).
  onBrowserAgentOwnership: (cb: (ownerSessionId: string | null) => void) =>
    ipcRenderer.on('browser:agent-ownership', (_event, ownerSessionId) => cb(ownerSessionId)),
  onBrowserPermission: (cb: (request: { id: string; permission: string; origin: string }) => void) =>
    ipcRenderer.on('browser:permission', (_event, request) => cb(request)),
  // Desktop -> remote upload: native multi-select dialog, then write the picked file(s)
  // into destDir on the active connection (remote over HTTP, or local copy). 50MB/file cap.
  remoteUploadFiles: (args: { destDir: string }) =>
    ipcRenderer.invoke('remote:upload-files', args) as Promise<{ ok: boolean; uploaded: string[]; skipped?: string[]; error?: string }>,
  // Remote -> desktop download: read the file from the active connection, then native save dialog.
  remoteDownloadFile: (args: { remotePath: string }) =>
    ipcRenderer.invoke('remote:download-file', args) as Promise<{ ok: boolean; savedTo?: string; error?: string }>,
  // Resolve the git branch for a cwd (used to annotate the window title). '' when not a git repo.
  gitBranch: (cwd: string) => ipcRenderer.invoke('git:branch', cwd) as Promise<string>,
  // Whether a cwd's git working tree has uncommitted changes. false when not a git repo.
  gitDirty: (cwd: string) => ipcRenderer.invoke('git:dirty', cwd) as Promise<boolean>,
  // List a directory's native session history in Claude Code
  claudeSessionsList: (cwd: string) => ipcRenderer.invoke('claude-sessions:list', cwd),
  // Projects-first discovery: every AI-CLI session bucketed by project folder
  projectsList: (extra?: { extraFolders?: string[]; liveFolders?: string[] }) => ipcRenderer.invoke('projects:list', extra) as Promise<{
    projects: Array<{
    path: string;
    name: string;
    aliases: string[];
    agents: Array<{
      agent: 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';
      sessions: Array<{
        id: string;
        title: string;
        mtimeMs: number;
        resumeCommand: string;
        agent: 'claude' | 'codex' | 'kiro' | 'copilot' | 'devin';
        sourcePath: string;
        archived?: boolean;
        cwd?: string;
      }>;
    }>;
    lastActiveMs: number;
    }>;
    staleProjectPaths: string[];
  }>,
  // Verify a session id is resumable in the given cwd (warn before a wrong-folder resume)
  verifyResumable: (agent: string, cwd: string, sessionId: string) =>
    ipcRenderer.invoke('session:verify-resumable', agent, cwd, sessionId),
  // Sync recent directories to the mobile remote service
  remoteAddRecentCwd: (cwd: string) => ipcRenderer.invoke('remote:add-recent-cwd', cwd),

  // ========== Session archive / delete (sidebar management) ==========
  // Archive: Posse-internal soft-hide, reversible, does NOT touch agent data.
  sessionSetArchived: (id: string, archived: boolean) =>
    ipcRenderer.invoke('session:set-archived', id, archived),
  sessionListArchived: () => ipcRenderer.invoke('session:list-archived') as Promise<string[]>,
  // Delete: PERMANENT, removes the session from the agent's own backing store.
  sessionDelete: (meta: { id: string; agent: string; sourcePath?: string }) =>
    ipcRenderer.invoke('session:delete', meta) as Promise<{ ok: boolean; error?: string }>,
  // Rename: forward-propagate a native history session's new title into the agent's own session
  // file (claude/codex). Copilot/Kiro are a no-op server-side.
  historySessionsRename: (meta: { id: string; agent: string; title: string }) =>
    ipcRenderer.invoke('history-sessions:rename', meta) as Promise<{ ok: boolean; error?: string }>,

  // ========== Project path remap (renamed/moved folder → re-attach historical sessions) ==========
  // Map an old recorded cwd → a new folder path so historical sessions re-bucket under the new
  // location. Posse-internal, reversible, never touches agent data.
  projectRemap: (oldPath: string, newPath: string) =>
    ipcRenderer.invoke('project:remap', oldPath, newPath) as Promise<{ ok: boolean; error?: string }>,
  projectRemapsList: () =>
    ipcRenderer.invoke('project:remaps:list') as Promise<Record<string, string>>,
  projectRemapRemove: (oldPath: string) =>
    ipcRenderer.invoke('project:remap:remove', oldPath) as Promise<{ ok: boolean; error?: string }>,

  // Event listeners
  onPtyData: (cb: (id: string, data: string) => void) =>
    ipcRenderer.on('pty:data', (_e, id, data) => cb(id, data)),

  onTitleUpdate: (cb: (id: string, title: string) => void) =>
    ipcRenderer.on('pty:title-update', (_e, id, title) => cb(id, title)),

  onPtyExit: (cb: (id: string) => void) =>
    ipcRenderer.on('pty:exit', (_e, id) => cb(id)),

  onDaemonRestarted: (cb: () => void) =>
    ipcRenderer.on('daemon:restarted', () => cb()),

  onRemoteCreated: (cb: (sessionInfo: any) => void) =>
    ipcRenderer.on('pty:remote-created', (_e, info) => cb(info)),

  // Remote server connection info
  onRemoteServerInfo: (cb: (info: { lanUrl: string; token: string; port: number; publicUrl?: string; tunnel?: { running: boolean; url: string; message?: string }; tailscaleUrl?: string | null; tailscaleHttpUrl?: string | null }) => void) =>
    ipcRenderer.on('remote:server-info', (_e, info) => cb(info)),
  // Renderer proactively fetches remote server info (resolves a race condition)
  getRemoteServerInfo: () => ipcRenderer.invoke('remote:get-server-info'),

  // Clipboard image
  clipboardSaveImage: () => ipcRenderer.invoke('clipboard:save-image'),
  // Clipboard file path
  clipboardGetFilePath: () => ipcRenderer.invoke('clipboard:get-file-path'),

  // File watching
  filewatcherStart: (cwd: string) => ipcRenderer.invoke('filewatcher:start', cwd),
  filewatcherStop: () => ipcRenderer.invoke('filewatcher:stop'),
  filewatcherOpen: (filePath: string) => ipcRenderer.invoke('filewatcher:open', filePath),
  filewatcherSelectEditor: () => ipcRenderer.invoke('filewatcher:select-editor'),
  filewatcherGetEditor: () => ipcRenderer.invoke('filewatcher:get-editor'),
  onFileChange: (cb: (filename: string, eventType: string) => void) =>
    ipcRenderer.on('filewatcher:change', (_e, filename, eventType) => cb(filename, eventType)),

  // Open directory in Finder
  openFolder: (folderPath: string) => ipcRenderer.invoke('shell:open-folder', folderPath),

  // Read directory contents
  readDirectory: (dirPath: string) => ipcRenderer.invoke('fs:read-directory', dirPath),

  // Open file with default app
  openFile: (filePath: string) => ipcRenderer.invoke('shell:open-file', filePath),

  // Open external link
  openUrl: (url: string) => ipcRenderer.invoke('shell:open-url', url),
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  getBuildInfo: () => ipcRenderer.invoke('app:get-build-info'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  getTerminalClientUrl: () => ipcRenderer.invoke('terminal-client:get-url'),

  // AI config API
  aiApplyConfig: (config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => ipcRenderer.invoke('ai:apply-config', config),
  aiTestConfig: (config: { apiFormat: string; baseUrl: string; apiKey: string; model: string }) => ipcRenderer.invoke('ai:test-config', config),
  aiGetCurrentConfig: () => ipcRenderer.invoke('ai:get-current-config'),
  // Browser-tool policy (issue #109): global on/off for the agent browser bridge.
  browserBridgeGetEnabled: () => ipcRenderer.invoke('browser-bridge:get-enabled') as Promise<boolean>,
  browserBridgeSetEnabled: (enabled: boolean) => ipcRenderer.invoke('browser-bridge:set-enabled', enabled) as Promise<boolean>,
  // #124: local Electron notification + OS-managed sound policy.
  desktopAlertsGetEnabled: () => ipcRenderer.invoke('desktop-alerts:get-enabled') as Promise<boolean>,
  desktopAlertsSetEnabled: (enabled: boolean) => ipcRenderer.invoke('desktop-alerts:set-enabled', enabled) as Promise<boolean>,
  // ACP mode policy: when false, ACP-eligible agents open as raw PTY on desktop.
  acpModeGet: () => ipcRenderer.invoke('acp-mode:get') as Promise<boolean>,
  acpModeSet: (enabled: boolean) => ipcRenderer.invoke('acp-mode:set', enabled) as Promise<boolean>,
  // Get the model provider actually used by the CLI
  getCliProvider: (presetCommand: string) => ipcRenderer.invoke('cli:get-provider', presetCommand),

  // Claude provider config
  claudeProvidersList: () => ipcRenderer.invoke('claude-providers:list'),
  claudeProvidersSave: (providers: any[]) => ipcRenderer.invoke('claude-providers:save', providers),

  // Session status sync: renderer -> main (read by mobile)
  syncSessionStatus: (statuses: Record<string, string>) =>
    ipcRenderer.send('session:sync-status', statuses),

  // #124: report the live session this window is currently displaying, so main can
  // suppress local desktop alerts when a focused Posse window shows the affected
  // session. Pass null when no live session is selected (Chat/empty/another host).
  notifySelectedSession: (identity: string | null) =>
    ipcRenderer.send('notify:selected-session', identity),

  // ========== Closed sessions ==========
  closedSessionsList: () => ipcRenderer.invoke('closed-sessions:list'),
  closedSessionsRemove: (id: string) => ipcRenderer.invoke('closed-sessions:remove', id),
  closedSessionsRename: (id: string, title: string) => ipcRenderer.invoke('closed-sessions:rename', id, title),
  closedSessionsClear: () => ipcRenderer.invoke('closed-sessions:clear'),
  onClosedSessionsUpdate: (cb: (sessions: Array<{ id: string; title: string; cwd: string; presetCommand: string; resumeId: string; resumeCommand: string; displayName: string; closedAt: number }>) => void) =>
    ipcRenderer.on('closed-sessions:update', (_e, sessions) => cb(sessions)),

  // Chat API (removed — stubs to prevent renderer crash)
  chatCreate: () => Promise.resolve(null),
  chatSend: () => Promise.resolve(),
  chatList: () => Promise.resolve([]),
  chatMessages: () => Promise.resolve([]),
  chatDestroy: () => Promise.resolve(true),
  chatAbort: () => Promise.resolve(true),
  chatRename: () => Promise.resolve(true),
  chatHealth: () => Promise.resolve({ ok: false, error: 'removed' }),
  chatProxyStart: () => Promise.resolve({ ok: false, error: 'removed' }),
  chatModels: () => Promise.resolve([]),
  onChatDelta: () => {},
  onChatDone: () => {},
  onChatError: () => {},
  onChatTitleUpdate: () => {},
  closedChatList: () => Promise.resolve([]),
  closedChatRemove: () => Promise.resolve([]),
  closedChatClear: () => Promise.resolve([]),
  chatRestore: () => Promise.resolve(null),
  onClosedChatUpdate: () => {},

  // ========== Connections (D2: remote host add/switch) ==========
  connectionsList: () => ipcRenderer.invoke('connections:list'),
  connectionsAdd: (opts: { label?: string; baseUrl: string; token: string }) =>
    ipcRenderer.invoke('connections:add', opts),
  connectionsBootstrapSshHost: (host: string) =>
    ipcRenderer.invoke('connections:bootstrap-ssh-host', host),
  connectionsRebootstrap: (id: string) =>
    ipcRenderer.invoke('connections:rebootstrap', id),
  connectionsCheckVersion: (id: string) =>
    ipcRenderer.invoke('connections:check-version', id),
  connectionsRemove: (id: string) => ipcRenderer.invoke('connections:remove', id),
  connectionsSetActive: (id: string) => ipcRenderer.invoke('connections:set-active', id),
  // D3: bind THIS window to a connection (in-window host switch).
  connectionsBindWindow: (id: string) => ipcRenderer.invoke('connections:bind-window', id),
  // D3: open a NEW window bound to a connection ("open host in new window").
  windowOpenWithConnection: (id: string) => ipcRenderer.invoke('window:open-with-connection', id),

  // Claude subscription token (for "use my subscription" remote agent sessions).
  // status never returns the full token — only { set, maskedSuffix }.
  subscriptionTokenStatus: () =>
    ipcRenderer.invoke('subscription-token:status') as Promise<{ set: boolean; maskedSuffix?: string }>,
  subscriptionTokenSet: (token: string) =>
    ipcRenderer.invoke('subscription-token:set', token) as Promise<{ ok: boolean; error?: string; status?: { set: boolean; maskedSuffix?: string } }>,
  subscriptionTokenClear: () =>
    ipcRenderer.invoke('subscription-token:clear') as Promise<{ ok: boolean; error?: string; status?: { set: boolean; maskedSuffix?: string } }>,
  onConnectionChanged: (cb: (id: string) => void) =>
    ipcRenderer.on('connection:changed', (_e, id) => cb(id)),

  // ========== Status-dot debug logger (permanent, default-OFF, zero-cost when off) ==========
  // Renderer fetches the enabled state ONCE at startup; when false, statusDbg() is a no-op.
  // Enable without rebuild: `touch ~/.posse-debug/ON` then reopen Posse. Log: ~/.posse-debug/status.log
  debugStatusEnabled: () => ipcRenderer.invoke('debug:status-enabled') as Promise<boolean>,
  debugStatusLog: (line: string) => ipcRenderer.send('debug:status-log', line),

  // ========== ACP (Agent Client Protocol) — structured agent sessions ==========
  acpCheck: (presetCommand: string) =>
    ipcRenderer.invoke('acp:check', presetCommand) as Promise<boolean>,
  acpCreate: (id: string, agentLabel: string, cwd: string, providerEnv?: Record<string, string>) =>
    ipcRenderer.invoke('acp:create', id, agentLabel, cwd, providerEnv) as Promise<AcpSessionInfo>,
  acpPrompt: (id: string, content: string | ContentBlock[]) =>
    ipcRenderer.invoke('acp:prompt', id, content) as Promise<boolean>,
  acpCancel: (id: string) =>
    ipcRenderer.invoke('acp:cancel', id) as Promise<boolean>,
  acpSetConfigOption: (id: string, configId: string, value: string | boolean) =>
    ipcRenderer.invoke('acp:set-config-option', id, configId, value) as Promise<SessionConfigOption[]>,
  acpInfo: (id: string) =>
    ipcRenderer.invoke('acp:info', id) as Promise<AcpSessionInfo | null>,
  acpDestroy: (id: string, closedSession?: AcpClosedSessionMetadata) =>
    ipcRenderer.invoke('acp:destroy', id, closedSession) as Promise<boolean>,
  acpDelete: (id: string) =>
    ipcRenderer.invoke('acp:delete', id) as Promise<{ ok: boolean; terminated: boolean; error?: string }>,
  acpLoad: (id: string, agentLabel: string, cwd: string, acpSessionId: string, providerEnv?: Record<string, string>) =>
    ipcRenderer.invoke('acp:load', id, agentLabel, cwd, acpSessionId, providerEnv) as Promise<AcpSessionInfo>,
  acpDrainReplay: (id: string) =>
    ipcRenderer.invoke('acp:drain-replay', id) as Promise<SessionUpdate[]>,
  acpResolvePermission: (id: string, toolCallId: string, outcome: string, optionId?: string) =>
    ipcRenderer.invoke('acp:resolve-permission', id, toolCallId, outcome, optionId) as Promise<boolean>,
  onAcpUpdate: (cb: (id: string, update: SessionUpdate) => void) =>
    ipcRenderer.on('acp:update', (_e, id, update) => cb(id, update)),
  onAcpStatus: (cb: (id: string, info: Partial<AcpSessionInfo>) => void) =>
    ipcRenderer.on('acp:status', (_e, id, info) => cb(id, info)),
  onAcpPermission: (cb: (id: string, request: AcpPermissionRequest) => void) =>
    ipcRenderer.on('acp:permission', (_e, id, request) => cb(id, request)),
});
