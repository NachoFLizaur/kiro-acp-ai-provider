import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Case } from "../scripts/live/cases"
import { Harness, runCases, skip, type Step } from "../scripts/live/harness"
import { parse } from "../scripts/live/run"
import * as sdk from "../src/index"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const forever = () => new Promise<never>(() => {})
const item = (name: string, run: Case["run"], prompts = 2): Case => ({ name, prompts, description: name, run })

function fixture() {
  const f = v3Harness(), names = ["KIRO_LIVE_ROOT", "KIRO_LIVE_REPORT", "KIRO_LIVE_ARGV", "TMPDIR"] as const, before = names.map(name => process.env[name])
  process.env.KIRO_LIVE_ROOT = f.cwd; process.env.KIRO_LIVE_REPORT = join(f.cwd, "report.json"); process.env.TMPDIR = join(f.cwd, "tmp"); process.env.KIRO_LIVE_ARGV = join(f.cwd, "argv.jsonl")
  mkdirSync(join(f.cwd, "project")); mkdirSync(process.env.TMPDIR)
  const h = new Harness({ ...parse(["--engine", "v3"]), model: "model", effort: "medium", timeout: 10000 }, sdk), rows = spyOn(h as any, "rows").mockReturnValue([]), settleMs = h.settleMs
  h.settleMs = 10000
  cleanups.push(async () => {
    try { await h.close().catch(() => {}) } finally {
      rows.mockRestore(); await f.dispose()
      names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
    }
  })
  const results = () => h.report.cases.map(row => `${row.name} ${row.result}`)
  return { h, settleMs, results }
}
const provider = (shutdown: () => Promise<void>) => ({ shutdown }) as any

for (const [name, end] of [["failed", () => { throw new Error("failed") }], ["skipped", () => skip("skipped")]] as const)
  test(`a ${name} case does not leave its stopped fixtures to the next one`, async () => {
    const { h, results } = fixture(), clients: any[] = [], running: boolean[] = []
    ;(h as any).baseline = Promise.resolve("stopped baseline")
    const use = async () => { const client = (await h.getControl()).provider.getClient(); clients.push(client); running.push(client.isRunning()); return "ok" }
    await runCases(h, [item("one", async () => { await use(); return end() }), item("two", use)])
    expect(results()).toEqual([`one ${name === "failed" ? "FAIL" : "SKIP"}`, "two PASS"])
    expect(running).toEqual([true, true])
    expect(clients[1]).not.toBe(clients[0])
    expect((h as any).baseline).toBeUndefined()
  })

test("a finished turn of a failed case is dropped and an earlier one is kept", async () => {
  const { h } = fixture(), earlier: any = { step: {}, engine: "v3" }
  await runCases(h, [item("one", async () => { h.finished = earlier; return "ok" }), item("two", async () => { h.finished = { step: {} as Step, engine: "v3" }; throw new Error("failed") })])
  expect(h.finished).toBe(earlier)
})

test("a timed-out case is retired, aborted and stopped in that order before the next one starts", async () => {
  const { h, results } = fixture(), order: string[] = []
  h.options.timeout = 60
  h.providers.add(provider(async () => { order.push("shutdown") }))
  await runCases(h, [
    item("slow", async () => {
      const context = h.context.getStore()!
      await new Promise<void>(done => context.abort.signal.addEventListener("abort", () => { order.push(`abort active=${context.active}`); setTimeout(done, 20) }))
      order.push("settled"); return "late"
    }),
    item("next", async () => { order.push("next"); return "ok" })
  ])
  expect(order).toEqual(["abort active=false", "shutdown", "settled", "next"])
  expect(results()).toEqual(["slow FAIL", "next PASS"])
})

for (const [name, arrange] of [
  ["a case that never settles", (_: Harness) => forever()],
  ["a settled case whose shutdown never settles", (h: Harness) => { h.providers.add(provider(forever)); throw new Error("failed") }]
] as const)
  test(`${name} stops the remaining cases instead of overlapping them`, async () => {
    const { h, results } = fixture(); let ran = false
    h.options.timeout = h.settleMs = 60
    await runCases(h, [item("stuck", async () => arrange(h)), item("second", async () => { ran = true; return "ok" }), item("third", async () => "ok")])
    expect(ran).toBe(false)
    expect(results()).toEqual(["stuck FAIL", "second FAIL", "third FAIL"])
    expect(h.report.cases.slice(1).every(row => row.detail.startsWith("not run"))).toBe(true)
    expect(JSON.parse(readFileSync(process.env.KIRO_LIVE_REPORT!, "utf8")).cases).toHaveLength(3)
  })

for (const [name, arrange] of [
  ["whose stop was rejected", (h: Harness) => { h.clients.add({ stop: async () => { throw new Error("still running") } } as any) }],
  ["whose provider shutdown was rejected", (h: Harness) => { h.providers.add(provider(async () => { throw new Error("still running") })) }],
  ["whose process survived a fulfilled stop", (h: Harness) => { (h as any).rows.mockReturnValue([{ pid: 2147483647, parent: process.pid, command: "kiro-cli acp" }]) }]
] as const)
  test(`a skipped case ${name} fails and stops the remaining cases`, async () => {
    const { h, results } = fixture()
    await runCases(h, [item("stuck", async () => { arrange(h); return skip("inconclusive") }), item("second", async () => "ok")])
    expect(results()).toEqual(["stuck FAIL", "second FAIL"])
    expect(h.report.cases[0]!.detail).toStartWith("inconclusive; ")
    expect(h.report.cases[1]!.detail).toStartWith("not run")
  })

test("a retired case cannot refill shared fixtures, start clients or keep a finished turn", async () => {
  const { h, results } = fixture(), refused: string[] = []
  h.options.timeout = 60
  h.step = async () => ({ text: "", calls: [], errors: [], finish: { finishReason: { unified: "stop" } } as any })
  await runCases(h, [
    item("late", async () => {
      const spare = h.provider(), conversation = h.conversation("late", spare)
      await new Promise<void>(done => h.context.getStore()!.abort.signal.addEventListener("abort", () => setTimeout(done, 20))); h.options.timeout = 10000
      for (const [name, attempt] of [
        ["control", () => h.getControl()], ["baseline", () => h.getBaseline()], ["provider", async () => h.provider()], ["start", () => spare.getClient().start()], ["turn", () => h.turn(conversation)]
      ] as const) await attempt().catch(() => refused.push(name))
      return "late"
    }),
    item("next", async () => {
      expect((h as any).control).toBeUndefined(); expect((h as any).baseline).toBeUndefined(); expect(h.finished).toBeUndefined()
      expect(h.providers.size).toBe(1)
      return (await h.getControl()).provider.getClient().isRunning() ? "ok" : "stopped"
    })
  ])
  expect(refused).toEqual(["control", "baseline", "provider", "start", "turn"])
  expect(results()).toEqual(["late FAIL", "next PASS"])
  expect(h.report.cases[1]!.detail).toBe("ok")
})

test("a policy violation during teardown belongs to the case that ended", async () => {
  const { h, results } = fixture()
  h.providers.add(provider(async () => { if (h.report.cases.length === 0) h.violations.push("Late approval") }))
  await runCases(h, [item("one", async () => skip("inconclusive")), item("two", async () => "ok")])
  expect(results()).toEqual(["one FAIL", "two PASS"])
  expect(h.report.cases[0]!.detail).toBe("Late approval")
})

test("only one teardown runs at a time", async () => {
  const { h } = fixture(); let running = 0, most = 0
  h.providers.add(provider(async () => { most = Math.max(most, ++running); await Bun.sleep(15); running-- }))
  await Promise.all([h.shutdown(), h.shutdown()])
  expect(most).toBe(1)
})

test("the shutdown bound covers a provider that stops its sub-clients and then its own client", () => {
  const closeSessions = 1000, graceful = 10000, signals = 2 * 1000
  expect(fixture().settleMs).toBeGreaterThan(2 * (closeSessions + graceful + signals))
})
