import { KiroACPError } from "./acp-errors"

const STDERR_BYTES = 4096
const V3_PLATFORM_REFUSAL = "V3 is currently not supported on this system"
const V2_MANAGED_REFUSAL = "Your administrator has turned off the Kiro CLI V2 agent on this device."

export type LaunchRejection = "engine flag rejected" | "v3 value rejected" | "v2 value rejected" | "workspace trust rejected"

function startupText(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > STDERR_BYTES || Buffer.byteLength(value) > STDERR_BYTES) return
  return value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Global loader/authentication failures veto engine classification; they do not prove another engine can run. */
export function isEnginePrerequisiteFailure(value: unknown): boolean {
  const text = startupText(value)
  return text !== undefined && (/version [`']GLIBC_[0-9.]+['`] not found/.test(text) ||
    /^(?:Authentication required\.\s*)?Not logged in\.[^\r\n]*$/m.test(text))
}

/** Read only bounded, canonical engine-refusal lines; quoted logs, prerequisites and other messages provide no authority. */
export function documentedEngineRefusal(engine: "v2" | "v3", value: unknown): string | undefined {
  const text = startupText(value)
  if (text === undefined || isEnginePrerequisiteFailure(text)) return
  const cause = engine === "v3" ? V3_PLATFORM_REFUSAL : V2_MANAGED_REFUSAL
  if ([cause, `Error: ${cause}`, `error: ${cause}`].includes(text.trim())) return cause
}

/** Recognize the captured login-only initialize wrapper, not ordinary missing engine capabilities. */
export function isUnauthenticatedInitialize(value: unknown): boolean {
  if (!record(value) || value.protocolVersion !== 1 || !record(value.agentCapabilities)) return false
  const capabilities = value.agentCapabilities, methods = value.authMethods
  return capabilities.loadSession === false && record(capabilities.auth) && Object.keys(capabilities.auth).length === 0 &&
    record(capabilities.sessionCapabilities) && Object.keys(capabilities.sessionCapabilities).length === 0 &&
    Array.isArray(methods) && methods.length === 1 && record(methods[0]) && methods[0].id === "kiro-login"
}

/** Capture bounded launch evidence; only closed normal exits prove named refusals, and only exit-2 proves flag rejection.
 * Initialization, spawn/signal failure, prerequisites or overflow disable launch classification. */
export class EngineLaunchEvidence {
  private readonly chunks: Buffer[] = []
  private bytes = 0
  private overflow = false
  private code: number | null | undefined
  private signal: string | null | undefined
  private closed = false
  initialized = false
  failedToSpawn = false

  stderr(chunk: Buffer): void {
    if (this.bytes + chunk.length > STDERR_BYTES) this.overflow = true
    const kept = chunk.subarray(0, Math.max(0, STDERR_BYTES - this.bytes))
    if (kept.length) this.chunks.push(Buffer.from(kept))
    this.bytes += kept.length
  }

  exit(code: number | null, signal: string | null): void { this.code = code; this.signal = signal }
  close(): void { this.closed = true }

  prerequisiteFailure(): boolean {
    return !this.overflow && isEnginePrerequisiteFailure(Buffer.concat(this.chunks).toString("utf8"))
  }

  rejection(engine: "v2" | "v3"): LaunchRejection | undefined {
    if (!this.closed || this.code !== 2 || this.signal !== null || this.initialized || this.failedToSpawn || this.overflow) return
    const text = Buffer.concat(this.chunks).toString("utf8").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    if (isEnginePrerequisiteFailure(text)) return
    if (/^error:\s+unexpected argument ['"]--agent-engine['"] found\s*$/m.test(text)) return "engine flag rejected"
    const value = new RegExp(`^error:\\s+invalid value ['"]${engine}['"] for ['"]--agent-engine(?:\\s+<[^>\\r\\n]{1,80}>)?['"](?:[^\\r\\n]*)$`, "m")
    if (value.test(text)) return engine === "v3" ? "v3 value rejected" : "v2 value rejected"
    if (engine === "v3" && (/^error:\s+unexpected argument ['"]--workspace-trust['"] found\s*$/m.test(text) ||
      /^error:\s+invalid value ['"]untrusted['"] for ['"]--workspace-trust(?:\s+<[^>\r\n]{1,80}>)?['"][^\r\n]*$/m.test(text))) return "workspace trust rejected"
  }

  unavailable(engine: "v2" | "v3"): string | undefined {
    if (!this.closed || this.code === undefined || this.code === null || this.signal !== null || this.initialized || this.failedToSpawn || this.overflow) return
    const text = Buffer.concat(this.chunks).toString("utf8")
    if (isEnginePrerequisiteFailure(text)) return
    for (const line of text.split(/\r?\n/)) {
      const refusal = documentedEngineRefusal(engine, line)
      if (refusal) return refusal
    }
  }
}

/** A positively evidenced v2 compatibility failure, never an unclassified transport/authentication failure. */
export class KiroV2CompatibilityError extends KiroACPError {
  constructor(readonly compatibilityCause: string) { super(`Kiro v2 unavailable: ${compatibilityCause}`, -1, { reason: "v2-unsupported" }) }
}
