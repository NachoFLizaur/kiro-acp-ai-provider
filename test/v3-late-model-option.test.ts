import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { listModels } from "../src/kiro-models"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
function setup(current = "claude-haiku-4.5") {
  const h = v3Harness(); cleanup.push(() => h.dispose())
  let ready = false
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanup.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method === "session/new") {
      p.reply(m.id, { sessionId: "late", modes: { currentModeId: m.params._meta?.kiro?.modeId ?? "vibe" }, configOptions: [] })
      timer = setTimeout(() => { ready = true; p.notify("session/update", { sessionId: "late", update: { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions(current) } }) }, 25)
      return true
    }
    if (m.method === "session/set_config_option") {
      if (!ready) p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Model option is not ready" } }) + "\n")
      else p.reply(m.id, { configOptions: v3ConfigOptions(m.params.value) })
      return true
    }
  })
  return h
}

test("v3 listModels waits for a late catalog instead of returning an empty list", async () => {
  const h = setup()
  const models = await listModels({ cwd: h.cwd, engine: "v3" })
  expect(models.map(model => model.modelId)).toContain("claude-haiku-5.5")
  expect(models.find(model => model.modelId === "claude-haiku-5.5")?.runtimeEfforts).toContain("low")
})

test.each(["claude-haiku-4.5", "claude-haiku-5.5"])("v3 waits for current model before switching or prompting (%s)", async (current) => {
  const h = setup(current)
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  for await (const _part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {}
  const messages = h.processes[0]!.messages
  expect(messages.filter(m => m.method === "session/set_config_option")).toHaveLength(current === "claude-haiku-5.5" ? 0 : 1)
  expect(messages.at(-1).method).toBe("session/prompt")
})

test("v3 catalog discovery is bounded and removes its listener on timeout", async () => {
  const h = v3Harness(); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "empty", modes: { currentModeId: "vibe" }, configOptions: [] }); return true
  })
  const timer = spyOn(globalThis, "setTimeout")
  cleanup.push(() => timer.mockRestore())
  await expect(listModels({ cwd: h.cwd, engine: "v3" })).rejects.toThrow("Model options did not become available")
  const delays = timer.mock.calls.filter(call => call[1] === 2000).map(call => call[1]); timer.mockRestore()
  expect(delays).toEqual([2000])
})

test("a mode failure wakes model discovery and prevents a model request", async () => {
  const h = v3Harness(); cleanup.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method === "session/set_config_option") { p.reply(m.id, { configOptions: v3ConfigOptions() }); return true }
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "empty", modes: { currentModeId: h.client.getAgentName() }, configOptions: [] }); return true
  })
  await h.client.start(); await h.client.createSession()
  const waiting = h.client.setModel("empty", "claude-haiku-5.5")
  h.processes[0]!.notify("session/update", { sessionId: "empty", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  await expect(waiting).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some(m => m.method === "session/set_config_option")).toBe(false)
  expect((h.client as any).configListeners.size).toBe(0)
})
