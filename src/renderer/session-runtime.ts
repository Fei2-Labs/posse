// Session runtime choice (#129): whether a session runs in the structured ACP view
// or a raw PTY terminal. "auto" delegates to the Settings default (which itself
// defaults to the built-in ACP allowlist).
export type SessionRuntimeChoice = 'auto' | 'acp' | 'pty';
export type ResolvedSessionRuntime = 'acp' | 'pty';

export function normalizeSessionRuntimeChoice(value: unknown): SessionRuntimeChoice {
  return value === 'acp' || value === 'pty' ? value : 'auto';
}

// A per-session override wins unless it is "auto"; "auto" follows the Settings default.
export function effectiveSessionRuntimeChoice(
  override: unknown,
  defaultChoice: unknown,
): SessionRuntimeChoice {
  const requested = normalizeSessionRuntimeChoice(override);
  if (requested !== 'auto') return requested;
  return normalizeSessionRuntimeChoice(defaultChoice);
}

// Persisted closed-session records store the resolved runtime ('acp' | 'pty').
// Older records have no field and keep following the default (auto).
export function closedSessionRuntimeChoice(runtime: unknown): SessionRuntimeChoice {
  return runtime === 'acp' || runtime === 'pty' ? runtime : 'auto';
}

export function runtimeBadgeText(runtime: ResolvedSessionRuntime): string {
  return runtime === 'acp' ? 'ACP' : 'PTY';
}

export function runtimeBadgeTitle(runtime: ResolvedSessionRuntime): string {
  return runtime === 'acp' ? 'Structured session view (ACP)' : 'Raw terminal (PTY)';
}

export function runtimeChoiceLabel(choice: SessionRuntimeChoice): string {
  if (choice === 'acp') return 'Structured (ACP)';
  if (choice === 'pty') return 'Terminal (PTY)';
  return 'Auto';
}
