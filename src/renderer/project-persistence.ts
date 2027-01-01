export type PersistedProject = {
  path: string;
  pinned: boolean;
  addedAt: number;
  name?: string;
};

export type ProjectPersistenceState<T extends PersistedProject> = {
  projects: T[];
  stalePaths: string[];
  expandedProjects: Set<string>;
  searchCollapsedProjects: Set<string>;
  showArchivedProjects: Set<string>;
  expandedAgentGroups: Set<string>;
  normalizePath: (value: string) => string;
};

export type ProjectsListPayload<T> = {
  projects: T[];
  staleProjectPaths: string[];
};

/** Accept pre-migration array responses while preferring the explicit response contract. */
export function normalizeProjectsListPayload<T>(
  payload: T[] | ProjectsListPayload<T>,
): ProjectsListPayload<T> {
  if (Array.isArray(payload)) return { projects: payload, staleProjectPaths: [] };
  return {
    projects: Array.isArray(payload?.projects) ? payload.projects : [],
    staleProjectPaths: Array.isArray(payload?.staleProjectPaths) ? payload.staleProjectPaths : [],
  };
}

/**
 * Remove backend-confirmed stale paths from every persisted sidebar state
 * collection. The caller remains responsible for writing the resulting sets.
 */
export function cleanupStaleProjectPersistence<T extends PersistedProject>(
  state: ProjectPersistenceState<T>,
): Omit<ProjectPersistenceState<T>, 'stalePaths' | 'normalizePath'> {
  const staleKeys = new Set(state.stalePaths.map(state.normalizePath));
  const removeKeys = (values: Set<string>): Set<string> =>
    new Set(Array.from(values).filter((value) => !staleKeys.has(state.normalizePath(value))));
  const expandedAgentGroups = new Set(Array.from(state.expandedAgentGroups).filter((groupKey) => {
    const separator = groupKey.lastIndexOf('::');
    if (separator < 0) return true;
    return !staleKeys.has(state.normalizePath(groupKey.slice(0, separator)));
  }));

  return {
    projects: state.projects.filter((project) => !staleKeys.has(state.normalizePath(project.path))),
    expandedProjects: removeKeys(state.expandedProjects),
    searchCollapsedProjects: removeKeys(state.searchCollapsedProjects),
    showArchivedProjects: removeKeys(state.showArchivedProjects),
    expandedAgentGroups,
  };
}

/** Folder basename of a project path (the default display label). */
export function projectFolderName(projectPath: string): string {
  const parts = projectPath.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || projectPath;
}

/**
 * Value to persist as `name` after an explicit user rename. Empty input or the
 * folder basename clears the custom name, so committing the prefilled default
 * (or pressing Enter/blur without typing) never pins a label onto the entry.
 */
export function normalizeProjectRename(input: string, projectPath: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed || trimmed === projectFolderName(projectPath)) return undefined;
  return trimmed;
}

/**
 * Fold saved entries that resolve to the same canonical project (e.g. Git
 * linked worktrees) into one record. Only a record saved under the canonical
 * path itself may contribute `name`; an alias record's name (often a worktree's
 * generated folder name) must never become the canonical project's label.
 */
export function coalesceSavedProjects<T extends PersistedProject>(
  saved: T[],
  canonicalKeyOf: (savedPath: string) => { savedKey: string; canonicalKey: string; canonicalPath: string },
): T[] {
  const coalesced = new Map<string, T>();
  for (const entry of saved) {
    const { savedKey, canonicalKey, canonicalPath } = canonicalKeyOf(entry.path);
    const isCanonicalRecord = savedKey === canonicalKey;
    const existing = coalesced.get(canonicalKey);
    if (!existing) {
      const next = { ...entry, path: canonicalPath };
      if (!isCanonicalRecord) delete next.name;
      coalesced.set(canonicalKey, next);
    } else {
      existing.pinned = existing.pinned || entry.pinned;
      existing.addedAt = Math.min(existing.addedAt, entry.addedAt);
      if (isCanonicalRecord) {
        if (entry.name) existing.name = entry.name;
        else delete existing.name;
      }
    }
  }
  return Array.from(coalesced.values());
}

/**
 * One-time repair for names written by the alias-merge bug above: a canonical
 * project whose persisted `name` equals the folder name of one of its own
 * worktree/alias checkouts (and not its own folder name) had that label copied
 * from the alias. A name equal to the project's own folder name is redundant.
 * Returns the cleared value so the caller can log it; user renames that do not
 * match an alias folder name are left untouched.
 */
export function repairAliasDerivedProjectName<T extends PersistedProject>(
  entry: T,
  aliasPaths: string[],
): string | undefined {
  const name = entry.name;
  if (!name) return undefined;
  const own = projectFolderName(entry.path);
  if (name === own) {
    delete entry.name;
    return name;
  }
  const aliasNames = new Set(aliasPaths.map(projectFolderName).filter((n) => n !== own));
  if (!aliasNames.has(name)) return undefined;
  delete entry.name;
  return name;
}
