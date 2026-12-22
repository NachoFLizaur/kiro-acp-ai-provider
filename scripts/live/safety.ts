import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

/** An abort rejects without starting a worker, but only once the login check has settled or `settleMs` has passed: the check cannot be cancelled and has its own 20 s limit. */
export async function runPreflight<T>(prepare: () => Promise<T>, signal: AbortSignal, settleMs = 25000): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void, timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_, reject) => { abort = () => { timer = setTimeout(() => reject(signal.reason), settleMs) } })
  signal.addEventListener("abort", abort, { once: true })
  try { return await Promise.race([prepare(), expired]) }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); signal.throwIfAborted() }
}

/** Publish only after owner creation. Cleanup ignores unpublished staging names, so another runner cannot collect pending login work. */
export function createScratch(parent: string): string {
  const staging = mkdtempSync(join(parent, ".kiro-live-"))
  try {
    chmodSync(staging, 0o700)
    writeFileSync(join(staging, "owner.pid"), String(process.pid), { mode: 0o600, flag: "wx" })
    const path = join(parent, basename(staging).slice(1)); renameSync(staging, path); return path
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error }
}

/** Retain scratch state unless owner evidence proves a dead PID; dry runs skip cleanup. */
export function cleanupScratch(parent: string): void {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith("kiro-live-")) continue
    const path = join(parent, name), owner = join(path, "owner.pid")
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory() || !lstatSync(owner, { throwIfNoEntry: false })?.isFile()) continue
    const pid = Number(readFileSync(owner, "utf8"))
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    try { process.kill(pid, 0); continue } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue }
    rmSync(path, { recursive: true, force: true })
  }
}

/** Keep real HOME and CLI login XDG paths; isolate SDK mappings/temp state. No credential files are copied. */
export function buildEnvironment(root: string, realKiro: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = inherited.HOME ?? ""
  const env = { ...inherited, XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"), TMPDIR: join(root, "tmp"), PATH: `${join(root, "bin")}:${inherited.PATH ?? ""}`,
    KIRO_LIVE_WORKER: "1", KIRO_LIVE_ROOT: root, KIRO_LIVE_REAL: realKiro, KIRO_LIVE_ARGV: join(root, "argv.jsonl"), KIRO_LIVE_REPORT: join(root, "report.json"),
    KIRO_LIVE_AUTH_XDG_DATA_HOME: inherited.XDG_DATA_HOME ?? join(home, ".local/share"), KIRO_LIVE_AUTH_XDG_CONFIG_HOME: inherited.XDG_CONFIG_HOME ?? join(home, ".config"),
    KIRO_LIVE_AUTH_XDG_CACHE_HOME: inherited.XDG_CACHE_HOME ?? join(home, ".cache"), KIRO_LIVE_AUTH_XDG_STATE_HOME: inherited.XDG_STATE_HOME ?? join(home, ".local/state") }
  for (const key of ["KIRO_AGENT_CONFIG_DIR", "KIRO_ACP_DEBUG_FILE", "KIRO_TEST_AGENTS_DIR", "KIRO_LIVE_AUTHENTICATED", "KIRO_LIVE_FAULT"]) delete (env as NodeJS.ProcessEnv)[key]
  return env
}

/** Compare settings/agents before guarded whoami and after cleanup; changes fail without restoration. Hash links as links, never their targets. */
export function snapshotConfiguration(home: string): string {
  const entries: Array<[string, string]> = []
  const visit = (path: string, key: string, recursive: boolean): void => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (!stat) { entries.push([key, "missing"]); return }
    if (stat.isSymbolicLink()) { entries.push([key, `link:${readlinkSync(path)}`]); return }
    if (stat.isFile()) { entries.push([key, createHash("sha256").update(readFileSync(path)).digest("hex")]); return }
    if (!stat.isDirectory()) { entries.push([key, "special"]); return }
    entries.push([key, "directory"])
    for (const name of readdirSync(path).sort()) if (recursive || name.endsWith(".json")) visit(join(path, name), `${key}/${name}`, recursive)
  }
  visit(join(home, ".kiro/settings"), "settings", false); visit(join(home, ".kiro/agents"), "agents", true)
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex")
}
