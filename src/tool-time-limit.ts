const DEFAULT_MINUTES = 45
const MARGIN_MS = 30_000
const MAX_CALL_MS = 2_147_483_647 - 2 * MARGIN_MS

export interface ToolTimeLimits {
  callMs: number
  bridgeMs: number
  holdMs: number
}

/** Derive the per-call time limit and its transport margins from minutes. */
export function deriveToolTimeLimits(minutes = DEFAULT_MINUTES): ToolTimeLimits {
  const validMinutes = Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_MINUTES
  const callMs = Math.max(1, Math.floor(Math.min(validMinutes * 60_000, MAX_CALL_MS)))
  return {
    callMs,
    bridgeMs: callMs + MARGIN_MS,
    holdMs: callMs + 2 * MARGIN_MS,
  }
}
