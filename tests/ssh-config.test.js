const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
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

const {
  expandUserPath,
  listSshHosts,
  parseSshConfig,
} = loadTypeScriptModule('src/main/ssh-config.ts');
const { buildSshCommand, quoteShellArg } = loadTypeScriptModule('src/shared/ssh-host.ts');

test('parses host aliases with display hints and skips wildcard/negated patterns', () => {
  const entries = parseSshConfig([
    '# global block',
    'Host *',
    '  ServerAliveInterval 30',
    '',
    'Host prod prod-alias',
    '  HostName prod.example.test',
    '  User deploy',
    '',
    'Host *.internal !bastion',
    '  User ignored',
    '',
    'Host db',
    'HostName=db.example.test',
    'User = admin # inline hint',
    '',
    'Host "quoted alias"',
    '  HostName "quoted.example.test"',
    '',
    'Host prod',
    '  HostName duplicate.example.test',
  ].join('\r\n'));

  assert.deepEqual(entries, [
    { host: 'prod', hostName: 'prod.example.test', user: 'deploy' },
    { host: 'prod-alias', hostName: 'prod.example.test', user: 'deploy' },
    { host: 'db', hostName: 'db.example.test', user: 'admin' },
    { host: 'quoted alias', hostName: 'quoted.example.test' },
  ]);
});

test('Match ends the current host block so conditional hints do not leak', () => {
  const entries = parseSshConfig([
    'Host jump',
    '  HostName jump.example.test',
    'Match host bastion',
    '  User conditional-user',
    'Host app',
    '  User app-user',
  ].join('\n'));

  assert.deepEqual(entries, [
    { host: 'jump', hostName: 'jump.example.test' },
    { host: 'app', user: 'app-user' },
  ]);
});

test('follows Include directives relative to ~/.ssh with a depth cap and dedupe', () => {
  const homeDir = '/fake/home';
  const files = new Map([
    ['/fake/home/.ssh/config', [
      'Include conf.d/*.conf ~/shared-ssh.conf',
      'Include missing.conf',
      'Host top',
      '  HostName top.example.test',
    ].join('\n')],
    ['/fake/home/.ssh/conf.d/edge.conf', [
      'Host edge',
      '  HostName edge.example.test',
      '  Include nested.conf',
    ].join('\n')],
    ['/fake/home/.ssh/nested.conf', [
      'Host deep',
      '  HostName deep.example.test',
      '  Include deep2.conf',
    ].join('\n')],
    ['/fake/home/.ssh/deep2.conf', [
      'Host too-deep',
      '  HostName too-deep.example.test',
      '  Include deep3.conf',
    ].join('\n')],
    ['/fake/home/.ssh/deep3.conf', 'Host unreachable\n'],
    ['/fake/home/shared-ssh.conf', [
      'Host shared',
      '  HostName shared.example.test',
      'Host top',
      '  User duplicate-ignored',
    ].join('\n')],
  ]);
  const readFile = (filePath) => (files.has(filePath) ? files.get(filePath) : null);

  // `Include conf.d/*.conf` is not glob-expanded by the parser, so only the explicit
  // include resolves and `shared` claims `top` first (dedupe keeps the first occurrence).
  const entries = listSshHosts({ homeDir, readFile });
  assert.deepEqual(entries.map((e) => e.host), ['shared', 'top']);
  assert.equal(entries[0].hostName, 'shared.example.test');
  assert.equal(entries[1].user, 'duplicate-ignored');

  // When a file exists at the literal glob path, includes recurse up to depth 3.
  const withLiteralGlob = new Map(files);
  withLiteralGlob.set('/fake/home/.ssh/conf.d/*.conf', files.get('/fake/home/.ssh/conf.d/edge.conf'));
  const resolved = listSshHosts({ homeDir, readFile: (p) => (withLiteralGlob.has(p) ? withLiteralGlob.get(p) : null) });
  assert.deepEqual(
    resolved.map((e) => e.host),
    ['edge', 'deep', 'too-deep', 'shared', 'top'],
  );
  assert.equal(resolved.find((e) => e.host === 'deep').hostName, 'deep.example.test');
  assert.equal(resolved.some((e) => e.host === 'unreachable'), false);
});

test('listSshHosts reads a real fake ~/.ssh/config and never throws on missing files', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'posse-ssh-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  assert.deepEqual(listSshHosts({ homeDir: home }), []);

  fs.mkdirSync(path.join(home, '.ssh', 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'config'), [
    'Host alpha',
    '  HostName alpha.example.test',
    '  User tester',
    'Include conf.d/extra',
  ].join('\n'));
  fs.writeFileSync(path.join(home, '.ssh', 'conf.d', 'extra'), 'Host beta\n  HostName beta.example.test\n');

  assert.deepEqual(listSshHosts({ homeDir: home }), [
    { host: 'alpha', hostName: 'alpha.example.test', user: 'tester' },
    { host: 'beta', hostName: 'beta.example.test' },
  ]);

  const custom = path.join(home, 'custom-config');
  fs.writeFileSync(custom, 'Host gamma\n');
  assert.deepEqual(listSshHosts({ homeDir: home, configPath: custom }), [{ host: 'gamma' }]);

  // A directory where the config file should be is treated as absent, not an error.
  assert.deepEqual(listSshHosts({ homeDir: home, configPath: path.join(home, '.ssh') }), []);
});

test('expandUserPath resolves ~ and ~/ paths only', () => {
  assert.equal(expandUserPath('~', '/home/tester'), '/home/tester');
  assert.equal(expandUserPath('~/keys/id_ed25519', '/home/tester'), '/home/tester/keys/id_ed25519');
  assert.equal(expandUserPath('conf.d/a.conf', '/home/tester'), 'conf.d/a.conf');
  assert.equal(expandUserPath('/etc/ssh/ssh_config', '/home/tester'), '/etc/ssh/ssh_config');
});

test('buildSshCommand quotes aliases and protects aliases starting with a dash', () => {
  assert.equal(buildSshCommand('prod'), 'ssh prod');
  assert.equal(buildSshCommand('  user@host.example.test  '), 'ssh user@host.example.test');
  assert.equal(buildSshCommand('my host'), "ssh 'my host'");
  assert.equal(buildSshCommand("o'host"), "ssh 'o'\\''host'");
  assert.equal(buildSshCommand('-oProxyCommand=evil'), "ssh -- '-oProxyCommand=evil'");
  assert.equal(buildSshCommand('-G'), 'ssh -- -G');
  assert.equal(buildSshCommand('host;rm -rf ~'), "ssh 'host;rm -rf ~'");
  assert.throws(() => buildSshCommand('   '), /SSH host is required/);
  assert.equal(quoteShellArg('plain-host_1.2'), 'plain-host_1.2');
  assert.equal(quoteShellArg('a b'), "'a b'");
});

test('main and renderer use the shared SSH helpers', () => {
  const root = path.join(__dirname, '..');
  const mainSrc = fs.readFileSync(path.join(root, 'src/main/index.ts'), 'utf8');
  const rendererSrc = fs.readFileSync(path.join(root, 'src/renderer/app.ts'), 'utf8');

  assert.match(mainSrc, /import \{ listSshHosts \} from '\.\/ssh-config'/);
  assert.doesNotMatch(mainSrc, /function parseSshConfig\(/);
  assert.match(rendererSrc, /import \{ buildSshCommand \} from '\.\.\/shared\/ssh-host'/);
  assert.match(rendererSrc, /const presetCommand = buildSshCommand\(host\)/);
});
