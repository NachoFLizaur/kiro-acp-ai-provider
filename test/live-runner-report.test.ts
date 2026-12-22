import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { SETTLE_MS, type Report } from "../scripts/live/harness"
import { failureExit, readWorkerReport, watchdogMs } from "../scripts/live/run"

const empty: Report = { engine: "v3", model: "model", maxPrompts: 2, prompts: 0, cases: [] }

test("an unreadable worker report becomes a failure instead of an exception", () => {
  const root = mkdtempSync(join(tmpdir(), "live-report-")), path = join(root, "report.json")
  try {
    expect(readWorkerReport(path, empty)).toEqual(empty)
    const complete = { ...empty, prompts: 1, cases: [{ name: "clear", result: "PASS", prompts: 1, detail: "known" }] }
    writeFileSync(path, JSON.stringify(complete)); expect(readWorkerReport(path, empty)).toEqual(complete as Report)
    for (const bytes of ["", '{"cases":[', "null", "{}", '{"cases":[null]}']) {
      writeFileSync(path, bytes)
      expect(readWorkerReport(path, empty)).toMatchObject({ engine: "v3", cases: [{ name: "worker", result: "FAIL" }] })
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("a failure sets exit code 1 without replacing an interrupt's code", () => {
  expect([undefined, 0, 1, 130, 143].map(failureExit)).toEqual([1, 1, 1, 130, 143])
})

test("the watchdog leaves every case its timeout and time to shut down", () => {
  expect(watchdogMs(1, 60000)).toBe(420000)
  expect(watchdogMs(0, 0) / 2).toBeGreaterThan(2 * SETTLE_MS)
  expect(watchdogMs(20, 1000)).toBe(22 * 81000)
})
