import { expect, test } from "bun:test"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { cleanupScratch, stopGroup } from "../scripts/live/safety"

// The copied runner loads this module as its built package after installing its own signal handlers; the worker leaves half a report and never finishes.
const sdk = `
import { execFile } from "node:child_process"
import { writeFileSync } from "node:fs"
if (process.env.KIRO_LIVE_WORKER !== "1") {
  const mode = process.env.LIVE_TEST_MODE, timer = setTimeout
  if (mode === "no-worker") process.execPath = "/missing/bun"
  if (mode === "watchdog") globalThis.setTimeout = (run, ms, ...rest) => timer(run, ms > 100000 ? 1500 : ms, ...rest)
  if (mode === "stuck-login") globalThis.setTimeout = (run, ms, ...rest) => timer(run, ms === 25000 ? 100 : ms, ...rest)
}
process.once("SIGINT", () => {
  if (process.env.LIVE_TEST_MODE === "twice") process.kill(process.pid, "SIGINT")
  writeFileSync(process.env.LIVE_TEST_ROOT + "/interrupted", "")
})
if (process.env.KIRO_LIVE_WORKER === "1") {
  writeFileSync(process.env.KIRO_LIVE_REPORT, '{"cases":[')
  await new Promise(done => setTimeout(done, 15000)); process.exit(1)
}
export const verifyAuthAsync = ({ env }) => new Promise(done => execFile("kiro-cli", ["whoami"], { env }, () =>
  done({ installed: true, authenticated: true, version: "kiro-cli 3.13.0" })))
`

async function interrupted(cli: string, ready: (scratch: string) => boolean, signal?: NodeJS.Signals, after?: (temp: string) => Promise<void>, mode = "", tmp?: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-process-"))), temp = join(root, "tmp"), report = join(root, "report.json")
  try {
    for (const name of ["tmp", "bin", "dist"]) mkdirSync(join(root, name))
    for (const name of ["src", "scripts/live"]) cpSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(root, name), { recursive: true })
    writeFileSync(join(root, "dist/index.js"), sdk); writeFileSync(join(root, "dist/mcp-bridge.mjs"), "")
    writeFileSync(join(root, "bin/kiro-cli"), `#!/bin/sh\n${cli}\n`, { mode: 0o700 })
    const child = spawn(process.execPath, [join(root, "scripts/live/run.ts"), "--only", "startup", "--max-prompts", "0", "--report", report], {
      cwd: temp, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: root, TMPDIR: tmp ?? temp, PATH: `${join(root, "bin")}:${process.env.PATH}`, LIVE_TEST_ROOT: root, LIVE_TEST_MODE: mode },
    })
    let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk })
    const exited = new Promise<number | null>(done => child.once("exit", done)), limit = setTimeout(() => child.kill("SIGKILL"), 15000)
    const scratch = () => readdirSync(temp).filter(name => name.startsWith("kiro-live-")).map(name => join(temp, name))
    try {
      while (child.exitCode === null && child.signalCode === null && !scratch().some(ready)) await Bun.sleep(10)
      if (signal) child.kill(signal)
      const exit = await exited
      await after?.(temp)
      return { exit, stderr, scratch: scratch(), report: existsSync(report) ? JSON.parse(readFileSync(report, "utf8")) : undefined,
        note: existsSync(join(root, "note")) ? readFileSync(join(root, "note"), "utf8").trim() : undefined }
    } finally { clearTimeout(limit); child.kill("SIGKILL") }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

test("an interrupted run keeps its exit code and still writes a report when the worker's is unreadable", async () => {
  const result = await interrupted("exit 0", scratch => existsSync(join(scratch, "report.json")), "SIGTERM")
  expect(result.exit).toBe(143)
  expect(result.report?.cases).toEqual([
    { name: "worker", result: "FAIL", prompts: 0, detail: "Worker report unreadable; results and prompt count lost" },
    { name: "worker", result: "FAIL", prompts: 0, detail: "Stopped by an interrupt (SIGTERM)" }
  ])
  expect(result.report?.version).toBe("kiro-cli 3.13.0")
  expect(result.scratch).toEqual([])
}, 20000)

for (const mode of ["once", "twice"]) test(`a login check interrupted ${mode} ends before its scratch directory is removed`, async () => {
  const check = 'until [ -e "$LIVE_TEST_ROOT/interrupted" ]; do sleep 0.05; done; sleep 0.3; if [ -d "$TMPDIR" ]; then echo kept; else echo removed; fi > "$LIVE_TEST_ROOT/note"'
  const result = await interrupted(check, scratch => existsSync(join(scratch, "argv.jsonl")), "SIGINT", undefined, mode)
  expect(result).toMatchObject({ exit: 130, note: "kept", scratch: [], report: undefined })
}, 20000)

test("a relative temporary directory still puts the guard on an absolute PATH entry", async () => {
  const result = await interrupted('echo "${PATH%%:*}" > "$LIVE_TEST_ROOT/note"', () => false, undefined, undefined, "no-worker", ".")
  expect(result.note).toMatch(/^\/.*\/kiro-live-[^/]+\/bin$/)
  expect(result.scratch).toEqual([])
}, 20000)

test("a killed runner's scratch directory stays until its worker group is gone", async () => {
  const result = await interrupted("exit 0", scratch => existsSync(join(scratch, "report.json")), "SIGKILL", async temp => {
    cleanupScratch(temp)
    const [scratch] = readdirSync(temp); expect(scratch).toStartWith("kiro-live-")
    expect(await stopGroup(Number(readFileSync(join(temp, scratch!, "active"), "utf8")))).toBe(true)
    cleanupScratch(temp)
  })
  expect(result.scratch).toEqual([])
}, 20000)

test("a worker that cannot be started still gives a report and leaves no scratch directory", async () => {
  const result = await interrupted("exit 0", () => false, undefined, undefined, "no-worker")
  expect(result).toMatchObject({ exit: 1, stderr: "", scratch: [], report: { cases: [{ name: "worker", result: "FAIL", detail: "Worker could not be started" }] } })
}, 20000)

test("a watchdog stop is named next to the worker's own failure", async () => {
  const result = await interrupted("exit 0", () => false, undefined, undefined, "watchdog")
  expect(result.exit).toBe(1); expect(result.scratch).toEqual([])
  expect(result.report?.cases.map((row: any) => row.detail)).toContain("Stopped by the watchdog")
}, 20000)

test("a runner that keeps its scratch directory for a stuck login check exits without waiting for it", async () => {
  let running = false
  const check = 'trap "" TERM INT; echo $$ > "$LIVE_TEST_ROOT/cli"; while :; do sleep 1; done'
  const result = await interrupted(check, scratch => existsSync(join(scratch, "../../cli")), "SIGINT", async temp => {
    const pid = Number(readFileSync(join(temp, "../cli"), "utf8"))
    try { process.kill(pid, 0); running = true; process.kill(pid, "SIGKILL") } catch { /* already gone */ }
  }, "stuck-login")
  expect(running).toBe(true)
  expect(result.exit).toBe(130); expect(result.scratch).toHaveLength(1)
  expect(result.stderr).toContain(`Scratch kept at ${result.scratch[0]}`)
}, 20000)
