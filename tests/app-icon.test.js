const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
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

const {
  getAppIconCandidatePaths,
  resolveAppIconPath,
  isIcoIconPath,
  shouldResizeTrayIcon,
} = load('src/main/app-icon.ts');

const repoRoot = path.join(__dirname, '..');
const builderYml = fs.readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8');
const mainSource = fs.readFileSync(path.join(repoRoot, 'src/main/index.ts'), 'utf8');

const env = (overrides) => ({
  platform: 'linux',
  isPackaged: true,
  resourcesPath: '/app/resources',
  appPath: '/app/resources/app.asar',
  dirname: '/app/resources/app.asar/dist/main',
  ...overrides,
});

test('packaged Windows resolves the .ico from resources first', () => {
  const candidates = getAppIconCandidatePaths(env({ platform: 'win32' }));
  assert.equal(candidates[0], path.join('/app/resources', 'icon.ico'));
  assert.equal(candidates[1], path.join('/app/resources', 'icon.png'));
  // Packaged resources beat the repo build/ fallbacks that are absent from app.asar.
  assert.ok(candidates.indexOf(path.join('/app/resources', 'icon.ico')) < candidates.indexOf(path.join('/app/resources/app.asar', 'build', 'icon.ico')));
});

test('packaged Windows never relies on build/ inside app.asar alone', () => {
  const existsOnDisk = new Set([path.join('/app/resources', 'icon.ico')]);
  const candidates = getAppIconCandidatePaths(env({ platform: 'win32' }));
  const resolved = resolveAppIconPath(candidates, (p) => existsOnDisk.has(p));
  assert.equal(resolved, path.join('/app/resources', 'icon.ico'));
});

test('packaged Windows falls back to the resources PNG when only it exists', () => {
  const existsOnDisk = new Set([path.join('/app/resources', 'icon.png')]);
  const candidates = getAppIconCandidatePaths(env({ platform: 'win32' }));
  assert.equal(resolveAppIconPath(candidates, (p) => existsOnDisk.has(p)), path.join('/app/resources', 'icon.png'));
});

test('packaged macOS/Linux resolve the PNG from resources', () => {
  for (const platform of ['darwin', 'linux']) {
    const candidates = getAppIconCandidatePaths(env({ platform }));
    assert.equal(candidates[0], path.join('/app/resources', 'icon.png'), platform);
    const resolved = resolveAppIconPath(candidates, (p) => p === path.join('/app/resources', 'icon.png'));
    assert.equal(resolved, path.join('/app/resources', 'icon.png'));
  }
});

test('macOS keeps the packaged .icns as a fallback', () => {
  const candidates = getAppIconCandidatePaths(env({ platform: 'darwin' }));
  assert.ok(candidates.some((p) => p.endsWith(path.join('build', 'icon.icns'))));
  assert.equal(getAppIconCandidatePaths(env({ platform: 'win32' })).some((p) => p.endsWith('.icns')), false);
});

test('dev Windows prefers repo build/icon.ico; dev Linux/macOS prefer build/icon.png', () => {
  const winDev = getAppIconCandidatePaths(env({ platform: 'win32', isPackaged: false, resourcesPath: '/electron/resources', appPath: '/repo', dirname: '/repo/dist/main' }));
  assert.equal(winDev[0], path.join('/repo', 'build', 'icon.ico'));
  assert.equal(winDev.includes(path.join('/electron/resources', 'icon.ico')), false);

  const linuxDev = getAppIconCandidatePaths(env({ platform: 'linux', isPackaged: false, resourcesPath: '/electron/resources', appPath: '/repo', dirname: '/repo/dist/main' }));
  assert.equal(linuxDev[0], path.join('/repo', 'build', 'icon.png'));
  assert.equal(linuxDev.some((p) => p.endsWith('.ico')), false);
});

test('candidate list has no duplicates', () => {
  const candidates = getAppIconCandidatePaths(env({ platform: 'win32' }));
  assert.equal(new Set(candidates).size, candidates.length);
});

test('resolveAppIconPath returns undefined when nothing exists and tolerates throwing checks', () => {
  assert.equal(resolveAppIconPath(['/a', '/b'], () => false), undefined);
  assert.equal(resolveAppIconPath(['/a', '/b'], (p) => { if (p === '/a') throw new Error('EACCES'); return p === '/b'; }), '/b');
});

test('Windows .ico is passed to Tray untouched; PNG and other platforms resize to 16x16', () => {
  assert.equal(isIcoIconPath('C:\\resources\\icon.ico'), true);
  assert.equal(isIcoIconPath('/app/resources/ICON.ICO'), true);
  assert.equal(isIcoIconPath('/app/resources/icon.png'), false);
  assert.equal(isIcoIconPath(undefined), false);

  assert.equal(shouldResizeTrayIcon('win32', '/app/resources/icon.ico'), false);
  assert.equal(shouldResizeTrayIcon('win32', '/app/resources/icon.png'), true);
  assert.equal(shouldResizeTrayIcon('win32', undefined), true);
  assert.equal(shouldResizeTrayIcon('darwin', '/app/resources/icon.ico'), true);
  assert.equal(shouldResizeTrayIcon('linux', '/app/resources/icon.ico'), true);
});

test('electron-builder packs the runtime icons via extraResources', () => {
  const extra = builderYml.split('extraResources:')[1].split('directories:')[0];
  assert.match(extra, /from:\s*build\/icon\.png\s*\n\s*to:\s*icon\.png/);
  assert.match(extra, /from:\s*build\/icon\.ico\s*\n\s*to:\s*icon\.ico/);
  // files list stays narrow; the fix must not depend on build/ being inside asar.
  const files = builderYml.split('files:')[1].split('asar:')[0];
  assert.doesNotMatch(files, /build\/\*\*/);
});

test('icon assets are valid and the Windows .ico carries several sizes', () => {
  const ico = fs.readFileSync(path.join(repoRoot, 'build/icon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  assert.ok(count >= 4, `expected multi-size ico, got ${count} entries`);

  const png = fs.readFileSync(path.join(repoRoot, 'build/icon.png'));
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
});

test('main process loads the packaged icon, uses Windows ico representation, and sets AppUserModelID', () => {
  assert.match(mainSource, /import\s*\{[^}]*getAppIconCandidatePaths[^}]*resolveAppIconPath[^}]*shouldResizeTrayIcon[^}]*\}\s*from\s*'\.\/app-icon'|import\s*\{[^}]*getAppIconCandidatePaths[^}]*\}\s*from\s*'\.\/app-icon'/);
  assert.match(mainSource, /process\.platform === 'win32'\)\s*\{\s*app\.setAppUserModelId\('com\.posse\.app'\);/);
  assert.match(mainSource, /function loadAppIcon[\s\S]*?getAppIconCandidatePaths\(\{[\s\S]*?isPackaged: app\.isPackaged,[\s\S]*?resourcesPath: process\.resourcesPath/);
  assert.match(mainSource, /function createTrayIcon[\s\S]*?shouldResizeTrayIcon\(process\.platform, currentAppIconPath\)/);
  assert.match(mainSource, /let tray: Tray \| null = null;/);
  assert.match(mainSource, /tray = new Tray\(createTrayIcon\(\)\);/);

  const appId = builderYml.match(/^appId:\s*(\S+)/m)[1];
  assert.equal(appId, 'com.posse.app');
  assert.ok(mainSource.includes(`app.setAppUserModelId('${appId}')`));
});

test('tray is created only after app.whenReady and after the icon is loaded', () => {
  const readyIdx = mainSource.indexOf('app.whenReady().then');
  const loadIdx = mainSource.indexOf('const appIcon = loadAppIcon();');
  const createIdx = mainSource.indexOf('createTray();', readyIdx);
  assert.ok(readyIdx > 0 && loadIdx > readyIdx && createIdx > loadIdx);
});
