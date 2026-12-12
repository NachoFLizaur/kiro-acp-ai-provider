import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"

/** Wait for login preparation without allowing an interrupted run to start a worker. */
export async function runPreflight<T>(prepare: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const interrupted = new Promise<never>((_resolve, reject) => { onAbort = () => reject(signal.reason) })
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    const result = await Promise.race([prepare(), interrupted])
    signal.throwIfAborted()
    return result
  } finally { signal.removeEventListener("abort", onAbort) }
}

/** Publish a scratch directory with its owner recorded before concurrent cleanup can see it. */
export function createScratch(parent: string): string {
  const staging = mkdtempSync(join(parent, ".kiro-live-"))
  try {
    chmodSync(staging, 0o700)
    writeFileSync(join(staging, "owner.pid"), String(process.pid), { mode: 0o600, flag: "wx" })
    const scratch = join(parent, basename(staging).slice(1))
    renameSync(staging, scratch)
    return scratch
  } catch (error) {
    rmSync(staging, { recursive: true, force: true })
    throw error
  }
}

/** Build SDK isolation without replacing the account's HOME or copying login files. */
export function buildEnvironment(root: string, realKiro: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const home = inherited.HOME ?? ""
  const env: NodeJS.ProcessEnv = { ...inherited, XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_STATE_HOME: join(root, "state"), TMPDIR: join(root, "tmp"),
    PATH: `${join(root, "bin")}:${inherited.PATH ?? ""}`, KIRO_LIVE_WORKER: "1", KIRO_LIVE_ROOT: root,
    KIRO_LIVE_ARGV: join(root, "argv.log"), KIRO_LIVE_REAL: realKiro, KIRO_LIVE_REPORT: join(root, "report.json"),
    KIRO_LIVE_AUTH_XDG_DATA_HOME: inherited.XDG_DATA_HOME ?? join(home, ".local", "share"),
    KIRO_LIVE_AUTH_XDG_CONFIG_HOME: inherited.XDG_CONFIG_HOME ?? join(home, ".config"),
    KIRO_LIVE_AUTH_XDG_CACHE_HOME: inherited.XDG_CACHE_HOME ?? join(home, ".cache"),
    KIRO_LIVE_AUTH_XDG_STATE_HOME: inherited.XDG_STATE_HOME ?? join(home, ".local", "state") }
  delete env.KIRO_ACP_DEBUG_FILE
  delete env.KIRO_AGENT_CONFIG_DIR
  delete env.KIRO_TEST_AGENTS_DIR
  return env
}

/** Check prefix, lstat and owner PID before removal; links and live owners are preserved.
 * Only the live parent calls this with its temporary directory; dry runs bypass it. */
export function cleanupScratch(parent: string): void {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith("kiro-live-")) continue
    const path = join(parent, name)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue
    const owner = join(path, "owner.pid")
    if (lstatSync(owner, { throwIfNoEntry: false })?.isFile()) {
      const pid = Number(readFileSync(owner, "utf8"))
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); continue } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue }
      }
    }
    rmSync(path, { recursive: true, force: true })
  }
}

/** Hash settings JSON and the agent tree without following entries that are symlinks.
 * The parent compares before whoami and after cleanup; changes fail without restoring files. */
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
  visit(join(home, ".kiro", "settings"), "settings", false)
  visit(join(home, ".kiro", "agents"), "agents", true)
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex")
}
