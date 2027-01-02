const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function source(relativePath) {
  return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

const controller = source('src/main/browser-controller.ts');
const tabModel = source('src/main/browser-tab-model.ts');
const history = source('src/main/browser-history.ts');
const profiles = source('src/main/browser-profiles.ts');
const opsServer = source('src/main/browser-ops-server.ts');
const mcp = source('src/main/browser-mcp.ts');
const main = source('src/main/index.ts');
const preload = source('src/preload/index.ts');
const renderer = source('src/renderer/app.ts');
const styles = source('src/renderer/styles.css');
const html = source('src/renderer/index.html');

test('controller creates a WebContentsView per stable tab and shares the persistent profile session', () => {
  assert.match(controller, /new WebContentsView\(\{ webPreferences: browserWebPreferences\(\) \}\)/);
  assert.match(controller, /private readonly tabRecords = new Map<string, TabRecord>\(\)/);
  assert.match(controller, /private tabs = new BrowserTabStore\(\)/);
  assert.match(controller, /attachRecord\(state: BrowserTabState, profile: BrowserProfile\)/);
  assert.match(controller, /this\.tabRecords\.set\(state\.id, record\)/);
  assert.match(controller, /this\.manager\.registerBrowserContents\(view\.webContents, this\)/);
  // Default profile partition stays persistent; private profile uses an in-memory partition.
  assert.match(profiles, /persist:posse-browser-default/);
  assert.match(profiles, /partition: 'posse-browser-private'/);
  assert.match(profiles, /persistHistory: false/);
  assert.match(controller, /browserWebPreferences\(profile\.partition\)/);
  // Switching tabs reattaches the active view without recreating webContents.
  assert.match(controller, /activateTab\(tabId: string\): boolean/);
  assert.match(controller, /this\.tabs\.activate\(tabId\)/);
  assert.match(controller, /this\.applyRawBounds\(\)/);
});

test('controller routes new-window/OAuth popups into managed tabs and returns to the opener', () => {
  assert.match(controller, /contents\.setWindowOpenHandler\(\(details\) => \{/);
  assert.match(controller, /const popup = this\.openPopupTab\(tabId, details\.url, details\.disposition !== 'background-tab'\)/);
  assert.match(controller, /action: 'allow',\s*createWindow: \(\) => \{/);
  assert.match(controller, /return popup\.webContents;/);
  assert.match(controller, /openerTabId: sourceTabId/);
  assert.match(controller, /isPopup: true/);
  assert.match(controller, /const popupContentsId = popup\.webContents\.id;/);
  assert.match(controller, /this\.popups\.add\(popup\)/);
  assert.match(controller, /this\.manager\.registerBrowserContents\(popup\.webContents, this\)/);
  assert.match(controller, /if \(wasActive && openerStillOpen && openerTabId\) this\.tabs\.activate\(openerTabId\)/);
  // No native popup BrowserWindow is created for managed popups anymore.
  assert.doesNotMatch(controller, /overrideBrowserWindowOptions/);
});

test('per-tab state keeps URL, title, favicon, navigation flags, loading/error, and profile', () => {
  assert.match(controller, /contents\.on\('page-favicon-updated'/);
  assert.match(controller, /contents\.on\('page-title-updated'/);
  assert.match(controller, /contents\.on\('did-start-loading'/);
  assert.match(controller, /contents\.on\('did-stop-loading'/);
  assert.match(controller, /contents\.on\('did-fail-load'/);
  assert.match(controller, /canGoBack: contents\.navigationHistory\.canGoBack\(\)/);
  assert.match(controller, /canGoForward: contents\.navigationHistory\.canGoForward\(\)/);
  assert.match(tabModel, /faviconUrl\?: string;/);
  assert.match(tabModel, /profileId: string;/);
  assert.match(tabModel, /isLoading: boolean;/);
  assert.match(tabModel, /error\?: string;/);
  // Each tab owns its own WebContentsView, so its back/forward stack is independent.
  assert.match(controller, /record\.view\.webContents\.loadURL\(normalized\.url\)/);
});

test('closing a tab warns for an active form or download and supports reopen', () => {
  assert.match(tabModel, /export function closeTabWarning/);
  assert.match(tabModel, /if \(options\.hasDownload\) return 'download'/);
  assert.match(tabModel, /if \(options\.hasActiveForm\) return 'form'/);
  assert.match(tabModel, /reopenClosed\(\): BrowserTabState \| null/);
  assert.match(tabModel, /duplicate\(id: string\): BrowserTabState \| null/);
  assert.match(tabModel, /move\(id: string, toIndex: number\): boolean/);
  assert.match(controller, /async closeTab\(tabId: string, force = false\): Promise<BrowserCloseTabResult>/);
  assert.match(controller, /buildActiveFormScript\(\)/);
  assert.match(controller, /item\.once\('done', \(\) => controller\.clearDownload\(contents\.id\)\)/);
  assert.match(controller, /reopenClosedTab\(\): BrowserTabState \| null/);
  assert.match(controller, /this\.tabs\.duplicate\(tabId\)/);
  assert.match(controller, /this\.tabs\.move\(tabId, toIndex\)/);
  // Renderer confirms before retrying with force.
  assert.match(renderer, /await window\.posse\.browserCloseTab\(tabId, true\)/);
  assert.match(renderer, /result\.confirm === 'download'/);
  assert.match(renderer, /result\.confirm === 'form'/);
});

test('history persists per profile, searches, deletes one entry, clears a range and all', () => {
  assert.match(history, /export class BrowserHistoryStore/);
  assert.match(controller, /persist: profile\.persistHistory/);
  assert.match(history, /writeFileSync\(tempPath, JSON\.stringify\(payload, null, 2\), \{ mode: 0o600 \}\)/);
  assert.match(history, /if \(!this\.persist \|\| !this\.filePath\) return;/);
  assert.match(history, /deleteEntry\(id: string\): boolean/);
  assert.match(history, /clearRange\(range: BrowserHistoryTimeRange\): number/);
  assert.match(history, /clearAll\(\): number/);
  assert.match(history, /searchHistory\(entries: BrowserHistoryEntry\[\], query: string\)/);
  assert.match(profiles, /historyFilePath\(userDataDir: string, profileId: string\)/);
  assert.match(profiles, /browser-history-\$\{profile\.id\}\.json/);
  assert.match(controller, /recordHistory\(record\.profileId/);
  assert.match(controller, /new BrowserHistoryStore\(\{\s*profileId: profile\.id,\s*persist: profile\.persistHistory/);
  assert.match(controller, /for \(const store of this\.historyStores\.values\(\)\) store\.clearAll\(\)/);
});

test('history never exposes cookies, form values, credentials, or auth data to agents', () => {
  // Sanitizer strips URL userinfo and normalizes only the five public fields.
  assert.match(history, /parsed\.username = '';/);
  assert.match(history, /parsed\.password = '';/);
  assert.match(history, /export function normalizeHistoryEntry/);
  assert.match(history, /export function historyForAgent/);
  assert.match(history, /id: entry\.id,\s*url: entry\.url,\s*title: entry\.title,\s*origin: entry\.origin,\s*visitedAt: entry\.visitedAt/);
  assert.match(history, /SECRET_FIELD_PATTERN = \/cookie\|token\|secret\|password\|credential\|authorization\|authheader\|form\|session\/i/);
  // Agent route returns historyForAgent output; MCP tool schema has no cookie/credential fields.
  assert.match(controller, /entries: historyForAgent\(this\.manager\.listHistory\(profileId, query, range\)\)/);
  assert.match(mcp, /'browser_history'/);
  assert.match(mcp, /never cookies, form values, credentials, or auth data/);
  assert.doesNotMatch(mcp, /cookie.*z\.string/i);
});

test('agent bridge targets explicit stable tab IDs and reports agent-controlled tab', () => {
  assert.match(tabModel, /const id = `tab-\$\{this\.nextSeq\+\+\}`/);
  assert.match(controller, /agentState\(tabId\?: string\): BrowserAgentTargetState/);
  assert.match(controller, /tabId: tab\.id/);
  assert.match(controller, /agentControlledTabId: snapshot\.agentControlledTabId/);
  assert.match(controller, /tabs: snapshot\.tabs\.map/);
  assert.match(controller, /setAgentControlled\(record\.id\)/);
  assert.match(controller, /agentOpenTab\(input: string, profileId\?: string\)/);
  assert.match(controller, /agentActivateTab\(tabId: string\)/);
  assert.match(controller, /async agentNavigate\(input: string, tabId\?: string\)/);
  assert.match(controller, /async agentScreenshot\(tabId\?: string\)/);
  assert.match(controller, /async agentClick\(click: BrowserAgentClick, tabId\?: string\)/);
  assert.match(controller, /async agentType\(options: BrowserAgentTypeOptions, tabId\?: string\)/);
  assert.match(controller, /async agentKeypress\(key: string, tabId\?: string\)/);
  assert.match(controller, /async agentScroll\(options: \{ selector\?: BrowserAgentElementSelector; x\?: number; y\?: number \}, tabId\?: string\)/);
  // Ops server passes tabId through and wires ownership to tab marking/clearing.
  assert.match(opsServer, /const tabId = typeof input\.tabId === 'string'/);
  assert.match(opsServer, /case '\/open-tab'/);
  assert.match(opsServer, /case '\/activate-tab'/);
  assert.match(opsServer, /case '\/history'/);
  assert.match(opsServer, /manager\.agentController\(\)\?\.agentClaimTab\?\.\(\)/);
  assert.match(opsServer, /manager\.clearAgentControl\?\.\(\)/);
  // MCP exposes tab IDs and history tools.
  assert.match(mcp, /const tabIdSchema = z\.string\(\)\.optional\(\)/);
  assert.match(mcp, /'browser_open_tab'/);
  assert.match(mcp, /'browser_activate_tab'/);
  assert.match(mcp, /callBridge\('state', tabId \? \{ tabId \} : \{\}\)/);
  assert.match(mcp, /callBridge\('open-tab'/);
  assert.match(mcp, /callBridge\('history'/);
});

test('main and preload expose narrow tab/history IPC and validate inputs', () => {
  assert.match(main, /ipcMain\.handle\('browser:get-tabs'/);
  assert.match(main, /ipcMain\.handle\('browser:create-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:activate-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:close-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:duplicate-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:reorder-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:reopen-tab'/);
  assert.match(main, /ipcMain\.handle\('browser:history-list'/);
  assert.match(main, /ipcMain\.handle\('browser:history-delete'/);
  assert.match(main, /ipcMain\.handle\('browser:history-clear-range'/);
  assert.match(main, /ipcMain\.handle\('browser:history-clear-all'/);
  assert.match(main, /typeof tabId !== 'string'/);
  assert.match(main, /typeof profileId !== 'string'/);
  assert.match(main, /typeof entryId !== 'string'/);
  assert.match(preload, /browserGetTabs:/);
  assert.match(preload, /browserCreateTab:/);
  assert.match(preload, /browserCloseTab:/);
  assert.match(preload, /browserHistoryClearRange:/);
  assert.match(preload, /onBrowserTabs:/);
  assert.doesNotMatch(preload, /webContents/);
});

test('renderer tab strip supports open, switch, reorder, duplicate, close, reopen, and agent badge', () => {
  assert.match(html, /id="browser-tab-strip"/);
  assert.match(html, /id="browser-tabs"/);
  assert.match(html, /id="browser-new-tab"/);
  assert.match(html, /id="browser-reopen-tab"/);
  assert.match(html, /id="browser-agent-owner"/);
  assert.match(renderer, /function renderBrowserTabs\(\): void/);
  assert.match(renderer, /item\.setAttribute\('role', 'tab'\)/);
  assert.match(renderer, /item\.draggable = true/);
  assert.match(renderer, /browserReorderTab\(sourceId, toIndex\)/);
  assert.match(renderer, /browserActivateTab\(tab\.id\)/);
  assert.match(renderer, /browserDuplicateTab\(tab\.id\)/);
  assert.match(renderer, /closeBrowserTab\(tab\.id\)/);
  assert.match(renderer, /browserReopenTab\(\)/);
  assert.match(renderer, /badge\.className = 'browser-tab-agent'/);
  assert.match(renderer, /tab\.agentControlled/);
  assert.match(renderer, /window\.posse\.onBrowserTabs/);
  assert.match(html, /id="browser-profile-select"/);
  assert.match(renderer, /browserProfileId = browserProfileSelect\.value === 'private' \? 'private' : 'default'/);
});

test('renderer history UI searches, opens in current/new tab, deletes one, clears range and all', () => {
  assert.match(html, /id="browser-history-panel"/);
  assert.match(html, /id="browser-history-search"/);
  assert.match(html, /id="browser-history-range"/);
  assert.match(html, /id="browser-history-clear-range"/);
  assert.match(html, /id="browser-history-clear-all"/);
  assert.match(html, /id="browser-history-list"/);
  assert.match(renderer, /browserHistoryList\(browserProfileId, query \|\| undefined\)/);
  assert.match(renderer, /browserHistoryDelete\(browserProfileId, entry\.id\)/);
  assert.match(renderer, /browserHistoryClearRange\(browserProfileId, range\.from, range\.to\)/);
  assert.match(renderer, /browserHistoryClearAll\(browserProfileId\)/);
  assert.match(renderer, /void openHistoryEntry\(entry\.url, 'current'\)/);
  assert.match(renderer, /void openHistoryEntry\(entry\.url, 'new'\)/);
  assert.match(renderer, /if \(target === 'new'\) await window\.posse\.browserCreateTab\(url, browserProfileId\)/);
  assert.match(renderer, /!browserHistoryOpen/);
  assert.match(renderer, /browserHistoryPanel\.hidden = !open/);
});

test('tab strip and history UI follow app theme variables and constrained widths', () => {
  assert.match(styles, /\.browser-tab \{[\s\S]*?background: var\(--bg-primary\)/);
  assert.match(styles, /\.browser-tab\.active \{[\s\S]*?background: var\(--bg-active\)/);
  assert.match(styles, /\.browser-tab-agent \{[\s\S]*?color: var\(--accent-green\)/);
  assert.match(styles, /\.browser-history-row \{[\s\S]*?border-bottom: 1px solid var\(--border-subtle\)/);
  assert.match(styles, /\.browser-history-title \{[\s\S]*?color: var\(--text-primary\)/);
  assert.match(styles, /\.browser-tabs \{[\s\S]*?overflow-x: auto/);
  assert.match(styles, /@media \(max-width: 520px\) \{[\s\S]*?\.browser-tab \{/);
  assert.match(styles, /@media \(max-width: 520px\) \{[\s\S]*?\.browser-history-row \{ flex-direction: column; align-items: stretch; \}/);
  assert.match(styles, /@media \(max-width: 900px\) \{[\s\S]*?#browser-origin-label \{ display: none; \}/);
  assert.match(styles, /#browser-actions \{\s*flex-wrap: wrap;/);
  // No hard-coded dark-only colors in the new tab/history styles.
  const blockStart = styles.indexOf('#browser-tab-strip');
  const blockEnd = styles.indexOf('#browser-viewport', styles.indexOf('.browser-history-empty'));
  const newCss = styles.slice(blockStart, blockEnd);
  assert.match(newCss, /var\(--/);
  assert.doesNotMatch(newCss, /#0d1117|#ffffff/);
  // Remote favicons are allowed by the renderer CSP (still data: only for inline).
  assert.match(html, /img-src 'self' data: https: http:/);
});
