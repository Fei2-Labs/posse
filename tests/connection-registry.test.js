const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function loadTypeScriptModule(relativePath) {
  const filename = path.join(__dirname, '..', relativePath);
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

const { ConnectionRegistry, LOCAL_CONNECTION_ID } = loadTypeScriptModule('src/main/connection-registry.ts');

function fakeConnection(id, kind = 'remote') {
  return { id, label: id, kind, backend: {}, sshHost: kind === 'remote' ? `${id}-host` : undefined };
}

test('first registered connection becomes active; setActive switches between known ids', () => {
  const registry = new ConnectionRegistry();
  assert.throws(() => registry.getActive(), /before any connection was registered/);

  registry.register(fakeConnection(LOCAL_CONNECTION_ID, 'local'));
  registry.register(fakeConnection('remote:a'));
  assert.equal(registry.getActiveId(), LOCAL_CONNECTION_ID);
  assert.equal(registry.local().id, LOCAL_CONNECTION_ID);
  assert.deepEqual(registry.list().map((c) => c.id), [LOCAL_CONNECTION_ID, 'remote:a']);

  registry.setActive('remote:a');
  assert.equal(registry.getActive().id, 'remote:a');
  assert.equal(registry.get('remote:a').sshHost, 'remote:a-host');
  assert.throws(() => registry.setActive('missing'), /no such connection/);
});

test('unregister never removes local and falls back to local when the active remote is removed', () => {
  const registry = new ConnectionRegistry();
  registry.register(fakeConnection(LOCAL_CONNECTION_ID, 'local'));
  registry.register(fakeConnection('remote:a'));
  registry.setActive('remote:a');

  assert.equal(registry.unregister(LOCAL_CONNECTION_ID), undefined);
  assert.ok(registry.get(LOCAL_CONNECTION_ID));

  const removed = registry.unregister('remote:a');
  assert.equal(removed.id, 'remote:a');
  assert.equal(registry.getActiveId(), LOCAL_CONNECTION_ID);
  assert.equal(registry.unregister('remote:a'), undefined);
});

test('registering an existing id replaces it and keeps the current active id', () => {
  const registry = new ConnectionRegistry();
  registry.register(fakeConnection(LOCAL_CONNECTION_ID, 'local'));
  registry.register(fakeConnection('remote:a'));
  registry.setActive('remote:a');

  const replacement = { id: 'remote:a', label: 'Renamed', kind: 'remote', backend: {}, sshHost: 'a-host' };
  registry.register(replacement);
  assert.equal(registry.get('remote:a'), replacement);
  assert.equal(registry.getActive().label, 'Renamed');

  const remoteOnly = new ConnectionRegistry();
  remoteOnly.register(fakeConnection('remote:b'));
  assert.throws(() => remoteOnly.local(), /has no local connection registered/);
});
