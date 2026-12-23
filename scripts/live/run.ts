import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import { cases } from "./cases"
import { buildEnvironment, checkLogin, cleanupScratch, clearActive, createScratch, markActive, releaseScratch, snapshotConfiguration, stopGroup } from "./safety"
import { runChecks, SETTLE_MS, type Options, type Report } from "./harness"
import { guardScript } from "./guard"

export function parse(args: string[]): Options {
  const options: Options = { model: "claude-haiku-5.5", effort: "low", maxPrompts: 24, timeout: 60000, only: [], dryRun: false, report: `live-report-${Date.now()}.json` }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!
    if (["--dry-run", "--list", "--help"].includes(flag)) { options.dryRun = true; continue }
    if (!["--engine", "--model", "--effort", "--max-prompts", "--timeout-seconds", "--only", "--report"].includes(flag)) throw new Error(`Unknown argument: ${flag}`)
    const value = args[++i]; if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`)
    if (flag === "--engine") { if (value !== "v2" && value !== "v3") throw new Error("Engine must be v2 or v3"); options.engine = value }
    else if (flag === "--model") options.model = value
    else if (flag === "--effort") options.effort = value
    else if (flag === "--report") options.report = value
    else if (flag === "--only") options.only = [...new Set(value.split(","))]
    else {
      const number = Number(value), budget = flag === "--max-prompts"
      if (!Number.isInteger(number) || number < (budget ? 0 : 1) || number > (budget ? 100 : 300)) throw new Error(`Invalid value for ${flag}`)
      if (budget) options.maxPrompts = number; else options.timeout = number * 1000
    }
  }
  for (const name of options.only) if (!cases.some(item => item.name === name)) throw new Error(`Unknown case: ${name}`)
  return options
}
export function finalizeWorkerReport(report: Report, exit: number | null, ...causes: string[]): void {
  for (const detail of causes) report.cases.push({ name: "worker", result: "FAIL", prompts: 0, detail })
  if ((exit !== 0 || !report.cases.length) && !report.cases.some(row => row.result === "FAIL"))
    report.cases.push({ name: "worker", result: "FAIL", prompts: 0, detail: "Worker did not complete cleanly" })
}
/** A missing report stays empty, so finalizeWorkerReport adds the failure. */
export function readWorkerReport(path: string, empty: Report): Report {
  if (!existsSync(path)) return empty
  try {
    const report = JSON.parse(readFileSync(path, "utf8")) as Report
    if (Array.isArray(report.cases) && report.cases.every(row => typeof row?.detail === "string")) return report
  } catch { /* reported below */ }
  return { ...empty, cases: [{ name: "worker", result: "FAIL", prompts: 0, detail: "Worker report unreadable; results and prompt count lost" }] }
}
/** Keep the exit code an interrupt has already set. */
export function failureExit(current: typeof process.exitCode): number | string { return current || 1 }
/** Each case may use its timeout, one shutdown, one wait for its work, and 10 s for process checks. */
export function watchdogMs(count: number, timeout: number): number { return (count + 2) * (timeout + 2 * SETTLE_MS + 10000) }
export async function findKiro(env: NodeJS.ProcessEnv, cwd: string): Promise<string> {
  const { resolveKiroExecutable } = await import("../../src/kiro-command")
  try { return resolveKiroExecutable(env, cwd) } catch { throw new Error("Install kiro-cli and log in outside this runner") }
}
/** Version output is free text from the CLI, so anything but a plain version stays out of the report. */
export function reportedVersion(output?: string): string {
  return output && /^kiro-cli \d{1,5}\.\d{1,5}\.\d{1,5}$/.test(output) ? output : "unrecognized"
}
async function main(): Promise<void> {
  const options = parse(process.argv.slice(2)), selected = cases.filter(item => !options.only.length || options.only.includes(item.name))
  if (options.dryRun) {
    console.log(`Dry run: ${options.engine ?? "default (no engine option; v3 with classified fallback)"}; model=${options.model}; effort=${options.effort}; max-prompts=${options.maxPrompts}`)
    console.log("case | maximum prompts | check")
    for (const item of selected) console.log(`${item.name} | ${item.prompts} | ${item.description}`)
    console.log("No SDK import, build, credentials, scratch cleanup or Kiro invocation in dry run."); return
  }
  if (process.env.KIRO_LIVE_WORKER === "1") { await runChecks(options, selected); return }
  if (process.platform === "win32") throw new Error("Live checks need macOS or Linux process groups")
  const repository = fileURLToPath(new URL("../..", import.meta.url))
  for (const name of ["index.js", "mcp-bridge.mjs"]) if (!existsSync(join(repository, "dist", name))) throw new Error("Run bun run build first")
  const real = await findKiro(process.env, process.cwd())
  const reportPath = resolve(options.report); if (existsSync(reportPath)) throw new Error("Report exists; choose a new path")
  const home = homedir(), before = snapshotConfiguration(home)
  const temporary = resolve(tmpdir()); cleanupScratch(temporary); const scratch = createScratch(temporary)
  let child: ReturnType<typeof spawn> | undefined
  const stopWorker = async (): Promise<boolean> => {
    if (!child) return true
    if (child.pid && !await stopGroup(child.pid)) return false
    child = undefined; clearActive(scratch); return true
  }
  const abort = new AbortController()
  const interrupt = () => { abort.abort(new Error("Interrupted")); process.exitCode = 130 }
  const terminate = () => { abort.abort(new Error("Terminated")); process.exitCode = 143 }
  process.on("SIGINT", interrupt); process.on("SIGTERM", terminate)
  try {
    for (const name of ["project", "bin", "data", "config", "cache", "state", "tmp"]) mkdirSync(join(scratch, name), { mode: 0o700 })
    writeFileSync(join(scratch, "bin/kiro-cli"), guardScript(), { mode: 0o700 })
    const env = buildEnvironment(scratch, real)
    const sdk: typeof import("../../src/index") = await import(new URL("../../dist/index.js", import.meta.url).href)
    const authEnv = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined))
    const auth = await checkLogin(scratch, () => sdk.verifyAuthAsync({ fresh: true, env: authEnv }), AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]))
    if (!auth.installed || !auth.authenticated || auth.inconclusive) throw new Error("Existing login required; run kiro-cli login normally outside the runner")
    env.KIRO_LIVE_AUTHENTICATED = "1"; env.KIRO_LIVE_VERSION = reportedVersion(auth.version)
    abort.signal.throwIfAborted()
    markActive(scratch, "launching")
    try { child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: repository, env, detached: true, stdio: ["ignore", "ignore", "pipe"] }) }
    catch { clearActive(scratch) }
    const group = child?.pid; if (group) markActive(scratch, String(group))
    child?.stderr?.resume()
    let timer: ReturnType<typeof setTimeout> | undefined, expired = false
    const exit = !child ? null : await new Promise<number | null>(done => {
      child!.once("error", () => done(null)); child!.once("exit", done)
      abort.signal.addEventListener("abort", () => done(null), { once: true })
      timer = setTimeout(() => { expired = true; done(null) }, watchdogMs(selected.length, options.timeout))
    }).finally(() => clearTimeout(timer))
    const stopped = await stopWorker()
    const report = readWorkerReport(env.KIRO_LIVE_REPORT!,
      { engine: options.engine ?? "default", model: options.model, prompts: 0, maxPrompts: options.maxPrompts, cases: [], version: env.KIRO_LIVE_VERSION })
    finalizeWorkerReport(report, exit, ...(group ? [] : ["Worker could not be started"]), ...(expired ? ["Stopped by the watchdog"] : []),
      ...(abort.signal.aborted ? [`Stopped by an interrupt (${process.exitCode === 143 ? "SIGTERM" : "SIGINT"})`] : []))
    if (!stopped) report.cases.push({ name: "configuration-integrity", result: "FAIL", prompts: 0, detail: "Not verified: worker processes may still run" })
    else if (snapshotConfiguration(home) !== before) report.cases.push({ name: "configuration-integrity", result: "FAIL", prompts: 0, detail: "Real settings/agents changed; inspect before another run" })
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    console.log("case | result | detail | prompts")
    for (const row of report.cases) console.log(`${row.name} | ${row.result} | ${row.detail.replace(/[\r\n|]/g, " ")} | ${row.prompts}`)
    console.log(`Prompts: ${report.prompts}/${report.maxPrompts}; report: ${options.report}`)
    if (report.cases.some(row => row.result === "FAIL")) process.exitCode = failureExit(process.exitCode)
  } finally {
    await stopWorker()
    if (!releaseScratch(scratch)) {
      console.error(`Scratch kept at ${scratch}: a login check or worker may still use it. Real Kiro settings and agents were not verified`)
      process.exitCode = failureExit(process.exitCode)
    } else if (snapshotConfiguration(home) !== before) { console.error("Real Kiro settings or agents changed; no automatic restore attempted"); process.exitCode = failureExit(process.exitCode) }
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", terminate)
  }
}
if (import.meta.main) {
  await main().catch(error => { console.error(error instanceof Error ? error.message : "Live runner failed"); process.exitCode = failureExit(process.exitCode) })
  // A login check that outlives its wait would keep the runner open.
  if (process.exitCode && process.env.KIRO_LIVE_WORKER !== "1") process.exit(process.exitCode)
}
