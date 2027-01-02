const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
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

const {
  bootstrapRemoteHost,
  buildBootstrapArgs,
  buildSshTunnelArgs,
  isTailscaleIp,
  parseBootstrapOutput,
  rekeySshTunnel,
  startSshTunnel,
  stopAllSshTunnels,
  stopSshTunnel,
} = loadTypeScriptModule('src/main/remote-bootstrap.ts');

/** Fake child process: an EventEmitter with killed/kill plus captured spawn arguments. */
function fakeChild(command, args, opts, spawnOpts = {}) {
  const child = new EventEmitter();
  child.command = command;
  child.args = args;
  child.opts = opts;
  child.spawnOpts = spawnOpts;
  child.killed = false;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killed = true;
    child.killSignals.push(signal);
    if (spawnOpts.emitExitOnKill !== false) child.emit('exit', null);
    return true;
  };
  return child;
}

function makeDeps(overrides = {}) {
  const spawned = [];
  const spawnImpl = (command, args, opts) => {
    if (overrides.behavior) return overrides.behavior(command, args, opts);
    const child = fakeChild(command, args, opts);
    spawned.push(child);
    return child;
  };
  return {
    spawned,
    deps: {
      spawnImpl,
      findFreeLocalPortImpl: async () => overrides.port ?? 18080,
      tunnelSettleMs: 5,
      execFileImpl: overrides.execFileImpl,
    },
  };
}

test('isTailscaleIp recognizes only 100.64.0.0/10 addresses', () => {
  assert.equal(isTailscaleIp('http://100.64.0.1:9800'), true);
  assert.equal(isTailscaleIp('https://100.127.255.254:9800'), true);
  assert.equal(isTailscaleIp('http://100.63.255.255:9800'), false);
  assert.equal(isTailscaleIp('http://100.128.0.1:9800'), false);
  assert.equal(isTailscaleIp('http://192.168.1.20:9800'), false);
  assert.equal(isTailscaleIp('http://host.tailnet.ts.net:9800'), false);
});

test('buildSshTunnelArgs builds the fallback forward command', () => {
  assert.deepEqual(buildSshTunnelArgs(18080, 'prod', 9800), [
    '-N',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-L', '18080:127.0.0.1:9800',
    'prod',
  ]);
});

test('buildBootstrapArgs keeps positional slots for version and source dir', () => {
  assert.deepEqual(buildBootstrapArgs('prod'), ['prod']);
  assert.deepEqual(buildBootstrapArgs('prod', { version: '1.2.3' }), ['prod', '1.2.3']);
  assert.deepEqual(buildBootstrapArgs('prod', { sourceDir: '/tmp/bundle' }), ['prod', '', '/tmp/bundle']);
  assert.deepEqual(buildBootstrapArgs('prod', { version: '1.2.3', sourceDir: '/tmp/bundle' }), ['prod', '1.2.3', '/tmp/bundle']);
});

test('parseBootstrapOutput reads the two-line contract and rejects incomplete output', () => {
  assert.deepEqual(
    parseBootstrapOutput('noise\nPOSSE_REMOTE_URL=http://192.168.1.4:9800\r\nPOSSE_REMOTE_TOKEN=tok_test_123\n'),
    { baseUrl: 'http://192.168.1.4:9800', token: 'tok_test_123' },
  );
  assert.throws(() => parseBootstrapOutput('POSSE_REMOTE_URL=http://host:9800\n'), /no connect info/);
  assert.throws(() => parseBootstrapOutput('POSSE_REMOTE_TOKEN=tok\n'), /no connect info/);
  assert.throws(() => parseBootstrapOutput(''), /no connect info/);
});

test('startSshTunnel spawns ssh -L, reuses a live tunnel, and stops it on request', async (t) => {
  t.after(() => stopAllSshTunnels());
  const { spawned, deps } = makeDeps({ port: 18080 });

  const url = await startSshTunnel('conn-reuse', 'prod-host', 9800, deps);
  assert.equal(url, 'http://127.0.0.1:18080');
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, 'ssh');
  assert.deepEqual(spawned[0].args, buildSshTunnelArgs(18080, 'prod-host', 9800));

  // Same connection id reuses the existing tunnel instead of spawning another ssh.
  const again = await startSshTunnel('conn-reuse', 'prod-host', 9800, deps);
  assert.equal(again, 'http://127.0.0.1:18080');
  assert.equal(spawned.length, 1);

  stopSshTunnel('conn-reuse');
  assert.deepEqual(spawned[0].killSignals, ['SIGTERM']);

  // After stopping, a new request spawns a fresh tunnel (on the next free port).
  const second = makeDeps({ port: 18081 });
  const fresh = await startSshTunnel('conn-reuse', 'prod-host', 9800, second.deps);
  assert.equal(fresh, 'http://127.0.0.1:18081');
  assert.equal(second.spawned.length, 1);
  stopSshTunnel('conn-reuse');
});

test('rekeySshTunnel moves a tunnel so connection removal finds it', async (t) => {
  t.after(() => stopAllSshTunnels());
  const { spawned, deps } = makeDeps({ port: 18082 });

  const url = await startSshTunnel('remote:ssh:prod', 'prod-host', 9800, deps);
  assert.equal(url, 'http://127.0.0.1:18082');
  assert.equal(rekeySshTunnel('remote:ssh:prod', 'remote:127.0.0.1:18082'), true);
  assert.equal(rekeySshTunnel('missing', 'other'), false);

  // Stopping under the old provisional id no longer kills the tunnel.
  stopSshTunnel('remote:ssh:prod');
  assert.equal(spawned[0].killed, false);

  stopSshTunnel('remote:127.0.0.1:18082');
  assert.equal(spawned[0].killed, true);
  assert.deepEqual(spawned[0].killSignals, ['SIGTERM']);
});

test('a tunnel that exits after rekey is still forgotten by child identity', async (t) => {
  t.after(() => stopAllSshTunnels());
  const { spawned, deps } = makeDeps({ port: 18083 });

  await startSshTunnel('provisional', 'prod-host', 9800, deps);
  rekeySshTunnel('provisional', 'real-id');
  spawned[0].emit('exit', 0);

  const next = makeDeps({ port: 18084 });
  const url = await startSshTunnel('real-id', 'prod-host', 9800, next.deps);
  assert.equal(url, 'http://127.0.0.1:18084');
  assert.equal(next.spawned.length, 1);
  stopSshTunnel('real-id');
});

test('startSshTunnel rejects when ssh exits early or fails to spawn', async (t) => {
  t.after(() => stopAllSshTunnels());

  const early = makeDeps({
    port: 18085,
    behavior: (command, args, opts) => {
      const child = fakeChild(command, args, opts);
      setImmediate(() => child.emit('exit', 255));
      return child;
    },
  });
  await assert.rejects(
    () => startSshTunnel('conn-fail-exit', 'prod-host', 9800, early.deps),
    /exited with code 255/,
  );

  const errored = makeDeps({
    port: 18086,
    behavior: (command, args, opts) => {
      const child = fakeChild(command, args, opts);
      setImmediate(() => child.emit('error', new Error('ssh not found')));
      return child;
    },
  });
  await assert.rejects(
    () => startSshTunnel('conn-fail-error', 'prod-host', 9800, errored.deps),
    /ssh -L tunnel failed: ssh not found/,
  );
});

test('startSshTunnel fails if the tunnel exits 0 before it settles', async () => {
  const deps = {
    spawnImpl: (command, args, opts) => {
      const child = fakeChild(command, args, opts);
      setImmediate(() => child.emit('exit', 0));
      return child;
    },
    findFreeLocalPortImpl: async () => 18087,
    tunnelSettleMs: 50,
  };
  await assert.rejects(
    () => startSshTunnel('conn-exit-zero', 'prod-host', 9800, deps),
    /exited before forwarding was established/,
  );
});

function fakeExecFile(stdout, err = null) {
  const calls = [];
  const execFileImpl = (command, args, opts, cb) => {
    calls.push({ command, args, opts });
    if (err) cb(err, '', err.stderrText || '');
    else cb(null, stdout, '');
  };
  return { calls, execFileImpl };
}

test('bootstrapRemoteHost tunnels a non-Tailscale host and returns the local URL', async (t) => {
  t.after(() => stopAllSshTunnels());
  const { calls, execFileImpl } = fakeExecFile(
    'POSSE_REMOTE_URL=http://192.168.1.20:9800\nPOSSE_REMOTE_TOKEN=tok_local_1\n',
  );
  const { spawned, deps } = makeDeps({ port: 18090, execFileImpl });

  const result = await bootstrapRemoteHost('prod', {
    version: '1.2.3',
    sourceDir: '/tmp/remote-bundle',
    connectionId: 'remote:ssh:prod',
    deps,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'bash');
  assert.match(calls[0].args[0], /scripts\/posse-remote-bootstrap\.sh$/);
  assert.deepEqual(calls[0].args.slice(1), ['prod', '1.2.3', '/tmp/remote-bundle']);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args.slice(-1), ['prod']);
  assert.deepEqual(result, {
    baseUrl: 'http://127.0.0.1:18090',
    token: 'tok_local_1',
    tunneled: true,
  });
  stopSshTunnel('remote:ssh:prod');
});

test('bootstrapRemoteHost uses the Tailscale URL directly without a tunnel', async () => {
  const { execFileImpl } = fakeExecFile(
    'POSSE_REMOTE_URL=http://100.101.102.103:9800\nPOSSE_REMOTE_TOKEN=tok_ts_2\n',
  );
  const { spawned, deps } = makeDeps({ port: 18091, execFileImpl });

  const result = await bootstrapRemoteHost('prod', { connectionId: 'remote:ssh:prod', deps });

  assert.deepEqual(result, { baseUrl: 'http://100.101.102.103:9800', token: 'tok_ts_2' });
  assert.equal(spawned.length, 0);
});

test('bootstrapRemoteHost falls back to the script URL if the tunnel cannot start', async (t) => {
  t.after(() => stopAllSshTunnels());
  const { execFileImpl } = fakeExecFile(
    'POSSE_REMOTE_URL=http://192.168.1.21:9800\nPOSSE_REMOTE_TOKEN=tok_lan_3\n',
  );
  const deps = {
    execFileImpl,
    tunnelSettleMs: 5,
    findFreeLocalPortImpl: async () => 18092,
    spawnImpl: (command, args, opts) => {
      const child = fakeChild(command, args, opts);
      setImmediate(() => child.emit('exit', 255));
      return child;
    },
  };

  const result = await bootstrapRemoteHost('prod', { connectionId: 'remote:ssh:prod', deps });
  assert.deepEqual(result, { baseUrl: 'http://192.168.1.21:9800', token: 'tok_lan_3' });
});

test('bootstrapRemoteHost surfaces script failures and malformed output', async () => {
  const { execFileImpl } = fakeExecFile('', {
    name: 'Error',
    message: 'Command failed',
    stderrText: 'line one\nline two: ssh refused\n',
  });
  await assert.rejects(
    () => bootstrapRemoteHost('prod', { deps: { execFileImpl } }),
    /Bootstrap failed: Command failed[\s\S]*ssh refused/,
  );

  const { execFileImpl: incomplete } = fakeExecFile('POSSE_REMOTE_URL=http://192.168.1.20:9800\n');
  await assert.rejects(
    () => bootstrapRemoteHost('prod', { deps: { execFileImpl: incomplete } }),
    /no connect info/,
  );
  await assert.rejects(() => bootstrapRemoteHost('  '), /ssh host is required/);
});
