const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  normalizeBaseUrl,
  hostIdForUrl,
  upsertHost,
  removeHost,
  activeHost,
  migrateLegacyHosts,
  buildApiUrl,
  buildWsUrl,
  hostMatchesOrigin,
  parseStoredHosts,
} = require('../mobile/client/host-list-helpers.js');

test('normalizes base URLs with defaults, trailing slashes, and reverse-proxy paths', () => {
  assert.equal(normalizeBaseUrl('  http://192.168.1.20:9800/  '), 'http://192.168.1.20:9800');
  assert.equal(normalizeBaseUrl('192.168.1.20:9800'), 'http://192.168.1.20:9800');
  assert.equal(normalizeBaseUrl('devbox.tailnet.ts.net'), 'https://devbox.tailnet.ts.net');
  assert.equal(normalizeBaseUrl('localhost:9800/'), 'http://localhost:9800');
  assert.equal(normalizeBaseUrl('https://example.com/posse/'), 'https://example.com/posse');
  assert.equal(normalizeBaseUrl('https://example.com/posse/?x=1#y'), 'https://example.com/posse');
  assert.throws(() => normalizeBaseUrl(''), /不能为空/);
  assert.throws(() => normalizeBaseUrl('ftp://example.com'), /http 或 https/);
});

test('derives stable, distinct host ids from normalized URLs', () => {
  const a = hostIdForUrl('https://one.example.ts.net/');
  const b = hostIdForUrl('https://two.example.ts.net');
  assert.match(a, /^host-[a-z0-9]+$/);
  assert.equal(a, hostIdForUrl('https://one.example.ts.net'));
  assert.notEqual(a, b);
});

test('upserts hosts with defaults, keeps custom labels, and preserves per-host tokens', () => {
  let hosts = upsertHost([], { baseUrl: 'http://192.168.1.20:9800', token: 'token-a' });
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].label, '192.168.1.20:9800');
  assert.equal(hosts[0].token, 'token-a');

  hosts = upsertHost(hosts, { baseUrl: 'https://devbox.tailnet.ts.net', label: 'Devbox', token: 'token-b' });
  assert.equal(hosts.length, 2);
  assert.equal(hosts[1].label, 'Devbox');

  // Updating the label by id keeps the token when omitted.
  const devbox = hosts[1];
  hosts = upsertHost(hosts, { id: devbox.id, baseUrl: devbox.baseUrl, label: 'Devbox 2' });
  assert.equal(hosts.length, 2);
  assert.equal(hosts[1].id, devbox.id);
  assert.equal(hosts[1].label, 'Devbox 2');
  assert.equal(hosts[1].token, 'token-b');
  assert.equal(hosts[0].token, 'token-a');

  // Matching by normalized base URL merges instead of duplicating.
  hosts = upsertHost(hosts, { baseUrl: 'http://192.168.1.20:9800/', token: 'token-a2' });
  assert.equal(hosts.length, 2);
  assert.equal(hosts[0].token, 'token-a2');
  assert.equal(hosts[1].token, 'token-b');
});

test('removes a host without touching the others', () => {
  let hosts = upsertHost([], { baseUrl: 'https://one.example', label: 'One', token: 'a' });
  hosts = upsertHost(hosts, { baseUrl: 'https://two.example', label: 'Two', token: 'b' });
  const after = removeHost(hosts, hosts[0].id);
  assert.equal(after.length, 1);
  assert.equal(after[0].label, 'Two');
  assert.equal(activeHost(after, hosts[0].id), null);
});

test('migrates the legacy single token and origin into a host entry', () => {
  const result = migrateLegacyHosts({
    storedHosts: null,
    storedActiveId: null,
    legacyToken: 'old-secret',
    origin: 'http://192.168.1.20:9800',
    urlToken: '',
  });
  assert.equal(result.changed, true);
  assert.equal(result.hosts.length, 1);
  assert.equal(result.hosts[0].baseUrl, 'http://192.168.1.20:9800');
  assert.equal(result.hosts[0].token, 'old-secret');
  assert.equal(result.activeId, result.hosts[0].id);
});

test('recovers from corrupt stored host JSON and falls back to the first host', () => {
  const corrupt = migrateLegacyHosts({
    storedHosts: '{not json',
    storedActiveId: 'missing',
    legacyToken: '',
    origin: 'https://example.com',
    urlToken: '',
  });
  assert.deepEqual(corrupt.hosts, []);
  assert.equal(corrupt.activeId, '');

  const stored = migrateLegacyHosts({
    storedHosts: JSON.stringify([
      { id: 'a', label: 'A', baseUrl: 'https://a.example', token: 'token-a' },
      { id: 'b', label: 'B', baseUrl: 'https://b.example', token: 'token-b' },
    ]),
    storedActiveId: 'gone',
    legacyToken: 'stale-mirror',
    origin: 'https://a.example',
    urlToken: '',
  });
  assert.equal(stored.hosts.length, 2);
  assert.equal(stored.activeId, 'a');
  assert.equal(stored.hosts[0].token, 'token-a');
  // The legacy mirror must not overwrite a stored host token.
  assert.equal(stored.hosts[1].token, 'token-b');
});

test('a URL token upserts and activates the current origin without dropping other hosts', () => {
  const storedHosts = JSON.stringify([
    { id: 'a', label: 'A', baseUrl: 'https://a.example', token: 'token-a' },
  ]);
  const result = migrateLegacyHosts({
    storedHosts,
    storedActiveId: 'a',
    legacyToken: 'ignored',
    origin: 'https://b.example',
    urlToken: 'token-new',
  });
  assert.equal(result.hosts.length, 2);
  assert.equal(result.hosts[0].token, 'token-a');
  const added = result.hosts.find((host) => host.baseUrl === 'https://b.example');
  assert.equal(added.token, 'token-new');
  assert.equal(result.activeId, added.id);
  assert.equal(result.changed, true);
});

test('builds API URLs per host base URL', () => {
  assert.equal(buildApiUrl('https://devbox.example', '/api/auth'), 'https://devbox.example/api/auth');
  assert.equal(buildApiUrl('https://devbox.example/posse/', 'api/sessions'), 'https://devbox.example/posse/api/sessions');
  assert.equal(buildApiUrl('http://192.168.1.20:9800', ''), 'http://192.168.1.20:9800');
});

test('builds WebSocket URLs from each host instead of the page origin', () => {
  assert.equal(
    buildWsUrl('http://192.168.1.20:9800', '/ws', 'secret'),
    'ws://192.168.1.20:9800/ws?token=secret',
  );
  assert.equal(
    buildWsUrl('https://devbox.example/posse/', '/ws', 'a b'),
    'wss://devbox.example/posse/ws?token=a+b',
  );
  assert.equal(buildWsUrl('https://devbox.example', '/ws'), 'wss://devbox.example/ws');
});

test('detects whether a host is served from the page origin', () => {
  assert.equal(hostMatchesOrigin({ baseUrl: 'http://192.168.1.20:9800' }, 'http://192.168.1.20:9800'), true);
  assert.equal(hostMatchesOrigin({ baseUrl: 'http://192.168.1.20:9800' }, 'https://cloud.example'), false);
});

test('stored host list normalization drops invalid and duplicate entries', () => {
  const hosts = parseStoredHosts(JSON.stringify([
    { baseUrl: 'ftp://bad.example', token: 'x' },
    { baseUrl: 'https://one.example/', label: 'One', token: 'a' },
    { baseUrl: 'https://one.example', label: 'Duplicate', token: 'b' },
  ]));
  assert.equal(hosts.length, 1);
  assert.equal(hosts[0].label, 'One');
  assert.equal(hosts[0].token, 'a');
});

test('multi-host wiring is present in the mobile client, SW, and remote server CORS', () => {
  const root = path.join(__dirname, '..');
  const app = fs.readFileSync(path.join(root, 'mobile/client/app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'mobile/client/index.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'mobile/client/sw.js'), 'utf8');
  const server = fs.readFileSync(path.join(root, 'src/main/remote-server.ts'), 'utf8');

  assert.match(html, /<script src="host-list-helpers\.js"><\/script>/);
  assert.match(sw, /\/host-list-helpers\.js/);
  assert.match(app, /const hostListHelpers = globalThis\.PosseHostListHelpers/);
  assert.match(app, /hostListHelpers\.migrateLegacyHosts/);
  assert.match(app, /buildWsUrl\(/);
  assert.match(app, /\$\('host-switcher-btn'\)/);
  assert.match(html, /id="host-switcher-btn"/);
  assert.match(html, /id="host-modal"/);
  assert.match(html, /id="host-list"/);
  assert.match(html, /id="host-add-btn"/);

  // Cross-origin mobile pages need CORS for fetch/SSE against another backend.
  assert.match(server, /Access-Control-Allow-Origin/);
  assert.match(server, /Access-Control-Allow-Headers/);
  assert.match(server, /Access-Control-Allow-Methods/);
  assert.match(server, /req\.method === 'OPTIONS'/);
  assert.ok(server.indexOf('Access-Control-Allow-Origin') < server.indexOf("app.use('/api', authMiddleware)"));
});
