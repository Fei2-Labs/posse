const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.join(__dirname, '..');

function loadTypeScriptModule(relativePath) {
  const filename = path.join(root, relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  loaded._compile(output, filename);
  return loaded.exports;
}

const {
  MAX_RECENT_CWDS,
  mergeProjectPickerCwds,
  normalizeTrackedProjects,
} = loadTypeScriptModule('src/main/recent-cwds.ts');

test('tracked project folders are included even when absent from recent cwds', () => {
  const items = mergeProjectPickerCwds({
    sessionCwds: ['/work/live-app'],
    recentCwds: ['/work/recent-a'],
    trackedProjects: ['/work/recent-a', '/work/oauth-switch'],
  });
  assert.deepEqual(items, ['/work/live-app', '/work/recent-a', '/work/oauth-switch']);
});

test('tracked folders beyond the recent cap are not dropped', () => {
  const recent = Array.from({ length: 30 }, (_, i) => `/work/recent-${i}`);
  const tracked = [
    ...Array.from({ length: 40 }, (_, i) => `/work/tracked-${i}`),
    '/work/oauth-switch',
  ];
  const items = mergeProjectPickerCwds({
    sessionCwds: ['/work/live'],
    recentCwds: recent,
    trackedProjects: tracked,
  });
  // Recent portion stays capped.
  const recentPortion = items.filter(p => p === '/work/live' || p.startsWith('/work/recent-'));
  assert.equal(recentPortion.length, MAX_RECENT_CWDS);
  assert.equal(items[0], '/work/live');
  // Every tracked folder is selectable, including oauth-switch.
  for (const p of tracked) assert.ok(items.includes(p), `missing ${p}`);
  assert.ok(items.includes('/work/oauth-switch'));
  assert.equal(items.length, MAX_RECENT_CWDS + tracked.length);
});

test('merged list dedupes across sources after normalization', () => {
  const items = mergeProjectPickerCwds({
    sessionCwds: ['/work/oauth-switch/'],
    recentCwds: ['/work/oauth-switch', 'C:\\repo\\app'],
    trackedProjects: ['c:/repo/app', '/work/oauth-switch//', ''],
  });
  assert.deepEqual(items, ['/work/oauth-switch', 'c:/repo/app']);
});

test('normalizeTrackedProjects drops invalid entries and duplicates', () => {
  assert.deepEqual(normalizeTrackedProjects(null), []);
  assert.deepEqual(
    normalizeTrackedProjects(['/a/', 42, '', '/a', '/b']),
    ['/a', '/b'],
  );
});

test('remote server wiring serves tracked projects and syncs into the live config', () => {
  const server = fs.readFileSync(path.join(root, 'src/main/remote-server.ts'), 'utf8');
  assert.match(server, /trackedProjects: config\.trackedProjects/);
  assert.match(server, /export function setRemoteTrackedProjects/);
  // Desktop sync must update the running server's config, not a stale copy from disk.
  assert.match(server, /activeConfig = config;/);
  assert.equal((server.match(/activeConfig \?\? loadOrCreateConfig\(\)/g) || []).length, 2);

  const main = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
  assert.match(main, /'remote:set-tracked-projects'/);
  const preload = fs.readFileSync(path.join(root, 'src/preload/index.ts'), 'utf8');
  assert.match(preload, /remoteSetTrackedProjects:/);
  const renderer = fs.readFileSync(path.join(root, 'src/renderer/app.ts'), 'utf8');
  assert.match(renderer, /function saveProjects\(\): void \{[\s\S]*?syncTrackedProjectsToRemote\(\);/);
});
