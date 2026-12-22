import { statSync } from "node:fs"
import { delimiter, isAbsolute } from "node:path"
import { excludedDirectories, resolveKiroExecutable } from "./kiro-command"
import type { ACPClientOptions } from "./acp-client"
import { KiroV3CompatibilityError } from "./kiro-engine"

type Compatibility = { supported: true } | { supported: false; cause: string }
const compatibility = new Map<string, Promise<Compatibility>>()
const warningKey = Symbol.for("kiro-acp-ai-provider.engine-fallback-warning")
const trustWarningKey = Symbol.for("kiro-acp-ai-provider.v3-trust-warning")
const warningProcess = process as typeof process & { [key: symbol]: unknown }

/** Check identity before startup so uncertain PATH entries cannot reuse cached support. */
export function kiroCliIdentity(options: ACPClientOptions): string | undefined {
  const env = { ...process.env, ...options.env }
  const paths = (env.PATH ?? "").split(delimiter)
  if (paths.some(path => !isAbsolute(path))) return
  try {
    const path = resolveKiroExecutable(env, excludedDirectories(options.cwd))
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

/** Check support before startup so unknown identities recheck rather than trust a stale cache. */
export async function checkEngineCompatibility(
  identity: string | undefined,
  check: () => Promise<void>
): Promise<void> {
  if (!identity) return check()
  let pending = compatibility.get(identity)
  const shared = pending !== undefined
  if (!pending) {
    pending = Promise.resolve().then(check).then<Compatibility, Compatibility>(() => ({ supported: true }), error => {
      if (error instanceof KiroV3CompatibilityError) return { supported: false, cause: error.compatibilityCause }
      if (compatibility.get(identity) === pending) compatibility.delete(identity)
      throw error
    })
    compatibility.set(identity, pending)
    if (compatibility.size > 32) compatibility.delete(compatibility.keys().next().value!)
  }
  let result: Compatibility
  try { result = await pending } catch (error) {
    // Another client's login or transport failure says nothing about this one.
    if (shared) return checkEngineCompatibility(identity, check)
    throw error
  }
  if (!result.supported) throw new KiroV3CompatibilityError(result.cause)
}

/** Latch before printing so concurrent default fallbacks warn only once. */
export function warnEngineFallback(cause: string): void {
  if (warningProcess[warningKey]) return
  warningProcess[warningKey] = true
  console.warn(`Kiro v3 unavailable: ${cause}; using v2 instead.`)
}

/** Warn after v3 startup so native v2 cannot consume the process-wide warning. */
export function warnIgnoredV3Trust(): void {
  if (warningProcess[trustWarningKey]) return
  warningProcess[trustWarningKey] = true
  console.warn('trustAllTools has no effect on v3; engine: "v2" keeps Kiro-native agentless behavior.')
}

/** Reset observations without changing any client's lifetime engine selection. */
export function resetEngineCompatibility(): void {
  compatibility.clear()
  delete warningProcess[warningKey]
}
