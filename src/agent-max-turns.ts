// Agent Max Turns: 0 = unlimited (the default). Positive values 3-999 cap
// the agent loop; user stop, stop causes and gates still apply either way.
//
// Older builds defaulted to 10 and persisted that 10 into both the default
// settings (localStorage) and every project file (.copas), so changing the
// code default alone never reached existing users: the stored 10 kept
// winning. Stored values therefore carry a one-time migration marker
// (`agentMaxTurnsDefaultMigrated` / `agent_max_turns_default_migrated`).
// Without the marker, a stored 10 is treated as the old default and becomes
// 0; with the marker, 10 is a deliberate choice and is respected.

export const DEFAULT_AGENT_MAX_TURNS = 0;
export const LEGACY_DEFAULT_AGENT_MAX_TURNS = 10;

export function normalizeAgentMaxTurns(value: unknown): number {
  const n = typeof value === 'number' ? Math.trunc(value) : NaN;
  return n === 0 || (n >= 3 && n <= 999) ? n : DEFAULT_AGENT_MAX_TURNS;
}

export function resolveStoredAgentMaxTurns(value: unknown, defaultMigrated: unknown): number {
  const normalized = normalizeAgentMaxTurns(value);
  if (defaultMigrated !== true && normalized === LEGACY_DEFAULT_AGENT_MAX_TURNS) {
    return DEFAULT_AGENT_MAX_TURNS;
  }
  return normalized;
}
