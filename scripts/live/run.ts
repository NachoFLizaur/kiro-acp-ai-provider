import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { spawn } from "node:child_process"
import { cases } from "./cases"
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

// Copy credentials, never symlink the real home into the writable sandbox.
export function copyLogin(home: string, target: string, data: string): void {
  const stores = [[join(home, ".kiro"), join(target, ".kiro")],
    [join(home, "Library", "Application Support", "kiro-cli"), join(target, "Library", "Application Support", "kiro-cli")],
    [join(process.env.XDG_DATA_HOME || join(home, ".local", "share"), "kiro-cli"), join(data, "kiro-cli")]]
  for (const [from, to] of stores) for (const suffix of ["", "-wal"]) {
    const source = join(from, `data.sqlite3${suffix}`)
    if (lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
      mkdirSync(to, { recursive: true, mode: 0o700 })
      copyFileSync(source, join(to, `data.sqlite3${suffix}`))
      chmodSync(join(to, `data.sqlite3${suffix}`), 0o600)
    }
  }
  const cache = join(home, ".aws", "sso", "cache")
  if (!lstatSync(cache, { throwIfNoEntry: false })?.isDirectory()) return
  for (const name of readdirSync(cache)) {
    if (!name.endsWith(".json") || !lstatSync(join(cache, name)).isFile()) continue
    const destination = join(target, ".aws", "sso", "cache", name)
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    copyFileSync(join(cache, name), destination); chmodSync(destination, 0o600)
  }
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
  const repository = resolve(import.meta.dir, "../..")
  for (const name of ["index.js", "mcp-bridge.mjs"]) if (!existsSync(join(repository, "dist", name))) throw new Error("Run bun run build first; live checks use dist, not src")
  const realKiro = Bun.which("kiro-cli")
  if (!realKiro) throw new Error("kiro-cli is not on PATH; install it and log in before running live checks")
  const reportPath = resolve(options.report)
  if (existsSync(reportPath)) throw new Error("Report file already exists; choose a new --report file")
  const scratch = mkdtempSync(join(tmpdir(), "kiro-live-"))
  chmodSync(scratch, 0o700)
  let child: ReturnType<typeof spawn> | undefined
  const killGroup = () => { if (child?.pid) { try { process.kill(-child.pid, "SIGKILL") } catch {} } }
  const signal = () => { killGroup() }
  process.once("SIGINT", signal); process.once("SIGTERM", signal)
  try {
    const home = join(scratch, "home")
    for (const name of ["home", "project", "bin", "data", "config", "cache", "tmp"]) mkdirSync(join(scratch, name), { mode: 0o700 })
    copyLogin(homedir(), home, join(scratch, "data"))
    const wrapper = join(scratch, "bin", "kiro-cli")
    writeFileSync(wrapper, `#!/bin/sh
for arg in "$@"; do
  case "$arg" in settings|login|logout|update|--login*) echo "Live guard: command refused" >&2; exit 97;; esac
done
case "$1" in acp|whoami|--version) ;; *) echo "Live guard: command refused" >&2; exit 97;; esac
printf '%s\\t%s\\n' "$$" "$*" >> "$KIRO_LIVE_ARGV"
exec "$KIRO_LIVE_REAL" "$@"
`, { mode: 0o700 })
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_DATA_HOME: join(scratch, "data"), XDG_CONFIG_HOME: join(scratch, "config"),
      XDG_CACHE_HOME: join(scratch, "cache"), TMPDIR: join(scratch, "tmp"), TMP: join(scratch, "tmp"), TEMP: join(scratch, "tmp"),
      PATH: `${join(scratch, "bin")}:${process.env.PATH ?? ""}`, KIRO_LIVE_WORKER: "1", KIRO_LIVE_ROOT: scratch,
      KIRO_LIVE_ARGV: join(scratch, "argv.log"), KIRO_LIVE_REAL: realKiro, KIRO_LIVE_REPORT: join(scratch, "report.json") }
    delete env.KIRO_ACP_DEBUG_FILE
    delete env.KIRO_AGENT_CONFIG_DIR
    delete env.KIRO_TEST_AGENTS_DIR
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
    // Do not persist wire frames, account output, stderr, or credential copies.
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" })
    table(report)
    console.log(`JSON report: ${options.report}`)
    if (exit !== 0 || report.cases.some(row => row.result === "FAIL")) process.exitCode = 1
  } finally {
    killGroup()
    process.removeListener("SIGINT", signal); process.removeListener("SIGTERM", signal)
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) await main().catch(error => { console.error(error instanceof Error ? error.message : "Live runner failed"); process.exitCode = 1 })
