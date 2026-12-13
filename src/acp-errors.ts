/** JSON-RPC or policy failure returned by Kiro. */
export class KiroACPError extends Error {
  readonly name = "KiroACPError" as const
  constructor(message: string, readonly code?: number, readonly data?: unknown) { super(message) }
}

/** Failure of the Kiro transport. */
export class KiroACPConnectionError extends Error {
  readonly name = "KiroACPConnectionError" as const
  constructor(message: string, readonly reason?: "agent-isolation") { super(message) }
}
