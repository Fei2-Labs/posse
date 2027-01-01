import * as fs from 'fs';
import type { PtyBackend, PtySessionSnapshot } from './pty-backend';

// #125: "Start PTY daemon on launch" policy. ACP-only users do not need the background
// PTY daemon (or its port binding), so the app can skip spawning it at startup.
// Missing/malformed file defaults to ON for backward compatibility.
export interface PtyDaemonPolicy {
  startOnLaunch: boolean;
}

export function loadPtyDaemonPolicy(filePath: string): PtyDaemonPolicy {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return { startOnLaunch: data?.startOnLaunch !== false };
  } catch {
    return { startOnLaunch: true };
  }
}

export function savePtyDaemonPolicy(filePath: string, startOnLaunch: boolean): boolean {
  try {
    fs.writeFileSync(filePath, JSON.stringify({ startOnLaunch }));
    return true;
  } catch {
    return false;
  }
}

/**
 * A PtyBackend that does not connect to (or spawn) the PTY daemon until a PTY session is
 * actually needed. Used when "Start PTY daemon on launch" is off: reads report no sessions
 * and per-session operations are no-ops (no session can exist yet), while create() or an
 * explicit restart() starts the daemon on demand so raw terminals keep working.
 */
export class LazyPtyBackend implements PtyBackend {
  private backend: PtyBackend | null = null;
  private starting: Promise<PtyBackend> | null = null;

  constructor(private readonly connect: () => Promise<PtyBackend>) {}

  isStarted(): boolean {
    return this.backend !== null;
  }

  private ensureStarted(): Promise<PtyBackend> {
    if (this.backend) return Promise.resolve(this.backend);
    if (!this.starting) {
      this.starting = this.connect().then(
        (backend) => { this.backend = backend; return backend; },
        (error) => { this.starting = null; throw error; },
      );
    }
    return this.starting;
  }

  async create(cwd: string, presetCommand: string, themeId: string, envOverrides?: Record<string, string>): Promise<PtySessionSnapshot> {
    const backend = await this.ensureStarted();
    return backend.create(cwd, presetCommand, themeId, envOverrides);
  }

  async write(id: string, data: string): Promise<void> {
    if (this.backend) await this.backend.write(id, data);
  }

  async resize(id: string, cols: number, rows: number, source?: 'local' | 'remote'): Promise<void> {
    if (this.backend) await this.backend.resize(id, cols, rows, source);
  }

  addRemoteViewer(id: string): void {
    this.backend?.addRemoteViewer(id);
  }

  removeRemoteViewer(id: string): void {
    this.backend?.removeRemoteViewer(id);
  }

  async destroy(id: string): Promise<void> {
    if (this.backend) await this.backend.destroy(id);
  }

  getSession(id: string): PtySessionSnapshot | undefined {
    return this.backend?.getSession(id);
  }

  getAllSessions(): PtySessionSnapshot[] {
    return this.backend ? this.backend.getAllSessions() : [];
  }

  async captureResumeFromBuffer(id: string): Promise<void> {
    if (this.backend) await this.backend.captureResumeFromBuffer(id);
  }

  async rename(id: string, title: string): Promise<void> {
    if (this.backend) await this.backend.rename(id, title);
  }

  async regenerateTitle(id: string): Promise<void> {
    if (this.backend) await this.backend.regenerateTitle(id);
  }

  async setProvider(id: string, provider: string | null): Promise<void> {
    if (this.backend) await this.backend.setProvider(id, provider);
  }

  async refreshSessions(): Promise<PtySessionSnapshot[]> {
    return this.backend ? this.backend.refreshSessions() : [];
  }

  async getRawBuffer(id: string): Promise<string> {
    return this.backend ? this.backend.getRawBuffer(id) : '';
  }

  async restart(): Promise<void> {
    // Not started yet: starting it fresh is equivalent to a restart.
    if (!this.backend) {
      await this.ensureStarted();
      return;
    }
    await this.backend.restart();
  }
}
