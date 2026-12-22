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
process.once("SIGINT", () => writeFileSync(process.env.LIVE_TEST_ROOT + "/interrupted", ""))
if (process.env.KIRO_LIVE_WORKER === "1") {
  writeFileSync(process.env.KIRO_LIVE_REPORT, '{"cases":[')
  await new Promise(done => setTimeout(done, 15000)); process.exit(1)
}
export const verifyAuthAsync = ({ env }) => new Promise(done => execFile("kiro-cli", ["whoami"], { env }, () =>
  done({ installed: true, authenticated: true, version: "kiro-cli 3.13.0" })))
`

async function interrupted(cli: string, ready: (scratch: string) => boolean, signal: NodeJS.Signals, after?: (temp: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-process-"))), temp = join(root, "tmp"), report = join(root, "report.json")
  try {
    for (const name of ["tmp", "bin", "dist"]) mkdirSync(join(root, name))
    for (const name of ["src", "scripts/live"]) cpSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(root, name), { recursive: true })
    writeFileSync(join(root, "dist/index.js"), sdk); writeFileSync(join(root, "dist/mcp-bridge.mjs"), "")
    writeFileSync(join(root, "bin/kiro-cli"), `#!/bin/sh\n${cli}\n`, { mode: 0o700 })
    const child = spawn(process.execPath, [join(root, "scripts/live/run.ts"), "--only", "startup", "--max-prompts", "0", "--report", report], {
      cwd: temp, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: root, TMPDIR: temp, PATH: `${join(root, "bin")}:${process.env.PATH}`, LIVE_TEST_ROOT: root },
    })
    let stderr = ""; child.stderr.on("data", chunk => { stderr += chunk })
    const exited = new Promise<number | null>(done => child.once("exit", done)), limit = setTimeout(() => child.kill("SIGKILL"), 15000)
    const scratch = () => readdirSync(temp).filter(name => name.startsWith("kiro-live-")).map(name => join(temp, name))
    try {
      while (child.exitCode === null && child.signalCode === null && !scratch().some(ready)) await Bun.sleep(10)
      child.kill(signal)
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
  expect(result.report?.cases).toEqual([{ name: "worker", result: "FAIL", prompts: 0, detail: "Worker report unreadable; results and prompt count lost" }])
  expect(result.report?.version).toBe("kiro-cli 3.13.0")
  expect(result.scratch).toEqual([])
}, 20000)

test("an interrupted login check ends before its scratch directory is removed", async () => {
  const check = 'until [ -e "$LIVE_TEST_ROOT/interrupted" ]; do sleep 0.05; done; sleep 0.3; if [ -d "$TMPDIR" ]; then echo kept; else echo removed; fi > "$LIVE_TEST_ROOT/note"'
  const result = await interrupted(check, scratch => existsSync(join(scratch, "argv.jsonl")), "SIGINT")
  expect(result).toMatchObject({ exit: 130, note: "kept", scratch: [], report: undefined })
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
