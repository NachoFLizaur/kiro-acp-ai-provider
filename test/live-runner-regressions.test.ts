import { expect, spyOn, test } from "bun:test"
import { appendFileSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { cases } from "../scripts/live/cases"
import { Harness } from "../scripts/live/harness"
import * as runner from "../scripts/live/run"
import * as sdk from "../src/index"
import { KiroV2CompatibilityError } from "../src/engine-startup"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("configuration uses public confirmation after a session load, not a removed client map", async () => {
  const f = v3Harness(), before = { KIRO_LIVE_ROOT: process.env.KIRO_LIVE_ROOT, KIRO_LIVE_REPORT: process.env.KIRO_LIVE_REPORT, TMPDIR: process.env.TMPDIR }
  process.env.KIRO_LIVE_ROOT = f.cwd; process.env.KIRO_LIVE_REPORT = join(f.cwd, "report.json"); process.env.TMPDIR = join(f.cwd, "tmp")
  mkdirSync(join(f.cwd, "project")); mkdirSync(process.env.TMPDIR)
  const h = new Harness({ ...runner.parse(["--engine", "v3"]), model: "model", effort: "low" }, sdk), rows = spyOn(h as any, "rows").mockReturnValue([])
  f.handle((m, p) => {
    if (m.method === "session/set_config_option") {
      p.reply(m.id, { configOptions: v3ConfigOptions("model", m.params.configId === "effortLevel" ? m.params.value : "medium") }); return true
    }
  })
  try {
    await cases.find(c => c.name === "mode")!.run(h)
    expect(await cases.find(c => c.name === "configuration")!.run(h)).toBe("Model and effort confirmed")
    expect(h.wire.some(f => f.method === "session/set_config_option")).toBe(true)
  } finally {
    try {
      await h.close()
    } finally {
      rows.mockRestore(); await f.dispose(); for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value
      }
    }
  }
})

test("the removed-v2 wrapper checks the stable error reason rather than wording", async () => {
  const root = mkdtempSync(join(tmpdir(), "live-wrapper-")), before = process.env.KIRO_LIVE_ARGV
  process.env.KIRO_LIVE_ARGV = join(root, "argv.jsonl")
  const h: any = { faultEnvironment: () => ({}), engine: () => "v3", provider: (options: any) => ({
      getClient: () => ({ start: async () => {
          appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ fault: "reject-v2", args: ["acp", "--agent-engine", options.engine ?? "v3"] }) + "\n")
          if (options.engine === "v2") throw new KiroV2CompatibilityError("v2 engine value rejected")
        } }), shutdown: async () => {},
    }) }
  try { expect(await cases.find(c => c.name === "wrapper-no-v2")!.run(h)).toContain("forced v2 refuses") }
  finally { if (before === undefined) delete process.env.KIRO_LIVE_ARGV; else process.env.KIRO_LIVE_ARGV = before; rmSync(root, { recursive: true, force: true }) }
})

for (const [exit, state, expected] of [[1, "failed", 1], [1, "passed", 2], [0, "passed", 1], [0, "empty", 1]] as const) test(`worker finalization: exit=${exit}, state=${state}`, () => {
  const finalize = Reflect.get(runner, "finalizeWorkerReport")
  expect(typeof finalize).toBe("function")
  const report = {
    engine: "default",
    model: "model",
    maxPrompts: 0,
    prompts: 0,
    cases: state === "empty" ? [] : [{ name: "case", result: state === "failed" ? "FAIL" : "PASS", detail: "known", prompts: 0 }]
  }
  finalize(report, exit)
  expect(report.cases).toHaveLength(expected)
  expect(report.cases.filter(row => row.name === "worker")).toHaveLength(state === "failed" || state === "passed" && exit === 0 ? 0 : 1)
})

function crashHarness(failure?: "stream" | "setup") {
  const client = { promptTokens: new Map([["old", true]]) }, provider = { getClient: () => client }
  let steps = 0, roles: string[] = []
  const h: any = { options: { model: "model", effort: "low" }, sdk: { KiroACPLanguageModel: class {} }, tokens: { alpha: "ALPHA" },
    conversation: () => ({ provider, prompt: [{ role: "user", content: [{ type: "text", text: "old task" }] }] }), promptedSession: () => "old", killClient() {},
    step: async (c: any, onPart?: (part: any) => void) => {
      if (++steps === 1) { onPart?.({ type: "text-delta", delta: "partial" }); return { text: "partial", calls: [], errors: [new Error("killed")] } }
      roles = c.prompt.map((m: any) => m.role)
      const error = new sdk.KiroACPError("PRIVATE_ERROR_TOKEN", -1, { reason: "unknown-model" })
      if (failure === "setup") throw error
      return {
        text: "",
        calls: failure ? [] : [{ toolName: "alpha" }],
        errors: failure ? [error] : [],
        finish: { type: "finish", finishReason: { unified: failure ? "error" : "tool-calls", raw: failure ? "error" : "tool_use" } }
      }
    }, turn: async () => ({ text: "ALPHA" }),
  }
  return { h, roles: () => roles }
}

test("crash-next keeps partial output in history and reports the next step's outcome", async () => {
  const f = crashHarness(), detail = await cases.find(c => c.name === "crash-next")!.run(f.h)
  expect(f.roles()).toEqual(["user", "assistant", "user"])
  expect(detail).toContain("next.errors=[]")
  expect(detail).toContain("next.finish=")
})

for (const failure of ["stream", "setup"] as const) test(`crash-next exposes safe next.errors and next.finish for ${failure} failure`, async () => {
  const f = crashHarness(failure)
  let error: any
  try { await cases.find(c => c.name === "crash-next")!.run(f.h) } catch (caught) { error = caught }
  expect(error?.message).toContain("next.errors=")
  expect(error?.message).toContain("next.finish=")
  expect(error?.message).toContain("unknown-model")
  expect(error?.message).not.toContain("PRIVATE_ERROR_TOKEN")
})

test("a worker report is replaced as a whole, never rewritten in place", () => {
  const root = mkdtempSync(join(tmpdir(), "live-report-")), before = process.env.KIRO_LIVE_REPORT, path = process.env.KIRO_LIVE_REPORT = join(root, "report.json")
  const save = (cases: string[]) => Harness.prototype.save.call({ report: { cases } } as any)
  try {
    save([]); const earlier = openSync(path, "r")
    try { save(["case"]); expect(JSON.parse(readFileSync(earlier, "utf8")).cases).toEqual([]) } finally { closeSync(earlier) }
    expect(JSON.parse(readFileSync(path, "utf8")).cases).toEqual(["case"])
  } finally { if (before === undefined) delete process.env.KIRO_LIVE_REPORT; else process.env.KIRO_LIVE_REPORT = before; rmSync(root, { recursive: true, force: true }) }
})

for (const state of ["PASS", "FAIL"] as const) test(`an interrupt or watchdog adds its own row next to an earlier ${state}`, () => {
  const report: any = { cases: [{ name: "case", result: state, detail: "known", prompts: 0 }] }
  runner.finalizeWorkerReport(report, null, "Stopped by the watchdog")
  expect(report.cases.slice(1)).toEqual([{ name: "worker", result: "FAIL", prompts: 0, detail: "Stopped by the watchdog" }])
})

test("cancel-next leaves the wait to the SDK and requires a new prompt with a new call", async () => {
  const attempt = async (prompts: string[], id: string) => {
    let steps = 0, waits = 0
    const client = {}, provider = { cancelTurn: () => true, getClient: () => client }, wire: any[] = [{ client, method: "session/prompt" }]
    const h: any = { wire, tokens: { alpha: "ALPHA" }, conversation: () => ({ provider, headers: {}, prompt: [] }), promptedSession: () => "s", results() {},
      step: async () => {
        if (++steps === 1) return { calls: [{ toolCallId: "cancelled" }] }
        wire.push(...prompts.map(method => ({ client, method }))); return { calls: [{ toolCallId: id }] }
      }, turn: async () => ({ text: "ALPHA" }), waitUntil: async () => { waits++ } }
    const detail = await cases.find(c => c.name === "cancel-next")!.run(h)
    expect(waits).toBe(0); return detail
  }
  await expect(attempt([], "new")).rejects.toThrow("No new prompt")
  await expect(attempt(["session/prompt"], "cancelled")).rejects.toThrow("cancelled call")
  expect(await attempt(["session/prompt"], "new")).toBe("Cancelled and resumed")
})
