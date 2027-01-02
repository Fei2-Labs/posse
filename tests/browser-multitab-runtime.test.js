const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const esbuild = require('esbuild');

class FakeWebContents extends EventEmitter {
  constructor() {
    super();
    this.id = FakeWebContents.nextId++;
    this.url = 'about:blank';
    this.destroyed = false;
    this.loading = false;
    this.canGoBack = false;
    this.canGoForward = false;
    this.windowOpenHandler = null;
    this.navigationHistory = {
      canGoBack: () => this.canGoBack,
      canGoForward: () => this.canGoForward,
      goBack: () => {},
      goForward: () => {},
    };
  }
  getURL() { return this.url; }
  loadURL(url) {
    this.url = url;
    this.emit('did-navigate', {}, url);
    return Promise.resolve();
  }
  isLoading() { return this.loading; }
  stop() { this.loading = false; }
  reload() {}
  openDevTools() {}
  close() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('destroyed');
  }
  isDestroyed() { return this.destroyed; }
  sendInputEvent() {}
  executeJavaScriptInIsolatedWorld() { return Promise.resolve(this.isolatedResult); }
  capturePage() { return Promise.resolve({ toDataURL: () => 'data:image/png;base64,AA==' }); }
  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
}
FakeWebContents.nextId = 1;

class FakeWebContentsView {
  constructor(options) {
    this.options = options;
    this.webContents = new FakeWebContents();
    this.bounds = null;
    this.attached = false;
  }
  setBackgroundColor() {}
  setBounds(bounds) { this.bounds = bounds; }
}

class FakeOwnerWindow {
  constructor() {
    this.webContents = new EventEmitter();
    this.webContents.id = 9001;
    this.webContents.sent = [];
    this.webContents.send = (channel, payload) => { this.webContents.sent.push({ channel, payload }); };
    this.webContents.getZoomFactor = () => 1;
    this.children = [];
    this.contentView = {
      addChildView: (view) => { this.children.push(view); view.attached = true; },
      removeChildView: (view) => { this.children = this.children.filter((item) => item !== view); view.attached = false; },
    };
    this.destroyed = false;
  }
  isDestroyed() { return this.destroyed; }
  isVisible() { return true; }
  getContentBounds() { return { x: 0, y: 0, width: 1200, height: 900 }; }
  getZoomFactor() { return 1; }
}

function loadControllerModule(userDataDir) {
  const entry = path.join(__dirname, '..', 'src/main/browser-controller.ts');
  const result = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    write: false,
    external: ['electron'],
    outfile: 'controller-bundle.js',
  });
  const code = result.outputFiles[0].text;
  const filename = path.join(__dirname, '..', 'src/main/browser-controller.ts');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const sessions = [];
  const electronMock = {
    app: { getPath: () => userDataDir },
    BrowserWindow: class {},
    WebContentsView: FakeWebContentsView,
    shell: { openExternal: async () => {} },
    session: {
      fromPartition: (partition) => {
        const handlers = {};
        const s = {
          partition,
          on: (event, cb) => { handlers[event] = cb; },
          handlers,
          setPermissionCheckHandler: () => {},
          setPermissionRequestHandler: () => {},
          clearStorageData: async () => {},
          clearCache: async () => {},
          clearAuthCache: async () => {},
        };
        sessions.push(s);
        return s;
      },
    },
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronMock;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    loaded._compile(code, filename);
  } finally {
    Module._load = origLoad;
  }
  return { ...loaded.exports, sessions };
}

test('controller runtime: multi-tab state, popup opener return, close warnings, history, agent IDs', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-browser-runtime-'));
  try {
    const mod = loadControllerModule(dir);
    const manager = new mod.EmbeddedBrowserManager();
    const owner = new FakeOwnerWindow();
    const controller = manager.controllerFor(owner);
    controller.setBounds({ x: 0, y: 0, width: 800, height: 600, visible: true });

    let snapshot = controller.tabsSnapshot();
    assert.equal(snapshot.tabs.length, 1);
    assert.equal(snapshot.activeTabId, 'tab-1');
    assert.equal(snapshot.tabs[0].title, 'New Tab');

    // Navigate tab-1 and verify independent state + persistent history recording.
    await controller.navigate('https://alpha.test/home');
    snapshot = controller.tabsSnapshot();
    assert.equal(snapshot.tabs[0].url, 'https://alpha.test/home');
    let history = manager.listHistory('default');
    assert.equal(history.length, 1);
    assert.equal(history[0].origin, 'https://alpha.test');
    // Title arrives after navigation and updates the history record.
    const tab1Contents = controller.tabRecords.get('tab-1').view.webContents;
    tab1Contents.emit('page-title-updated', {}, 'Alpha Home');
    tab1Contents.emit('page-favicon-updated', {}, ['https://alpha.test/favicon.ico']);
    history = manager.listHistory('default');
    assert.equal(history[0].title, 'Alpha Home');
    assert.equal(controller.tabRecords.get('tab-1').view.webContents.windowOpenHandler instanceof Function, true);

    // New tab becomes active; previous tab keeps its state.
    const second = controller.createTab({ url: 'https://beta.test/login', profileId: 'default' });
    assert.equal(second.id, 'tab-2');
    assert.equal(controller.tabsSnapshot().activeTabId, 'tab-2');
    controller.activateTab('tab-1');
    assert.equal(controller.currentState().url, 'https://alpha.test/home');
    assert.equal(controller.currentState().title, 'Alpha Home');
    controller.activateTab('tab-2');
    assert.equal(controller.currentState().url, 'https://beta.test/login');

    // Duplicate, reorder, close and reopen.
    const duplicate = controller.duplicateTab('tab-2');
    assert.equal(duplicate.id, 'tab-3');
    assert.equal(duplicate.url, 'https://beta.test/login');
    assert.equal(controller.reorderTab('tab-3', 0), true);
    assert.deepEqual(controller.tabsSnapshot().tabs.map((tab) => tab.id), ['tab-3', 'tab-1', 'tab-2']);

    // Close warning for an active form.
    const tab3Contents = controller.tabRecords.get('tab-3').view.webContents;
    tab3Contents.isolatedResult = true;
    const formResult = await controller.closeTab('tab-3');
    assert.deepEqual(formResult, { ok: true, confirm: 'form' });
    assert.equal(controller.tabsSnapshot().tabs.some((tab) => tab.id === 'tab-3'), true);
    const forced = await controller.closeTab('tab-3', true);
    assert.deepEqual(forced, { ok: true });
    assert.equal(controller.tabsSnapshot().tabs.some((tab) => tab.id === 'tab-3'), false);
    const reopened = controller.reopenClosedTab();
    assert.equal(reopened.url, 'https://beta.test/login');
    assert.equal(reopened.id, 'tab-4');
    assert.equal(controller.tabsSnapshot().activeTabId, 'tab-4');

    // Download warning via the session will-download hook.
    const defaultSession = manager.sessions.get('default');
    const tab4Contents = controller.tabRecords.get('tab-4').view.webContents;
    let downloadDone = null;
    defaultSession.handlers['will-download']({}, {
      setSaveDialogOptions: () => {},
      getFilename: () => 'file.bin',
      once: (event, cb) => { if (event === 'done') downloadDone = cb; },
    }, tab4Contents);
    const downloadResult = await controller.closeTab('tab-4');
    assert.deepEqual(downloadResult, { ok: true, confirm: 'download' });
    downloadDone();
    const afterDownload = await controller.closeTab('tab-4');
    assert.deepEqual(afterDownload, { ok: true });

    // OAuth/new-window popup opens as a managed tab with an opener and returns to it on close.
    const openerContents = controller.tabRecords.get('tab-2').view.webContents;
    const handler = openerContents.windowOpenHandler;
    const response = handler({ url: 'https://auth.test/oauth', disposition: 'foreground-tab' });
    assert.equal(response.action, 'allow');
    const popupContents = response.createWindow({});
    const withPopup = controller.tabsSnapshot();
    const popupTab = withPopup.tabs.find((tab) => tab.isPopup);
    assert.ok(popupTab);
    assert.equal(popupTab.openerTabId, 'tab-2');
    assert.equal(withPopup.activeTabId, popupTab.id);
    await new Promise((resolve) => setImmediate(resolve));
    popupContents.emit('did-navigate', {}, 'https://auth.test/oauth');
    assert.equal(controller.tabsSnapshot().activeTabId, popupTab.id);
    popupContents.close();
    const afterPopup = controller.tabsSnapshot();
    assert.equal(afterPopup.tabs.some((tab) => tab.id === popupTab.id), false);
    assert.equal(afterPopup.activeTabId, 'tab-2');

    // Agent operations target explicit stable tab IDs and mark the controlled tab.
    const opened = await controller.agentOpenTab('https://gamma.test/docs', 'private');
    assert.equal(opened.ok, true);
    assert.match(opened.tabId, /^tab-\d+$/);
    const agentState = controller.agentState(opened.tabId);
    assert.equal(agentState.tabId, opened.tabId);
    assert.equal(agentState.agentControlledTabId, opened.tabId);
    assert.equal(agentState.tabs.find((tab) => tab.id === opened.tabId).agentControlled, true);
    assert.equal(manager.listHistory('private').length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'browser-history-private.json')), false);

    // Explicit tab targeting activates the requested tab.
    const nav = await controller.agentNavigate('https://delta.test/', 'tab-2');
    assert.equal(nav.ok, true);
    assert.equal(nav.tabId, 'tab-2');
    assert.equal(controller.tabsSnapshot().activeTabId, 'tab-2');
    assert.equal(controller.tabsSnapshot().agentControlledTabId, 'tab-2');

    const historyForAgent = controller.agentHistory('beta');
    assert.equal(historyForAgent.entries.length >= 1, true);
    for (const entry of historyForAgent.entries) {
      assert.deepEqual(Object.keys(entry).sort(), ['id', 'origin', 'title', 'url', 'visitedAt']);
    }
    manager.clearAgentControl();
    assert.equal(controller.tabsSnapshot().agentControlledTabId, null);

    // History persists to the default profile file and survives a fresh manager.
    const defaultFile = path.join(dir, 'browser-history-default.json');
    assert.equal(fs.existsSync(defaultFile), true);
    const secondManager = new mod.EmbeddedBrowserManager();
    assert.equal(secondManager.listHistory('default').some((entry) => entry.origin === 'https://alpha.test'), true);
    secondManager.deleteHistory('default', secondManager.listHistory('default')[0].id);
    secondManager.clearAllHistory('default');
    assert.equal(secondManager.listHistory('default').length, 0);

    // Closing every tab recreates a blank tab; clearProfile resets sessions and history.
    await manager.clearProfile();
    const afterClear = controller.tabsSnapshot();
    assert.equal(afterClear.tabs.length, 1);
    assert.equal(afterClear.closedTabCount, 0);
    assert.equal(afterClear.tabs[0].url, '');
    assert.equal(manager.listHistory('default').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
