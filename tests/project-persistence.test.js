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

test('cleanup removes a stale project and all path-keyed sidebar state', () => {
  const { cleanupStaleProjectPersistence } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const stale = '/tmp/stale-copilot-history';
  const keep = '/projects/keep';
  const result = cleanupStaleProjectPersistence({
    projects: [
      { path: stale, pinned: true, addedAt: 1 },
      { path: keep, pinned: false, addedAt: 2 },
    ],
    stalePaths: [stale],
    expandedProjects: new Set([stale, keep]),
    searchCollapsedProjects: new Set([stale]),
    showArchivedProjects: new Set([stale]),
    expandedAgentGroups: new Set([`${stale}::copilot`, `${keep}::claude`]),
    normalizePath: (value) => value,
  });

  assert.deepEqual(result.projects.map((project) => project.path), [keep]);
  assert.deepEqual([...result.expandedProjects], [keep]);
  assert.deepEqual([...result.searchCollapsedProjects], []);
  assert.deepEqual([...result.showArchivedProjects], []);
  assert.deepEqual([...result.expandedAgentGroups], [`${keep}::claude`]);
});

test('projects-list payload normalization supports explicit and legacy responses', () => {
  const { normalizeProjectsListPayload } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const project = { path: '/projects/keep' };

  assert.deepEqual(normalizeProjectsListPayload({
    projects: [project],
    staleProjectPaths: ['/tmp/stale'],
  }), {
    projects: [project],
    staleProjectPaths: ['/tmp/stale'],
  });
  assert.deepEqual(normalizeProjectsListPayload([project]), {
    projects: [project],
    staleProjectPaths: [],
  });
});

// #131: a worktree alias record's name must never become the canonical project's label.
function worktreeResolver(aliasToCanonical) {
  return (savedPath) => {
    const canonical = aliasToCanonical[savedPath] || savedPath;
    return { savedKey: savedPath, canonicalKey: canonical, canonicalPath: canonical };
  };
}

test('coalescing never copies a worktree alias name onto the canonical project (alias first)', () => {
  const { coalesceSavedProjects } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const root = '/work/Kompany';
  const wt = '/work/copilot-worktrees/Kompany/master-studious-spork';
  const result = coalesceSavedProjects(
    [
      { path: wt, pinned: true, addedAt: 1, name: 'master-studious-spork' },
      { path: root, pinned: false, addedAt: 5 },
    ],
    worktreeResolver({ [wt]: root }),
  );
  assert.deepEqual(result, [{ path: root, pinned: true, addedAt: 1 }]);
});

test('coalescing never copies a worktree alias name onto the canonical project (canonical first)', () => {
  const { coalesceSavedProjects } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const root = '/work/Kompany';
  const wt = '/work/copilot-worktrees/Kompany/master-studious-spork';
  const result = coalesceSavedProjects(
    [
      { path: root, pinned: false, addedAt: 5 },
      { path: wt, pinned: false, addedAt: 1, name: 'master-studious-spork' },
    ],
    worktreeResolver({ [wt]: root }),
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].name, undefined);
});

test('coalescing keeps an explicit rename saved on the canonical record', () => {
  const { coalesceSavedProjects } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const root = '/work/Kompany';
  const wt = '/work/copilot-worktrees/Kompany/master-studious-spork';
  const result = coalesceSavedProjects(
    [
      { path: wt, pinned: false, addedAt: 1, name: 'master-studious-spork' },
      { path: root, pinned: false, addedAt: 5, name: 'Company site' },
    ],
    worktreeResolver({ [wt]: root }),
  );
  assert.equal(result[0].name, 'Company site');
});

test('add, resume in worktree and reload cycles never set a project name', () => {
  const { coalesceSavedProjects } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const root = '/work/Kompany';
  const wt = '/work/copilot-worktrees/Kompany/master-studious-spork';
  // Added project plus a session-registered worktree entry (no names), reloaded repeatedly.
  let state = [{ path: root, pinned: false, addedAt: 1 }, { path: wt, pinned: false, addedAt: 2 }];
  for (let i = 0; i < 3; i++) {
    state = JSON.parse(JSON.stringify(coalesceSavedProjects(state, worktreeResolver({ [wt]: root }))));
    state.push({ path: wt, pinned: false, addedAt: 3 });
  }
  assert.ok(state.every((p) => p.name === undefined));
});

test('explicit rename persists a custom name; the prefilled basename or blank clears it', () => {
  const { normalizeProjectRename } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  assert.equal(normalizeProjectRename('  Company site ', '/work/Kompany'), 'Company site');
  assert.equal(normalizeProjectRename('Kompany', '/work/Kompany'), undefined);
  assert.equal(normalizeProjectRename('   ', '/work/Kompany'), undefined);
  assert.equal(normalizeProjectRename('master-studious-spork', '/work/copilot-worktrees/Kompany/master-studious-spork'), undefined);
});

test('repair clears a name copied from a worktree alias and reports the prior value', () => {
  const { repairAliasDerivedProjectName } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const entry = { path: '/work/Kompany', pinned: false, addedAt: 1, name: 'master-studious-spork' };
  const cleared = repairAliasDerivedProjectName(entry, ['/work/copilot-worktrees/Kompany/master-studious-spork']);
  assert.equal(cleared, 'master-studious-spork');
  assert.equal(entry.name, undefined);
});

test('repair leaves a genuine rename alone, including slug-shaped ones', () => {
  const { repairAliasDerivedProjectName } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  const renamed = { path: '/work/Kompany', pinned: false, addedAt: 1, name: 'quick-brown-fox' };
  assert.equal(repairAliasDerivedProjectName(renamed, ['/work/copilot-worktrees/Kompany/master-studious-spork']), undefined);
  assert.equal(renamed.name, 'quick-brown-fox');
  const redundant = { path: '/work/Kompany', pinned: false, addedAt: 1, name: 'Kompany' };
  assert.equal(repairAliasDerivedProjectName(redundant, []), 'Kompany');
  assert.equal(redundant.name, undefined);
});

test('projectFolderName returns the basename used for search and tooltips', () => {
  const { projectFolderName } = loadTypeScriptModule('src/renderer/project-persistence.ts');
  assert.equal(projectFolderName('/Users/x/My Apps/Kompany/'), 'Kompany');
  assert.equal(projectFolderName('C:\\code\\Kompany'), 'Kompany');
});
