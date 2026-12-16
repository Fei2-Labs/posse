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
