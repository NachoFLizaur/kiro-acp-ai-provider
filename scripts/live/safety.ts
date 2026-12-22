import { createHash } from "node:crypto"
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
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

/** `active` names what may still use the scratch directory: "preflight", "launching" or the worker's process-group id. While it exists, nothing deletes the directory. */
export function markActive(root: string, state: string): void { writeFileSync(join(root, "active"), `${state}\n`, { mode: 0o600 }) }
export function clearActive(root: string): void { rmSync(join(root, "active"), { force: true }) }

/** Mark the directory for as long as the login check really runs, even after `runPreflight` has given up waiting. */
export function checkLogin<T>(root: string, prepare: () => Promise<T>, signal: AbortSignal, settleMs?: number): Promise<T> {
  return runPreflight(async () => { markActive(root, "preflight"); try { return await prepare() } finally { clearActive(root) } }, signal, settleMs)
}

/** Kill a process group and wait for ESRCH, the only proof that no member is left. */
export async function stopGroup(group: number, waitMs = 5000): Promise<boolean> {
  for (const end = Date.now() + waitMs; ; await Bun.sleep(25)) {
    try { process.kill(-group, "SIGKILL") } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true }
    if (Date.now() >= end) return false
  }
}

function checkParent(parent: string): void {
  const { mode } = statSync(parent)
  if (mode & 0o022 && !(mode & 0o1000)) throw new Error(`Other users can replace files in ${parent}, which is writable without the sticky bit; set TMPDIR to a private directory`)
}

/** Publish only after owner creation. Cleanup ignores unpublished staging names, so another runner cannot collect pending login work. */
export function createScratch(parent: string): string {
  checkParent(parent)
  const staging = mkdtempSync(join(parent, ".kiro-live-"))
  try {
    chmodSync(staging, 0o700)
    writeFileSync(join(staging, "owner.pid"), String(process.pid), { mode: 0o600, flag: "wx" })
    const path = join(parent, basename(staging).slice(1)); renameSync(staging, path); return path
  } catch (error) { rmSync(staging, { recursive: true, force: true }); throw error }
}

/** Delete the runner's own scratch directory unless something may still use it. */
export function releaseScratch(root: string): boolean {
  if (lstatSync(join(root, "active"), { throwIfNoEntry: false })) return false
  rmSync(root, { recursive: true, force: true }); return true
}

function readMarker(path: string): string | undefined {
  let file: number
  try { file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error }
  try {
    const stat = fstatSync(file), bytes = Buffer.alloc(16)
    if (!stat.isFile() || stat.uid !== process.getuid!()) throw new Error("Not an own marker file")
    return bytes.toString("latin1", 0, readSync(file, bytes, 0, bytes.length, 0))
  } finally { closeSync(file) }
}
function gone(target: number): boolean {
  try { process.kill(target, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH" }
}

/** Delete only own directories whose runner and marked worker group are both confirmed dead; anything unclear stays. Dry runs skip cleanup. */
export function cleanupScratch(parent: string): void {
  checkParent(parent)
  for (const name of readdirSync(parent)) {
    if (!name.startsWith("kiro-live-")) continue
    const path = join(parent, name)
    try {
      const stat = lstatSync(path)
      if (!stat.isDirectory() || stat.uid !== process.getuid!()) continue
      const owner = readMarker(join(path, "owner.pid"))
      if (!owner || !/^[1-9]\d{0,9}$/.test(owner) || !gone(Number(owner))) continue
      // Only a dead runner's marker is final. The newline shows that the group id was written completely.
      const active = readMarker(join(path, "active"))
      if (active !== undefined && (!/^[1-9]\d{1,9}\n$/.test(active) || !gone(-Number(active)))) continue
      rmSync(path, { recursive: true, force: true })
    } catch { /* unreadable or vanished: keep it and continue */ }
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
