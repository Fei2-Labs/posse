const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

function load(rel) {
  const filename = path.join(__dirname, '..', rel);
  const out = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    fileName: filename,
  }).outputText;
  const m = new Module(filename, module);
  m.filename = filename;
  m.paths = Module._nodeModulePaths(path.dirname(filename));
  m._compile(out, filename);
  return m.exports;
}

const { projectLabelSuffixes } = load('src/renderer/project-labels.ts');
const { resolveGitProjectRoot } = require('../dist/main/git-project-root.js');

test('two same-name projects get distinguishing parent suffix', () => {
  const m = projectLabelSuffixes(['/Users/a/Dropbox/My Apps/Kompany', '/Users/a/My Apps/Kompany']);
  assert.equal(m.get('/Users/a/Dropbox/My Apps/Kompany'), 'Dropbox/My Apps');
  assert.equal(m.get('/Users/a/My Apps/Kompany'), 'a/My Apps');
});

test('same name with different immediate parent uses one segment', () => {
  const m = projectLabelSuffixes(['/x/work/app', '/x/play/app', '/x/other']);
  assert.equal(m.get('/x/work/app'), 'work');
  assert.equal(m.get('/x/play/app'), 'play');
  assert.equal(m.has('/x/other'), false);
});

test('unique basename has no suffix', () => {
  assert.equal(projectLabelSuffixes(['/a/one', '/b/two']).size, 0);
});

test('missing folder resolves to itself without error (deleted, moved, unmounted)', async () => {
  for (const name of ['deleted', 'moved-old', 'unmounted-drive']) {
    const p = path.join(os.tmpdir(), `posse-130-${process.pid}`, name);
    assert.equal(await resolveGitProjectRoot(p), p);
  }
});

const { checkPathPresence, checkPathsPresence } = require('../dist/main/path-presence.js');

test('presence: existing dir present, deleted dir missing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-130-pres-'));
  const gone = path.join(root, 'gone');
  fs.mkdirSync(gone);
  assert.equal(await checkPathPresence(root), 'present');
  fs.rmSync(gone, { recursive: true });
  assert.equal(await checkPathPresence(gone), 'missing');
  // a file as a path component (ENOTDIR) is also missing
  fs.writeFileSync(path.join(root, 'f'), 'x');
  assert.equal(await checkPathPresence(path.join(root, 'f', 'child')), 'missing');
  fs.rmSync(root, { recursive: true });
});

test('presence: hung mount times out as unknown, not missing, without blocking', async () => {
  const hang = () => new Promise(() => {});
  const t0 = Date.now();
  assert.equal(await checkPathPresence('/mnt/hung', 50, hang), 'unknown');
  assert.ok(Date.now() - t0 < 1000);
});

test('presence: permission/IO errors are unknown, never missing', async () => {
  const eacces = () => Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' }));
  assert.equal(await checkPathPresence('/x', 50, eacces), 'unknown');
});

test('presence map: mixed paths in one call, hung one does not delay the rest past timeout', async () => {
  const access = (p) => p === '/hung' ? new Promise(() => {}) : p === '/ok' ? Promise.resolve() : Promise.reject(Object.assign(new Error('n'), { code: 'ENOENT' }));
  const m = await checkPathsPresence(['/ok', '/gone', '/hung', '', '/ok'], 50, access);
  assert.deepEqual([...m.entries()], [['/ok', 'present'], ['/gone', 'missing'], ['/hung', 'unknown']]);
});
