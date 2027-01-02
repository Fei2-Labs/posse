/**
 * Parse OpenSSH client config (`~/.ssh/config`) into connectable Host aliases.
 *
 * Electron-free so the discovery logic can be unit-tested offline against a fake
 * config and an injected file reader. The renderer receives these entries from
 * the `ssh:list-hosts` IPC handler and opens `ssh <alias>` sessions from them.
 *
 * Rules:
 *  - Every pattern on a `Host` line is collected, except wildcard/negated patterns
 *    (`*`, `?`, leading `!`) which are not connectable targets.
 *  - `HostName` and `User` from the same block are attached as display-only hints.
 *    The system ssh binary still resolves the real values when the session runs.
 *  - `Include` directives are followed (relative paths resolve under `~/.ssh`), with
 *    a small depth cap to guard against include cycles.
 *  - `Match` lines end the current Host block, so their directives are not attached
 *    to the previous host.
 *  - First occurrence of an alias wins.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface SshHostEntry {
  host: string;
  hostName?: string;
  user?: string;
}

export interface SshConfigOptions {
  /** Home directory for resolving `~` and the default `~/.ssh/config`. Defaults to os.homedir(). */
  homeDir?: string;
  /** Explicit config file path. Defaults to `<homeDir>/.ssh/config`. */
  configPath?: string;
  /** Injectable reader; returns null when missing/unreadable. Defaults to the real filesystem. */
  readFile?: (filePath: string) => string | null;
}

const MAX_INCLUDE_DEPTH = 3;

function defaultReadFile(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

export function expandUserPath(filePath: string, homeDir: string = os.homedir()): string {
  if (filePath === '~') return homeDir;
  if (filePath.startsWith('~/')) return path.join(homeDir, filePath.slice(2));
  return filePath;
}

/**
 * Split one config line into tokens. OpenSSH accepts `Keyword value...` and
 * `Keyword=value`; quoted values keep spaces and `#`. A `#` at the start of a
 * token starts a trailing comment.
 */
function tokenizeSshLine(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  let quoted = false;

  const flush = (): void => {
    if (tokenStarted) tokens.push(current);
    current = '';
    tokenStarted = false;
    quoted = false;
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      quoted = true;
      continue;
    }
    if (!quoted && ch === '#' && !tokenStarted) break;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '=') {
      flush();
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  flush();
  return tokens;
}

function parseInto(
  content: string,
  opts: Required<Pick<SshConfigOptions, 'homeDir' | 'readFile'>>,
  seen: Set<string>,
  out: SshHostEntry[],
  depth: number,
): void {
  // Hosts declared in the current block, awaiting HostName/User hints.
  let pending: SshHostEntry[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const tokens = tokenizeSshLine(line);
    if (tokens.length === 0) continue;
    const keyword = tokens[0].toLowerCase();
    const args = tokens.slice(1);

    if (keyword === 'host') {
      pending = [];
      for (const pattern of args) {
        if (!pattern) continue;
        if (pattern.includes('*') || pattern.includes('?')) continue;
        if (pattern.startsWith('!')) continue; // negated pattern, not a target
        if (seen.has(pattern)) continue;
        seen.add(pattern);
        const entry: SshHostEntry = { host: pattern };
        out.push(entry);
        pending.push(entry);
      }
    } else if (keyword === 'match') {
      // Directives after Match are conditional; they do not describe the previous Host.
      pending = [];
    } else if (keyword === 'hostname' && args[0]) {
      for (const entry of pending) if (!entry.hostName) entry.hostName = args[0];
    } else if (keyword === 'user' && args[0]) {
      for (const entry of pending) if (!entry.user) entry.user = args[0];
    } else if (keyword === 'include' && depth < MAX_INCLUDE_DEPTH) {
      for (const inc of args) {
        const base = expandUserPath(inc, opts.homeDir);
        const resolved = path.isAbsolute(base) ? base : path.join(opts.homeDir, '.ssh', base);
        const included = opts.readFile(resolved);
        if (included != null) parseInto(included, opts, seen, out, depth + 1);
      }
    }
  }
}

/** Parse config text into host entries. Exposed for tests and callers with their own source. */
export function parseSshConfig(content: string, opts: SshConfigOptions = {}): SshHostEntry[] {
  const out: SshHostEntry[] = [];
  const resolved: Required<Pick<SshConfigOptions, 'homeDir' | 'readFile'>> = {
    homeDir: opts.homeDir ?? os.homedir(),
    readFile: opts.readFile ?? defaultReadFile,
  };
  parseInto(content, resolved, new Set<string>(), out, 0);
  return out;
}

/**
 * List connectable host aliases from `~/.ssh/config` (or `opts.configPath`).
 * Never throws: a missing or unreadable config yields an empty list.
 */
export function listSshHosts(opts: SshConfigOptions = {}): SshHostEntry[] {
  try {
    const homeDir = opts.homeDir ?? os.homedir();
    const configPath = opts.configPath ?? path.join(homeDir, '.ssh', 'config');
    const readFile = opts.readFile ?? defaultReadFile;
    const content = readFile(configPath);
    if (content == null) return [];
    const out: SshHostEntry[] = [];
    parseInto(content, { homeDir, readFile }, new Set<string>(), out, 0);
    return out;
  } catch {
    return [];
  }
}
