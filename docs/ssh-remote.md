# SSH remote hosts

Posse has two levels of SSH support. Tier 1 opens a plain SSH terminal on the machine
running Posse. Tier 2 deploys a headless Posse backend to the remote host so agent sessions
live there and outlive the desktop app.

## Tier 1: SSH terminal from `~/.ssh/config`

1. Click **SSH** in the new-session toolbar (next to the CLI preset picker).
2. Pick a host alias. Posse reads `~/.ssh/config` and lists every connectable `Host`
   alias. Wildcard patterns (`Host *`, `Host *.example`) and negated patterns (`!bastion`)
   are skipped. `HostName` and `User` from the same block are shown as hints only.
   `Include` files are followed up to three levels deep.
3. Posse creates a local PTY session whose command is `ssh <alias>` (see
   `src/shared/ssh-host.ts`). The system `ssh` binary handles keys, agents, jump hosts and
   `known_hosts`. The session appears in the sidebar as `ssh: <alias>` and behaves like any
   other terminal (scrollback, resize, mobile mirror).

Aliases that start with `-` are passed after `--` so `ssh` does not read them as options.
Other aliases with shell metacharacters are single-quoted.

## Tier 2: remote 24/7 agent host

### Bootstrap

Open the host switcher in the top bar and choose **Bootstrap an SSH host…**, then pick an
alias. The desktop runs `scripts/posse-remote-bootstrap.sh <host> [version] [source-dir]`:

1. Detects the remote platform (macOS arm64/x64, Linux arm64/x64).
2. Installs a private Node runtime under `~/.posse-agent/node` (no sudo).
3. Rsyncs the remote bundle (`dist/`, `mobile/client/`, `package.json`,
   `package-lock.json`) to `~/.posse-agent/<version>/`.
4. Runs `npm install --omit=dev` on the host.
5. Restores the `+x` bit on node-pty's `spawn-helper`.
6. Starts `dist/main/headless.js` detached on port 9800 (idempotent: a live backend for
   the same version is reused, never restarted).
7. Prints two lines on stdout: `POSSE_REMOTE_URL=...` and `POSSE_REMOTE_TOKEN=...`.

The script writes progress to stderr, so stdout stays machine-readable. The headless
process connects to the host's detached PTY daemon and serves the same token-auth HTTP and
WebSocket API the mobile client uses. Sessions keep running when the desktop app closes.

The desktop connects with `RemoteServerBackend`, a `PtyBackend` implementation that
proxies session, file-tree, resumable-history and project calls over that API.

### Transport

- **Token + Tailscale (primary).** When the host reports a Tailscale address
  (`100.64.0.0/10`), the desktop talks to it directly with the bearer token.
- **`ssh -L` fallback.** When the reported URL is a LAN IP or hostname, the desktop runs
  `ssh -N -o ExitOnForwardFailure=yes -L <localPort>:127.0.0.1:9800 <host>` on a free
  local port in 18080–18180 and uses `http://127.0.0.1:<localPort>` instead. Tunnels are
  keyed by connection id, re-keyed once the real connection id is known, and stopped when
  the connection is removed or the app quits.

Manual hosts can also be added with a label, base URL and token.

### Multi-host windows

`ConnectionRegistry` holds the local connection (always present, never removed) and any
remote connections. Each Electron window is bound to exactly one connection. A window
shows one host; use **open in new window** in the host switcher to view another host in
parallel. PTY ids are connection-scoped so two hosts can both have a `term-1`.

### LLM access: remote-native vs borrow-my-Mac

- **Remote-native** is the 24/7 mode. Agents run on the remote host and get credentials
  there. For Claude, store a token from `claude setup-token` in the host switcher
  (**Claude subscription token…**). It is saved with mode 0600 in the app's userData and,
  when **Use my Claude subscription (new sessions)** is on, injected into new remote
  sessions as `CLAUDE_CODE_OAUTH_TOKEN`. Other providers need their keys or environment on
  the remote host. The user's Mac can be asleep or offline.
- **Borrow-my-Mac** uses the desktop as an interactive gateway for a host that has no LLM
  credentials of its own. It only works while the Mac and its connection are up, so it is
  interactive-only and not a 24/7 guarantee.

### Version handshake and re-bootstrap

Each remote backend reports its version on `GET /api/server-info`. **Check backend
version…** compares it with the app version. On a mismatch, **Re-bootstrap** deploys the
current version into a new `~/.posse-agent/<version>/` directory next to the running one.
Old sessions keep running on the old backend; new sessions go to the new version.

## Code map

| File | Role |
| --- | --- |
| `src/main/ssh-config.ts` | Electron-free `~/.ssh/config` parser and host listing |
| `src/shared/ssh-host.ts` | Pure `ssh <alias>` command builder and shell quoting |
| `src/main/remote-bootstrap.ts` | Bootstrap wrapper, output parsing, `ssh -L` tunnels |
| `src/main/headless.ts` | Electron-free backend entry point for the remote host |
| `scripts/posse-remote-bootstrap.sh` | Remote deploy and start recipe |
| `src/main/connection-registry.ts` | Connection map and active-connection pointer |
| `src/main/remote-server-backend.ts` | `PtyBackend` over the remote HTTP/WS API |

## Remaining work

- Remote hosts are not persisted across app restarts yet; re-running **Bootstrap an SSH
  host…** is safe because the script reuses a live backend for the same version.
- The remote API has no raw-buffer, regenerate-title or set-provider endpoints; those
  `RemoteServerBackend` calls degrade to local best-effort values.
- Mobile multi-host connections are tracked in #65.
- Tests for this slice run offline with fake `~/.ssh/config` files and mocked
  `spawn`/`execFile`: `tests/ssh-config.test.js`, `tests/remote-bootstrap.test.js`,
  `tests/connection-registry.test.js`.
