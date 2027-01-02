/**
 * Pure helpers shared by the main process and renderer for Tier 1 SSH terminals.
 *
 * A Tier 1 session is a plain local PTY running `ssh <alias>`: the system ssh binary
 * reads ~/.ssh/config itself (HostName, User, Port, ProxyJump, keys, known_hosts), so
 * Posse only has to turn a host alias into a safe shell command.
 */

/** Characters that never need shell quoting in a host alias. */
const SHELL_SAFE_HOST = /^[A-Za-z0-9._@-]+$/;

/** Quote one argument for a POSIX shell (sh / bash / zsh). */
export function quoteShellArg(value: string): string {
  const text = String(value);
  if (text && SHELL_SAFE_HOST.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the command typed into a new PTY session to open a plain SSH terminal.
 * Throws when the host is empty. An alias starting with `-` would otherwise be parsed
 * as an ssh option, so it is passed after `--` (supported by OpenSSH).
 */
export function buildSshCommand(host: string): string {
  const alias = String(host || '').trim();
  if (!alias) throw new Error('SSH host is required');
  const quoted = quoteShellArg(alias);
  return alias.startsWith('-') ? `ssh -- ${quoted}` : `ssh ${quoted}`;
}
