import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawn } from "node:child_process"
import { cases } from "./cases"
import { buildEnvironment, cleanupScratch, runPreflight, snapshotConfiguration } from "./safety"
import { runChecks, type Options, type Report } from "./harness"

export function parse(args: string[]): Options {
  const options: Options = { engine: "v3", model: "claude-haiku-5.5", effort: "low", maxPrompts: 18, timeout: 60000, only: [], dryRun: false,
    report: `live-report-${Date.now()}.json` }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === "--dry-run" || flag === "--list") { options.dryRun = true; continue }
    if (flag === "--help") {
      console.log("Usage: bun scripts/live/run.ts --engine v3|v2 [--model ID] [--effort VALUE] [--max-prompts N] [--timeout-seconds N] [--only case,...] [--report FILE] [--dry-run]")
      options.dryRun = true; continue
    }
    if (!["--engine", "--model", "--effort", "--max-prompts", "--timeout-seconds", "--only", "--report"].includes(flag)) throw new Error(`Unknown argument: ${flag}`)
    const value = args[++i]
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`)
    if (flag === "--engine") {
      if (value !== "v2" && value !== "v3") throw new Error("Engine must be v2 or v3")
      options.engine = value
    } else if (flag === "--model") options.model = value
    else if (flag === "--effort") options.effort = value
    else if (flag === "--report") options.report = value
    else if (flag === "--only") options.only = [...new Set(value.split(","))]
    else {
      const number = Number(value)
      if (!Number.isInteger(number) || number < (flag === "--max-prompts" ? 0 : 1) || number > (flag === "--max-prompts" ? 100 : 300)) throw new Error(`Invalid value for ${flag}`)
      if (flag === "--max-prompts") options.maxPrompts = number
      else options.timeout = number * 1000
    }
  }
  for (const name of options.only) if (!cases.some(item => item.name === name)) throw new Error(`Unknown case: ${name}`)
  return options
}

function table(report: Report): void {
  console.log("case | result | detail | prompts")
  for (const row of report.cases) console.log(`${row.name} | ${row.result} | ${row.detail.replace(/[\r\n|]/g, " ")} | ${row.prompts}`)
  console.log(`Prompts: ${report.prompts}/${report.maxPrompts}`)
}

async function main(): Promise<void> {
  const options = parse(process.argv.slice(2))
  const selected = cases.filter(item => options.only.length === 0 || options.only.includes(item.name))
  if (options.dryRun) {
    console.log(`Dry run: ${options.engine}; model=${options.model}; effort=${options.effort}; max-prompts=${options.maxPrompts}; timeout=${options.timeout / 1000}s`)
    console.log("case | maximum prompts | check")
    for (const item of selected) console.log(`${item.name} | ${item.prompts} | ${item.description}`)
    console.log("Full run: up to 15 prompts with shared baselines. No SDK import, build, credentials, or Kiro invocation in dry run.")
    return
  }
  if (process.env.KIRO_LIVE_WORKER === "1") {
    await runChecks(options, selected)
    return
  }
  if (process.platform === "win32") throw new Error("Live checks require macOS or Linux (process-group cleanup and a POSIX PATH guard)")
  cleanupScratch(tmpdir())
  const repository = resolve(import.meta.dir, "../..")
  for (const name of ["index.js", "mcp-bridge.mjs"]) if (!existsSync(join(repository, "dist", name))) throw new Error("Run bun run build first; live checks use dist, not src")
  const realKiro = Bun.which("kiro-cli")
  if (!realKiro) throw new Error("kiro-cli is not on PATH; install it and log in before running live checks")
  const reportPath = resolve(options.report)
  if (existsSync(reportPath)) throw new Error("Report file already exists; choose a new --report file")
  const home = homedir()
  const before = snapshotConfiguration(home)
  const scratch = mkdtempSync(join(tmpdir(), "kiro-live-"))
  chmodSync(scratch, 0o700)
  let child: ReturnType<typeof spawn> | undefined
  const killGroup = () => { if (child?.pid) { try { process.kill(-child.pid, "SIGKILL") } catch {} } }
  const interrupted = new AbortController()
  const signal = (name: "SIGINT" | "SIGTERM") => {
    interrupted.abort(new Error(`Live checks interrupted by ${name}`))
    process.exitCode = name === "SIGINT" ? 130 : 143
    killGroup()
  }
  const onInterrupt = () => signal("SIGINT"), onTerminate = () => signal("SIGTERM")
  process.once("SIGINT", onInterrupt); process.once("SIGTERM", onTerminate)
  try {
    const auth = await runPreflight(async () => {
      const sdk: typeof import("../../src/index") = await import(new URL("../../dist/index.js", import.meta.url).href)
      interrupted.signal.throwIfAborted()
      return sdk.verifyAuthAsync({ fresh: true })
    }, interrupted.signal)
    if (!auth.installed || !auth.authenticated || auth.inconclusive) throw new Error("Existing login required: kiro-cli whoami did not confirm an account; log in normally outside this runner")
    writeFileSync(join(scratch, "owner.pid"), String(process.pid), { mode: 0o600 })
    for (const name of ["project", "bin", "data", "config", "cache", "state", "tmp"]) mkdirSync(join(scratch, name), { mode: 0o700 })
    const wrapper = join(scratch, "bin", "kiro-cli")
    writeFileSync(wrapper, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in settings|login|logout|update|--login*) echo "Live guard: command refused" >&2; exit 97;; esac
done
case "$1" in acp|whoami|--version) ;; *) echo "Live guard: command refused" >&2; exit 97;; esac
printf '%s\\t%s\\n' "$$" "$*" >> "$KIRO_LIVE_ARGV"
export XDG_DATA_HOME="$KIRO_LIVE_AUTH_XDG_DATA_HOME"
export XDG_CONFIG_HOME="$KIRO_LIVE_AUTH_XDG_CONFIG_HOME"
export XDG_CACHE_HOME="$KIRO_LIVE_AUTH_XDG_CACHE_HOME"
export XDG_STATE_HOME="$KIRO_LIVE_AUTH_XDG_STATE_HOME"
exec "$KIRO_LIVE_REAL" "$@"
`, { mode: 0o700 })
    const env = buildEnvironment(scratch, realKiro)
    env.KIRO_LIVE_AUTHENTICATED = "1"
    env.KIRO_LIVE_VERSION = auth.version
    interrupted.signal.throwIfAborted()
    child = spawn(process.execPath, [resolve(import.meta.path), ...process.argv.slice(2)], { cwd: repository, env, detached: true, stdio: ["ignore", "ignore", "pipe"] })
    // A separate process group bounds even a blocked worker; SDK shutdown is
    // checked first by the worker, before this last-resort cleanup can hide leaks.
    const watchdog = setTimeout(killGroup, (selected.length + 2) * (options.timeout + 10000))
    child.stderr?.resume()
    const exit = await new Promise<number | null>((done, reject) => { child!.once("error", reject); child!.once("exit", done) }).finally(() => clearTimeout(watchdog))
    let report: Report
    if (existsSync(env.KIRO_LIVE_REPORT!)) report = JSON.parse(readFileSync(env.KIRO_LIVE_REPORT!, "utf8"))
    else report = { engine: options.engine, model: options.model, effort: options.effort, maxPrompts: options.maxPrompts, prompts: 0, cases: [] }
    if (exit !== 0 && !report.cases.some(row => row.result === "FAIL")) report.cases.push({ name: "runner", result: "FAIL", detail: "Worker exited before completing checks; inspect login/build and retry a subset", prompts: 0 })
    if (report.cases.length === 0) report.cases.push({ name: "runner", result: "FAIL", detail: "No case results produced", prompts: 0 })
    if (snapshotConfiguration(home) !== before) report.cases.push({ name: "configuration-integrity", result: "FAIL", detail: "Real Kiro settings or agents changed; inspect them before another run", prompts: 0 })
    // Do not persist wire frames, account output or stderr.
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    table(report)
    console.log(`JSON report: ${options.report}`)
    if (exit !== 0 || report.cases.some(row => row.result === "FAIL")) process.exitCode = 1
  } finally {
    killGroup()
    process.removeListener("SIGINT", onInterrupt); process.removeListener("SIGTERM", onTerminate)
    rmSync(scratch, { recursive: true, force: true })
    if (snapshotConfiguration(home) !== before) {
      console.error("Real Kiro settings or agents changed; no automatic restore was attempted")
      process.exitCode = 1
    }
  }
}

if (import.meta.main) await main().catch(error => { console.error(error instanceof Error ? error.message : "Live runner failed"); if (!process.exitCode) process.exitCode = 1 })
