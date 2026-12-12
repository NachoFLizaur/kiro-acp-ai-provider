/** JSON-RPC or policy failure returned by Kiro. */
export class KiroACPError extends Error {
  readonly name = "KiroACPError" as const
  constructor(message: string, readonly code?: number, readonly data?: unknown) { super(message) }
}

/** Failure of the Kiro transport. */
export class KiroACPConnectionError extends Error {
  readonly name = "KiroACPConnectionError" as const
  constructor(message: string) { super(message) }
}

/** Configured agent mode was not confirmed. @since 3.4.0 */
export const KIRO_MODE_REASON = "agent-mode-not-confirmed" as const
/** An explicit saved-session mode mismatch could not be restored. @since 3.4.0 */
export const KIRO_SESSION_RESTORE_REASON = "session-mode-not-restored" as const
/** The session's own bridge failed. @since 3.4.0 */
export const KIRO_BRIDGE_REASON = "session-bridge-failed" as const

/** The requested session was closed or replaced. @since 3.4.0 */
export const KIRO_SESSION_CLOSED_REASON = "session-closed" as const

/** Repeated agent-file migration produced an unsupported profile. @since 3.4.0 */
export const KIRO_PROFILE_MIGRATION_REASON = "agent-profile-migration-unsupported" as const
