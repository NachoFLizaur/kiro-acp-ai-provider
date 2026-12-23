/** JSON-RPC or policy failure returned by Kiro. */
export class KiroACPError extends Error {
  readonly name = "KiroACPError" as const
  constructor(message: string, readonly code?: number, readonly data?: unknown) { super(message) }
}

/** Failure of the Kiro transport. */
export class KiroACPConnectionError extends Error {
  readonly name = "KiroACPConnectionError" as const
  constructor(message: string, readonly reason?: "agent-isolation" | "acp-frame-too-large") { super(message) }
}

/** The peer exceeded the fixed ACP input frame budget. */
export class KiroACPFrameError extends KiroACPConnectionError {
  readonly reason = "acp-frame-too-large" as const
  constructor(readonly limit: number) { super(`ACP message exceeds ${limit} bytes`) }
}

export const V3_SESSION_CAUSES = {
  "startup-incomplete": "startup check incomplete",
  "unknown-session": "unknown session",
  "closed-session": "session was closed",
  "registration-incomplete": "session registration incomplete",
  "load-incomplete": "session load incomplete",
  "registration-conflict": "session registration superseded",
  "registration-overflow": "registration notification overflow",
  "reply-mode-mismatch": "session mode mismatch",
  "reply-config-mismatch": "config mode mismatch",
  "agent-not-found": "inline agent not found",
  "foreign-mode": "agent mode changed",
  "foreign-mode-selection": "foreign mode selection refused",
  "malformed-mode": "malformed mode notification",
  "malformed-config": "malformed config notification",
  "config-overflow": "session configuration budget exceeded",
  "malformed-update": "malformed session update",
  "malformed-notification": "malformed security notification",
  "malformed-bridge-status": "malformed own bridge status",
  "malformed-tools": "malformed tools notification",
  "foreign-tool": "foreign tool tag",
  "foreign-permission": "foreign tool permission requested",
  "unknown-tool-source": "unknown tool tag source",
  "readiness-timeout": "session tools readiness timed out",
  "tools-unobserved": "session tools were not observed",
  "own-tools-missing": "own bridge tags missing",
  "bridge-status-failed": "own bridge reported failure",
  "bridge-disconnected": "own bridge disconnected without cancellation",
} as const

export type V3SessionCause = keyof typeof V3_SESSION_CAUSES

/** A cached session-safety refusal with a distinct cause and a stable retry-guard prefix. */
export class KiroModeError extends KiroACPError {
  constructor(readonly modeCause: V3SessionCause) {
    super(`Kiro did not activate the configured agent mode: ${V3_SESSION_CAUSES[modeCause]}`, -1,
      { reason: `agent-mode-not-confirmed/${modeCause}`, cause: modeCause })
  }
}
