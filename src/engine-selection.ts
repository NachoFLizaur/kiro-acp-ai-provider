import { statSync } from "node:fs"
import { delimiter, isAbsolute } from "node:path"
import { resolveKiroExecutable } from "./kiro-command"
import type { ACPClientOptions } from "./acp-client"
import { KiroV3CompatibilityError } from "./kiro-engine"

type Compatibility = { supported: true } | { supported: false; cause: string }
const compatibility = new Map<string, Promise<Compatibility>>()
const warningKey = Symbol.for("kiro-acp-ai-provider.engine-fallback-warning")
const trustWarningKey = Symbol.for("kiro-acp-ai-provider.v3-trust-warning")
const warningProcess = process as typeof process & { [key: symbol]: unknown }

/** Read executable metadata before startup; unresolved or cwd-relative PATH identity disables cache reuse, never the compatibility check. */
export function kiroCliIdentity(options: ACPClientOptions): string | undefined {
  const env = { ...process.env, ...options.env }
  const paths = (env.PATH ?? "").split(delimiter)
  if (paths.some(path => !isAbsolute(path))) return
  try {
    const path = resolveKiroExecutable(env, options.cwd)
    const stat = statSync(path, { bigint: true })
    return JSON.stringify([path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String))
  } catch {}
}

/** Cache only an evidenced compatibility refusal; transient failures never enter this path. */
export function cacheEngineIncompatibility(identity: string | undefined, cause: string): void {
  if (!identity) return
  compatibility.set(identity, Promise.resolve({ supported: false, cause }))
  if (compatibility.size > 32) compatibility.delete(compatibility.keys().next().value!)
}

/** Read cached executable support before startup; incompatibility refuses, and an unknown identity always rechecks.
 * Unclassified failures are never cached. */
export async function checkEngineCompatibility(identity: string | undefined, check: () => Promise<void>): Promise<void> {
  if (!identity) return check()
  let pending = compatibility.get(identity)
  if (!pending) {
    pending = Promise.resolve().then(check).then<Compatibility, Compatibility>(() => ({ supported: true }), error => {
      if (error instanceof KiroV3CompatibilityError) return { supported: false, cause: error.compatibilityCause }
      if (compatibility.get(identity) === pending) compatibility.delete(identity)
      throw error
    })
    compatibility.set(identity, pending)
    if (compatibility.size > 32) compatibility.delete(compatibility.keys().next().value!)
  }
  const result = await pending
  if (!result.supported) throw new KiroV3CompatibilityError(result.cause)
}

/** Read the process warning latch before printing; only the first default-engine fallback emits a warning. */
export function warnEngineFallback(cause: string): void {
  if (warningProcess[warningKey]) return
  warningProcess[warningKey] = true
  console.warn(`Kiro v3 unavailable: ${cause}; using v2 instead.`)
}

/** Warn once after successful v3 startup; native v2 selection never consumes the process-wide latch. */
export function warnIgnoredV3Trust(): void {
  if (warningProcess[trustWarningKey]) return
  warningProcess[trustWarningKey] = true
  console.warn('trustAllTools has no effect on v3; engine: "v2" keeps Kiro-native agentless behavior.')
}

/** Clear process-local compatibility observations without changing the selected engine of any client. */
export function resetEngineCompatibility(): void {
  compatibility.clear()
  delete warningProcess[warningKey]
}
