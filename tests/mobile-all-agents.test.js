const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.join(__dirname, '..');

function load(relativePath, requireOverride) {
  const filename = path.join(root, relativePath);
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filename,
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', output)(
    mod,
    mod.exports,
    requireOverride || require,
  );
  return mod.exports;
}

const { listResumableSessions } = load('src/main/resumable-sessions.ts');
const { parseResumeCommand } = load('src/main/pty-manager.ts', (id) => {
  if (id === 'node-pty' || id === './title-ai') return {};
  return require(id);
});

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'posse-resumable-'));
}

function withHome(home, fn) {
  const prev = process.env.HOME;
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function writeAt(file, content, mtimeMs) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const seconds = mtimeMs / 1000;
  fs.utimesSync(file, seconds, seconds);
}

function makeSqlite() {
  return require('node:sqlite');
}

test('mobile new-session picker lists the same five agents as desktop', () => {
  const app = fs.readFileSync(path.join(root, 'mobile/client/app.js'), 'utf8');
  const renderer = fs.readFileSync(path.join(root, 'src/renderer/app.ts'), 'utf8');
  const optionsMatch = app.match(/const BUILTIN_OPTIONS = (\[[\s\S]*?\n\]);/);
  assert.ok(optionsMatch, 'BUILTIN_OPTIONS should exist');
  const mobileOptions = new Function(`return ${optionsMatch[1]};`)();
  const mobileCommands = mobileOptions.map((opt) => opt.value);

  const desktopBlock = renderer.match(/function getAgentPickerOptions\(\)[\s\S]*?\n\}/)?.[0] || '';
  const desktopCommands = [...desktopBlock.matchAll(/command: '([^']+)'/g)]
    .map((m) => m[1])
    .filter(Boolean);
  assert.deepEqual(desktopCommands, [
    'claude --dangerously-skip-permissions',
    'codex -c sandbox_mode="danger-full-access" -c approval="never" -c network="enabled"',
    'copilot --allow-all --autopilot',
    'devin --permission-mode dangerous',
    'kiro-cli chat --trust-all-tools',
  ]);
  for (const command of desktopCommands) {
    assert.ok(mobileCommands.includes(command), `mobile picker missing ${command}`);
  }
});

test('resumable history returns all five agents for a cwd, mtime-sorted', () => {
  const home = tempHome();
  const cwd = path.join(home, 'project');
  const otherCwd = path.join(home, 'other-project');
  const base = Date.now() - 200_000;
  try {
    withHome(home, () => {
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, '-');
      const claudeId = '11111111-1111-4111-8111-111111111111';
      writeAt(
        path.join(home, '.claude', 'projects', encoded, `${claudeId}.jsonl`),
        JSON.stringify({ type: 'user', cwd, message: { content: 'Fix the Claude bug' } }) + '\n',
        base + 1000,
      );

      const codexId = '22222222-2222-4222-8222-222222222222';
      writeAt(
        path.join(home, '.codex', 'sessions', '2027', '01', '02', `rollout-2027-01-02T00-00-00-${codexId}.jsonl`),
        JSON.stringify({ type: 'session_meta', payload: { id: codexId, cwd } }) + '\n' +
          JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Fix the Codex bug' } }) + '\n',
        base + 2000,
      );

      writeAt(
        path.join(home, '.kiro', 'sessions', 'cli', 'kiro-1.json'),
        JSON.stringify({ session_id: 'kiro-1', cwd, title: 'Kiro session', updated_at: '2027-01-02T00:00:00Z' }),
        base + 3000,
      );

      const sqlite = makeSqlite();
      const copilotDb = path.join(home, '.copilot', 'session-store.db');
      fs.mkdirSync(path.dirname(copilotDb), { recursive: true });
      const copilot = new sqlite.DatabaseSync(copilotDb);
      copilot.exec('CREATE TABLE sessions (id TEXT, cwd TEXT, repository TEXT, summary TEXT, updated_at TEXT)');
      copilot.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(
        'copilot-1', '/', 'org/repo', 'Copilot session', new Date(base + 4000).toISOString(),
      );
      copilot.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?)').run(
        'copilot-other', otherCwd, '', 'Other folder Copilot', new Date(base + 9000).toISOString(),
      );
      copilot.close();

      const devinDb = path.join(home, '.local', 'share', 'devin', 'cli', 'sessions.db');
      fs.mkdirSync(path.dirname(devinDb), { recursive: true });
      const devin = new sqlite.DatabaseSync(devinDb);
      devin.exec(
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, title TEXT, last_activity_at INTEGER, hidden INTEGER NOT NULL DEFAULT 0)'
      );
      devin.prepare('INSERT INTO sessions (id, working_directory, backend_type, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, ?, 0)').run(
        'devin-1', cwd, 'devin', 'Devin session', base + 5000,
      );
      devin.prepare('INSERT INTO sessions (id, working_directory, backend_type, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, ?, 0)').run(
        'devin-other', otherCwd, 'devin', 'Other folder Devin', base + 8000,
      );
      devin.close();

      const results = listResumableSessions(cwd);
      assert.deepEqual(results.map((s) => s.agent), ['devin', 'copilot', 'kiro', 'codex', 'claude']);
      assert.deepEqual(results.map((s) => s.id), [
        'devin-1',
        'copilot-1',
        'kiro-1',
        codexId,
        claudeId,
      ]);
      assert.ok(results.every((s) => s.cwd === cwd), 'every returned session is scoped to the requested cwd');
      assert.equal(
        results.find((s) => s.agent === 'kiro').resumeCommand,
        'kiro-cli chat --trust-all-tools --resume-id kiro-1',
      );
      assert.equal(
        results.find((s) => s.agent === 'devin').resumeCommand,
        'devin --permission-mode dangerous -r devin-1',
      );
      assert.equal(
        results.find((s) => s.agent === 'copilot').resumeCommand,
        'copilot --allow-all --autopilot --resume copilot-1',
      );
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resumable history caps the merged multi-agent list at 40', () => {
  const home = tempHome();
  const cwd = path.join(home, 'project');
  const base = Date.now() - 100_000;
  try {
    withHome(home, () => {
      for (let i = 0; i < 45; i++) {
        writeAt(
          path.join(home, '.kiro', 'sessions', 'cli', `kiro-${i}.json`),
          JSON.stringify({ session_id: `kiro-${i}`, cwd, title: `Kiro ${i}` }),
          base + i * 100,
        );
      }
      const devinDb = path.join(home, '.local', 'share', 'devin', 'cli', 'sessions.db');
      fs.mkdirSync(path.dirname(devinDb), { recursive: true });
      const sqlite = makeSqlite();
      const devin = new sqlite.DatabaseSync(devinDb);
      devin.exec(
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, backend_type TEXT, title TEXT, last_activity_at INTEGER, hidden INTEGER NOT NULL DEFAULT 0)'
      );
      devin.prepare('INSERT INTO sessions (id, working_directory, backend_type, title, last_activity_at, hidden) VALUES (?, ?, ?, ?, ?, 0)').run(
        'devin-newest', cwd, 'devin', 'Devin newest', base + 5000,
      );
      devin.close();

      const results = listResumableSessions(cwd);
      assert.equal(results.length, 40);
      assert.equal(results[0].id, 'devin-newest');
      for (let i = 1; i < results.length; i++) {
        assert.ok(results[i - 1].mtimeMs >= results[i].mtimeMs, 'merged list is mtime-descending');
      }
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('parseResumeCommand keeps bypass flags for Devin, Kiro, and Copilot', () => {
  assert.deepEqual(parseResumeCommand('devin -r dev-1'), {
    command: 'devin --permission-mode dangerous -r dev-1',
    sessionId: 'dev-1',
  });
  assert.deepEqual(parseResumeCommand('devin --permission-mode dangerous -r dev-2'), {
    command: 'devin --permission-mode dangerous -r dev-2',
    sessionId: 'dev-2',
  });
  assert.deepEqual(parseResumeCommand('kiro-cli chat --resume-id kiro-2'), {
    command: 'kiro-cli chat --trust-all-tools --resume-id kiro-2',
    sessionId: 'kiro-2',
  });
  assert.deepEqual(parseResumeCommand('kiro-cli --resume-id kiro-3'), {
    command: 'kiro-cli chat --trust-all-tools --resume-id kiro-3',
    sessionId: 'kiro-3',
  });
  assert.deepEqual(parseResumeCommand('copilot --resume cop-1'), {
    command: 'copilot --allow-all --autopilot --resume cop-1',
    sessionId: 'cop-1',
  });
  assert.deepEqual(parseResumeCommand('claude --resume cl-1'), {
    command: 'claude --dangerously-skip-permissions --resume cl-1',
    sessionId: 'cl-1',
  });
});
