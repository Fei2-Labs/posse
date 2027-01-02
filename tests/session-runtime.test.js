const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function loadTs(relativePath, extraMocks = {}) {
  const filename = path.join(__dirname, '..', relativePath);
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText;
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(extraMocks, request) && parent === loaded) {
      return extraMocks[request];
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    loaded._compile(output, filename);
  } finally {
    Module._load = origLoad;
  }
  return loaded.exports;
}

const runtime = loadTs('src/renderer/session-runtime.ts');
const acpClient = loadTs('src/main/acp-client.ts', {
  './acp-session-store': {
    upsertAcpSession: () => [],
    closeAcpSession: () => [],
    removeAcpSession: () => [],
    listAcpSessions: () => [],
  },
});

test('runtime choices normalize safely and per-session override wins over the default', () => {
  assert.equal(runtime.normalizeSessionRuntimeChoice('acp'), 'acp');
  assert.equal(runtime.normalizeSessionRuntimeChoice('pty'), 'pty');
  assert.equal(runtime.normalizeSessionRuntimeChoice('bogus'), 'auto');
  assert.equal(runtime.normalizeSessionRuntimeChoice(undefined), 'auto');

  assert.equal(runtime.effectiveSessionRuntimeChoice('pty', 'acp'), 'pty');
  assert.equal(runtime.effectiveSessionRuntimeChoice('acp', 'pty'), 'acp');
  assert.equal(runtime.effectiveSessionRuntimeChoice('auto', 'pty'), 'pty');
  assert.equal(runtime.effectiveSessionRuntimeChoice('auto', 'auto'), 'auto');
  assert.equal(runtime.effectiveSessionRuntimeChoice(undefined, 'acp'), 'acp');
});

test('closed-session records recover their resolved runtime and legacy records stay auto', () => {
  assert.equal(runtime.closedSessionRuntimeChoice('acp'), 'acp');
  assert.equal(runtime.closedSessionRuntimeChoice('pty'), 'pty');
  assert.equal(runtime.closedSessionRuntimeChoice(undefined), 'auto');
  assert.equal(runtime.closedSessionRuntimeChoice('weird'), 'auto');
});

test('auto follows the allowlist, pty forces any agent, acp uses getAcpCommand mapping', () => {
  const allowlisted = 'claude --dangerously-skip-permissions';
  const customClaude = 'claude --proxy http://127.0.0.1:7890';
  const devin = 'devin --permission-mode dangerous';

  assert.equal(acpClient.isAcpAvailable(allowlisted, 'auto'), true);
  assert.equal(acpClient.isAcpAvailable(customClaude, 'auto'), false);
  assert.equal(acpClient.isAcpAvailable(devin, 'auto'), false);

  assert.equal(acpClient.isAcpAvailable(allowlisted, 'pty'), false);
  assert.equal(acpClient.isAcpAvailable(customClaude, 'pty'), false);
  assert.equal(acpClient.isAcpAvailable(devin, 'pty'), false);

  assert.equal(acpClient.isAcpAvailable(allowlisted, 'acp'), true);
  assert.equal(acpClient.isAcpAvailable(customClaude, 'acp'), true);
  assert.equal(acpClient.isAcpAvailable(devin, 'acp'), false);
  assert.equal(acpClient.isAcpAvailable('', 'acp'), false);
});

test('persisted policy accepts the new shape and migrates the legacy boolean', () => {
  assert.equal(acpClient.parseAcpModePolicyChoice(null), 'auto');
  assert.equal(acpClient.parseAcpModePolicyChoice({}), 'auto');
  assert.equal(acpClient.parseAcpModePolicyChoice({ useAcpForEligibleAgents: true }), 'auto');
  assert.equal(acpClient.parseAcpModePolicyChoice({ useAcpForEligibleAgents: false }), 'pty');
  assert.equal(acpClient.parseAcpModePolicyChoice({ defaultRuntime: 'acp' }), 'acp');
  assert.equal(acpClient.parseAcpModePolicyChoice({ defaultRuntime: 'pty' }), 'pty');
  assert.equal(acpClient.parseAcpModePolicyChoice({ defaultRuntime: 'nope' }), 'auto');
});

test('runtime choice stays gated by the local-only acp:check IPC', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const checkHandler = mainSource.match(/ipcMain\.handle\('acp:check'[\s\S]*?\}\);/);
  assert.ok(checkHandler, 'expected acp:check IPC handler');
  assert.match(checkHandler[0], /if \(remoteBackendForEvent\(_e\)\) return false;/);
  assert.match(checkHandler[0], /isAcpAvailable\(presetCommand, choice\)/);
});

test('renderer layers override in front of acpCheck and persists closed-session runtime on resume', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/app.ts'), 'utf8');
  assert.match(appSource, /async function resolveSessionRuntime\([\s\S]*?effectiveSessionRuntimeChoice\(override, defaultSessionRuntime\)/);
  assert.match(appSource, /if \(activeConnectionIsRemote\) return 'pty';/);
  assert.match(appSource, /window\.posse\.acpCheck\(presetCommand, effective\)/);
  assert.match(appSource, /btn\.disabled = activeConnectionIsRemote;/);
  assert.match(appSource, /window\.posse\.acpCheck\(opt\.command, 'acp'\)/);
  assert.match(appSource, /closedSessionRuntimeChoice\(cs\.runtime\)/);
  assert.match(appSource, /runtime: 'acp'/);
  const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(mainSource, /runtime: 'pty'/);
  assert.match(mainSource, /runtime: 'acp'/);
});

test('runtime is visible in the session row, workspace bar and ACP statusbar', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/app.ts'), 'utf8');
  assert.match(appSource, /nav-session-runtime nav-session-runtime-\$\{liveRuntime\}/);
  assert.match(appSource, /active-runtime-badge/);
  assert.match(appSource, /runtimeBadgeTitle\(liveRuntime\)/);
  const acpViewSource = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/acp-session-view.ts'), 'utf8');
  assert.match(acpViewSource, /class="acp-sb-runtime"[^>]*>ACP<\/span>/);
});
