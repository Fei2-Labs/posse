const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function load(relativePath) {
  const filename = path.join(__dirname, '..', relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', output)(mod, mod.exports, require);
  return mod.exports;
}

const { BrowserTabStore, closeTabWarning } = load('src/main/browser-tab-model.ts');
const {
  BrowserHistoryStore,
  sanitizeHistoryUrl,
  sanitizeHistoryUrlForAgent,
  normalizeHistoryEntry,
  searchHistory,
  historyForAgent,
} = load('src/main/browser-history.ts');

test('tab store assigns stable IDs and keeps per-tab state independent', () => {
  const store = new BrowserTabStore();
  const first = store.open({ profileId: 'default' });
  const second = store.open({ url: 'https://example.com/a', title: 'Example A', profileId: 'default' });
  assert.equal(first.id, 'tab-1');
  assert.equal(second.id, 'tab-2');
  assert.equal(store.activeTabId(), 'tab-2');

  store.update('tab-1', { url: 'http://localhost:3000/', title: 'Local', isLoading: true, canGoBack: false });
  store.update('tab-2', { canGoBack: true, canGoForward: true, error: 'Boom', faviconUrl: 'https://example.com/favicon.ico' });
  assert.equal(store.get('tab-1').url, 'http://localhost:3000/');
  assert.equal(store.get('tab-1').title, 'Local');
  assert.equal(store.get('tab-1').isLoading, true);
  assert.equal(store.get('tab-2').url, 'https://example.com/a');
  assert.equal(store.get('tab-2').canGoBack, true);
  assert.equal(store.get('tab-2').error, 'Boom');
  assert.equal(store.get('tab-2').faviconUrl, 'https://example.com/favicon.ico');
  assert.equal(store.get('tab-1').error, undefined);

  assert.equal(store.activate('tab-1'), true);
  assert.equal(store.activeTabId(), 'tab-1');
  assert.equal(store.activate('missing'), false);
});

test('tab store opens, switches, duplicates, reorders, and closes tabs', () => {
  const store = new BrowserTabStore();
  store.open({ url: 'https://a.test/', title: 'A', profileId: 'default' });
  store.open({ url: 'https://b.test/', title: 'B', profileId: 'default' });
  store.open({ url: 'https://c.test/', title: 'C', profileId: 'default' });

  const dup = store.duplicate('tab-2');
  assert.equal(dup.title, 'B');
  assert.equal(dup.url, 'https://b.test/');
  assert.equal(store.activeTabId(), dup.id);
  assert.deepEqual(store.list().map((tab) => tab.title), ['A', 'B', 'B', 'C']);

  assert.equal(store.move('tab-4', 0), true);
  assert.deepEqual(store.list().map((tab) => tab.title), ['B', 'A', 'B', 'C']);
  assert.equal(store.move('missing', 0), false);

  // Closing the active tab activates its right neighbour.
  store.activate('tab-1');
  const closed = store.close('tab-1');
  assert.equal(closed.title, 'A');
  assert.equal(closed.index, 1);
  assert.equal(store.activeTabId(), 'tab-2');
  assert.equal(store.closedCount, 1);
});

test('tab store reopens most recently closed tabs first with new stable IDs', () => {
  const store = new BrowserTabStore();
  store.open({ url: 'https://a.test/', title: 'A', profileId: 'default' });
  store.open({ url: 'https://b.test/', title: 'B', profileId: 'default' });
  store.close('tab-1');
  store.close('tab-2');
  assert.equal(store.closedCount, 2);
  assert.equal(store.size, 0);

  const reopened = store.reopenClosed();
  assert.equal(reopened.title, 'B');
  assert.equal(reopened.url, 'https://b.test/');
  assert.equal(reopened.id, 'tab-3');
  assert.equal(store.activeTabId(), 'tab-3');

  const second = store.reopenClosed();
  assert.equal(second.title, 'A');
  assert.equal(second.id, 'tab-4');
  assert.equal(store.reopenClosed(), null);
  assert.deepEqual(store.list().map((tab) => tab.title), ['A', 'B']);
});

test('tab store clears opener links when the opener closes and tracks agent control', () => {
  const store = new BrowserTabStore();
  const opener = store.open({ url: 'https://app.test/', title: 'App', profileId: 'default' });
  const popup = store.open({
    url: 'https://auth.test/oauth',
    title: 'Sign in',
    profileId: 'default',
    openerTabId: opener.id,
    isPopup: true,
  });
  assert.equal(popup.openerTabId, opener.id);
  assert.equal(popup.isPopup, true);

  assert.equal(store.setAgentControlled(popup.id), popup.id);
  let snapshot = store.snapshot();
  assert.equal(snapshot.agentControlledTabId, popup.id);
  assert.equal(snapshot.tabs.find((tab) => tab.id === popup.id).agentControlled, true);
  assert.equal(snapshot.tabs.find((tab) => tab.id === opener.id).agentControlled, false);

  assert.equal(store.setAgentControlled('missing'), null);
  assert.equal(store.snapshot().agentControlledTabId, null);

  const discarded = store.discard(popup.id);
  assert.equal(discarded.id, popup.id);
  assert.equal(store.closedCount, 0);
  assert.equal(store.activeTabId(), opener.id);

  store.open({ url: 'https://auth2.test/', profileId: 'default', openerTabId: opener.id, isPopup: true });
  store.close(opener.id);
  snapshot = store.snapshot();
  for (const tab of snapshot.tabs) assert.equal(tab.openerTabId, undefined);
});

test('close warning prefers download then active form', () => {
  assert.equal(closeTabWarning({ hasDownload: false, hasActiveForm: false }), null);
  assert.equal(closeTabWarning({ hasDownload: false, hasActiveForm: true }), 'form');
  assert.equal(closeTabWarning({ hasDownload: true, hasActiveForm: true }), 'download');
});

test('history sanitizes URLs and strips embedded credentials and unknown fields', () => {
  assert.deepEqual(sanitizeHistoryUrl('https://user:pass@example.com/a?x=1#top'), {
    url: 'https://example.com/a?x=1#top',
    origin: 'https://example.com',
  });
  assert.equal(sanitizeHistoryUrl('about:blank'), null);
  assert.equal(sanitizeHistoryUrl('javascript:alert(1)'), null);

  const entry = normalizeHistoryEntry({
    id: 'v1', url: 'https://example.com/x', title: 'Example', visitedAt: 100,
    cookie: 'sid=secret', formValue: 'typed', password: 'p', authorization: 'Bearer t',
  });
  assert.deepEqual(entry, {
    id: 'v1', url: 'https://example.com/x', title: 'Example', origin: 'https://example.com', visitedAt: 100,
  });
  assert.deepEqual(Object.keys(historyForAgent([entry])[0]).sort(), ['id', 'origin', 'title', 'url', 'visitedAt']);
});

test('agent history projection strips OAuth codes, tokens, and state from URL query and hash', () => {
  assert.equal(
    sanitizeHistoryUrlForAgent('https://app.test/callback?code=secret-code&state=csrf&keep=1'),
    'https://app.test/callback?keep=1',
  );
  assert.equal(
    sanitizeHistoryUrlForAgent('https://app.test/cb#access_token=abc&token_type=bearer&state=xyz'),
    'https://app.test/cb#token_type=bearer',
  );
  assert.equal(
    sanitizeHistoryUrlForAgent('https://app.test/page?q=oauth#section'),
    'https://app.test/page?q=oauth#section',
  );
  const agentView = historyForAgent([{
    id: 'v1', url: 'https://app.test/cb?access_token=secret&tab=1', title: 'Callback',
    origin: 'https://app.test', visitedAt: 5,
  }]);
  assert.equal(agentView[0].url, 'https://app.test/cb?tab=1');
});

test('history records chronological visits, searches, deletes, and clears a range', () => {
  let now = 1000;
  let seq = 0;
  const store = new BrowserHistoryStore({
    profileId: 'default',
    persist: false,
    now: () => now,
    createId: () => `visit-${++seq}`,
  });
  store.record({ url: 'https://alpha.test/home', title: 'Alpha Home', visitedAt: 1000 });
  store.record({ url: 'https://beta.test/login', title: 'Beta Login', visitedAt: 2000 });
  store.record({ url: 'https://alpha.test/docs', title: 'Alpha Docs', visitedAt: 3000 });
  assert.deepEqual(store.list().map((entry) => entry.id), ['visit-3', 'visit-2', 'visit-1']);
  assert.equal(store.search('alpha docs')[0].id, 'visit-3');
  assert.equal(store.search('beta.test').length, 1);
  assert.equal(store.search('').length, 3);

  const rangeHits = store.search('', { from: 1500, to: 2500 });
  assert.deepEqual(rangeHits.map((entry) => entry.id), ['visit-2']);

  assert.equal(store.updateTitle('visit-1', 'Alpha Home Updated'), true);
  assert.equal(store.list().find((entry) => entry.id === 'visit-1').title, 'Alpha Home Updated');

  assert.equal(store.deleteEntry('visit-2'), true);
  assert.equal(store.deleteEntry('visit-2'), false);
  assert.equal(store.list().length, 2);

  assert.equal(store.clearRange({ from: 1000, to: 1000 }), 1);
  assert.deepEqual(store.list().map((entry) => entry.id), ['visit-3']);
  assert.equal(store.clearAll(), 1);
  assert.equal(store.list().length, 0);
});

test('history persists across restarts only for persistent profiles', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-history-'));
  try {
    const file = path.join(dir, 'browser-history-default.json');
    const first = new BrowserHistoryStore({ profileId: 'default', persist: true, filePath: file, createId: () => 'persist-1' });
    first.record({ url: 'https://example.com/saved', title: 'Saved Page', visitedAt: 5000 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const restarted = new BrowserHistoryStore({ profileId: 'default', persist: true, filePath: file });
    assert.deepEqual(restarted.list(), [{
      id: 'persist-1', url: 'https://example.com/saved', title: 'Saved Page', origin: 'https://example.com', visitedAt: 5000,
    }]);
    restarted.clearAll();
    const cleared = new BrowserHistoryStore({ profileId: 'default', persist: true, filePath: file });
    assert.equal(cleared.list().length, 0);

    const privateFile = path.join(dir, 'browser-history-private.json');
    const privateOne = new BrowserHistoryStore({ profileId: 'private', persist: false, filePath: privateFile, createId: () => 'private-1' });
    privateOne.record({ url: 'https://secret.test/', title: 'Secret', visitedAt: 9000 });
    assert.equal(fs.existsSync(privateFile), false);
    const privateTwo = new BrowserHistoryStore({ profileId: 'private', persist: false, filePath: privateFile });
    assert.equal(privateTwo.list().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('search history sorts newest first and requires every token', () => {
  const entries = [
    { id: 'old', url: 'https://example.com/old', title: 'Old Example', origin: 'https://example.com', visitedAt: 10 },
    { id: 'new', url: 'https://example.com/new', title: 'New Example', origin: 'https://example.com', visitedAt: 20 },
  ];
  assert.deepEqual(searchHistory(entries, 'example').map((entry) => entry.id), ['new', 'old']);
  assert.deepEqual(searchHistory(entries, 'new example').map((entry) => entry.id), ['new']);
  assert.deepEqual(searchHistory(entries, 'missing').map((entry) => entry.id), []);
});
