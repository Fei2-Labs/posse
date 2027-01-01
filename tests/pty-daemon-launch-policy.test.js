const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function loadLazyBackendModule() {
  const filename = path.join(__dirname, '..', 'src/main/lazy-pty-backend.ts');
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

const { LazyPtyBackend, loadPtyDaemonPolicy, savePtyDaemonPolicy } = loadLazyBackendModule();
const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
const preloadSource = fs.readFileSync(path.join(__dirname, '..', 'src/preload/index.ts'), 'utf8');
const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/app.ts'), 'utf8');

function tmpPolicyPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-pty-policy-'));
  return path.join(dir, 'pty-daemon-policy.json');
}

function fakeBackend() {
  const calls = [];
  const sessions = [];
  return {
    calls,
    backend: {
      async create(cwd) { calls.push(['create', cwd]); const s = { id: 's1', cwd }; sessions.push(s); return s; },
      async write(id, data) { calls.push(['write', id, data]); },
      async resize() { calls.push(['resize']); },
      addRemoteViewer() {}, removeRemoteViewer() {},
      async destroy(id) { calls.push(['destroy', id]); },
      getSession(id) { return sessions.find((s) => s.id === id); },
      getAllSessions() { return sessions.slice(); },
      async captureResumeFromBuffer() {}, async rename() {}, async regenerateTitle() {}, async setProvider() {},
      async refreshSessions() { return sessions.slice(); },
      async getRawBuffer() { return 'raw'; },
      async restart() { calls.push(['restart']); },
    },
  };
}

// ---------- Persistence ----------

test('policy defaults to ON when the file is missing (backward compat)', () => {
  assert.deepEqual(loadPtyDaemonPolicy(tmpPolicyPath()), { startOnLaunch: true });
});

test('policy defaults to ON when the file is malformed', () => {
  const p = tmpPolicyPath();
  fs.writeFileSync(p, '{not json');
  assert.deepEqual(loadPtyDaemonPolicy(p), { startOnLaunch: true });
});

test('policy round-trips OFF and ON', () => {
  const p = tmpPolicyPath();
  assert.equal(savePtyDaemonPolicy(p, false), true);
  assert.deepEqual(loadPtyDaemonPolicy(p), { startOnLaunch: false });
  assert.equal(savePtyDaemonPolicy(p, true), true);
  assert.deepEqual(loadPtyDaemonPolicy(p), { startOnLaunch: true });
});

test('save reports failure for an unwritable path', () => {
  assert.equal(savePtyDaemonPolicy(path.join(tmpPolicyPath(), 'missing-dir', 'x.json'), false), false);
});

// ---------- Lazy backend (OFF behavior) ----------

test('lazy backend does not connect/spawn the daemon until a PTY session is created', async () => {
  let connects = 0;
  const fake = fakeBackend();
  const lazy = new LazyPtyBackend(async () => { connects += 1; return fake.backend; });
  assert.deepEqual(lazy.getAllSessions(), []);
  assert.equal(lazy.getSession('x'), undefined);
  assert.deepEqual(await lazy.refreshSessions(), []);
  assert.equal(await lazy.getRawBuffer('x'), '');
  await lazy.write('x', 'hi');
  await lazy.resize('x', 80, 24);
  await lazy.destroy('x');
  lazy.addRemoteViewer('x');
  assert.equal(connects, 0);
  assert.equal(lazy.isStarted(), false);
  assert.deepEqual(fake.calls, []);

  const session = await lazy.create('/tmp', '', 'default');
  assert.equal(connects, 1);
  assert.equal(lazy.isStarted(), true);
  assert.equal(session.id, 's1');
  assert.deepEqual(lazy.getAllSessions().map((s) => s.id), ['s1']);
  await lazy.write('s1', 'ls');
  assert.deepEqual(fake.calls.at(-1), ['write', 's1', 'ls']);
});

test('concurrent creates connect only once', async () => {
  let connects = 0;
  const fake = fakeBackend();
  const lazy = new LazyPtyBackend(async () => { connects += 1; await new Promise((r) => setTimeout(r, 5)); return fake.backend; });
  await Promise.all([lazy.create('/a', '', 't'), lazy.create('/b', '', 't')]);
  assert.equal(connects, 1);
});

test('a failed connect can be retried', async () => {
  let attempts = 0;
  const fake = fakeBackend();
  const lazy = new LazyPtyBackend(async () => { attempts += 1; if (attempts === 1) throw new Error('boom'); return fake.backend; });
  await assert.rejects(lazy.create('/a', '', 't'), /boom/);
  await lazy.create('/a', '', 't');
  assert.equal(attempts, 2);
});

test('restart before start just starts the daemon; after start it delegates', async () => {
  let connects = 0;
  const fake = fakeBackend();
  const lazy = new LazyPtyBackend(async () => { connects += 1; return fake.backend; });
  await lazy.restart();
  assert.equal(connects, 1);
  assert.deepEqual(fake.calls, []);
  await lazy.restart();
  assert.deepEqual(fake.calls, [['restart']]);
});

// ---------- Wiring ----------

test('setupPtyManager connects eagerly when ON and lazily when OFF', () => {
  const fn = mainSource.match(/async function setupPtyManager\(\)[\s\S]*?\n\}\n/);
  assert.ok(fn, 'expected setupPtyManager');
  assert.match(fn[0], /loadPtyDaemonPolicy\(getPtyDaemonPolicyPath\(\)\)\.startOnLaunch\s*\?\s*await connectLocal\(\)\s*:\s*new LazyPtyBackend\(connectLocal\)/);
});

test('main exposes get/set IPC for the launch policy and validates the value', () => {
  assert.match(mainSource, /ipcMain\.handle\('pty-daemon:get-start-on-launch'/);
  assert.match(mainSource, /ipcMain\.handle\('pty-daemon:set-start-on-launch', \(_event, enabled: boolean\): boolean => \{\s*if \(typeof enabled !== 'boolean'\) return false;/);
  assert.match(preloadSource, /ptyDaemonGetStartOnLaunch: \(\) => ipcRenderer\.invoke\('pty-daemon:get-start-on-launch'\)/);
  assert.match(preloadSource, /ptyDaemonSetStartOnLaunch: \(enabled: boolean\) => ipcRenderer\.invoke\('pty-daemon:set-start-on-launch', enabled\)/);
});

test('tray hides the terminal client entry when the daemon is not started on launch', () => {
  assert.match(mainSource, /loadPtyDaemonPolicy\(getPtyDaemonPolicyPath\(\)\)\.startOnLaunch\s*\?\s*\[\{ label: 'Open Terminal Client'/);
});

test('Settings → General renders the toggle and hides daemon UI when OFF', () => {
  assert.match(rendererSource, /<h3 id="settings-general-title">General<\/h3>/);
  assert.match(rendererSource, /Start PTY daemon on launch/);
  assert.match(rendererSource, /data-setting="pty-daemon-start" \$\{ptyDaemonStartOnLaunch \? 'checked' : ''\}/);
  const fn = rendererSource.match(/function applyPtyDaemonUiVisibility\(startOnLaunch: boolean\): void \{[\s\S]*?\n\}/);
  assert.ok(fn, 'expected applyPtyDaemonUiVisibility');
  assert.match(fn[0], /toolbarTerminalClientBtn\.style\.display = startOnLaunch \? '' : 'none'/);
  assert.match(fn[0], /toolbarRestartDaemonBtn\.style\.display = startOnLaunch \? '' : 'none'/);
  assert.match(rendererSource, /ptyDaemonGetStartOnLaunch\?\.\(\)\s*\.then\(\(startOnLaunch\) => applyPtyDaemonUiVisibility\(startOnLaunch !== false\)\)/);
  assert.match(rendererSource, /if \(saved\) applyPtyDaemonUiVisibility\(requested\);\s*else ptyDaemonStartInput\.checked = !requested;/);
});
