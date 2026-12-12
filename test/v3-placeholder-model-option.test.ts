import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { listModels } from "../src/kiro-models"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
const placeholder = () => ({ type: "select", id: "model", name: "Model", category: "model", currentValue: "gpt-5.6-luna",
  options: [{ value: "gpt-5.6-luna", name: "gpt-5.6-luna" }] })
function fullCatalog() {
  return v3ConfigOptions("gpt-5.6-luna", "high").map(option => option.id === "model" ? { ...option,
    options: [{ value: "gpt-5.6-luna", name: "gpt-5.6-luna", description: "GPT 5.6 Luna", _meta: { kiro: { hasEffort: true, effortLevels: ["none", "low", "medium", "high", "xhigh", "max"], defaultEffortLevel: "high" } } }, ...option.options] } : option)
}
function setup(catalog: any[] = fullCatalog(), publish = true) {
  const h = v3Harness(); cleanup.push(() => h.dispose())
  let ready = false
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanup.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method === "session/new") {
      p.reply(m.id, { sessionId: "bootstrap", modes: { currentModeId: m.params._meta?.kiro?.modeId ?? "vibe" }, configOptions: [placeholder()] })
      p.notify("session/update", { sessionId: "bootstrap", update: { sessionUpdate: "config_option_update", configOptions: [placeholder()] } })
      if (publish) timer = setTimeout(() => { ready = true; p.notify("session/update", { sessionId: "bootstrap", update: { sessionUpdate: "config_option_update", configOptions: catalog } }) }, 10)
      return true
    }
    if (m.method === "session/set_config_option" || m.method === "session/prompt") {
      if (!ready) { p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Model catalog is still a placeholder" } }) + "\n"); return true }
      if (m.method === "session/set_config_option") { p.reply(m.id, { configOptions: v3ConfigOptions(m.params.value) }); return true }
    }
  })
  return { ...h, ready: () => ready }
}

test("v3 discovery ignores the bare single-model reply and repeated placeholder update", async () => {
  const h = setup()
  const models = await listModels({ cwd: h.cwd, engine: "v3" })
  expect(h.ready()).toBe(true)
  expect(models.map(model => model.modelId)).toEqual(["gpt-5.6-luna", "claude-haiku-5.5", "claude-haiku-4.5"])
  expect(models.find(model => model.modelId === "claude-haiku-5.5")?.runtimeEfforts).toContain("low")
})

test.each(["claude-haiku-5.5", "gpt-5.6-luna"])("v3 waits before selecting or skipping a placeholder model (%s)", async (requested) => {
  const h = setup()
  const model = new KiroACPLanguageModel(requested, { client: h.client, stall: { afterMs: 0 } })
  const errors: unknown[] = []
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) if (part.type === "error") errors.push(part.error)
  expect(h.ready()).toBe(true)
  expect(errors).toEqual([])
  expect(h.processes[0]!.messages.filter(m => m.method === "session/set_config_option")).toHaveLength(requested === "gpt-5.6-luna" ? 0 : 1)
  expect(h.processes[0]!.messages.at(-1).method).toBe("session/prompt")
})

test.each(["metadata", "effort"])("a real single-model catalog can become ready without a fixed model count (%s)", async (signal) => {
  const catalog = [placeholder(), ...(signal === "effort" ? [{ id: "effortLevel", currentValue: "high", options: [{ value: "high" }] }] : [])]
  if (signal === "metadata") (catalog[0].options[0] as any)._meta = { kiro: { hasEffort: false } }
  const h = setup(catalog)
  const models = await listModels({ cwd: h.cwd, engine: "v3" })
  expect(h.ready()).toBe(true)
  expect(models.map(model => model.modelId)).toEqual(["gpt-5.6-luna"])
})

test("an unchanged placeholder times out rather than publishing an incomplete catalog", async () => {
  const h = setup([], false)
  const timer = spyOn(globalThis, "setTimeout")
  cleanup.push(() => timer.mockRestore())
  await expect(listModels({ cwd: h.cwd, engine: "v3" })).rejects.toThrow("Model options did not become available")
  const delays = timer.mock.calls.filter(call => call[1] === 2000).map(call => call[1]); timer.mockRestore()
  expect(delays).toEqual([2000])
})

test("mode failure wakes placeholder discovery without sending a model command", async () => {
  const h = setup([], false)
  await h.client.start(); await h.client.createSession()
  const waiting = h.client.setModel("bootstrap", "claude-haiku-5.5")
  h.processes[0]!.notify("session/update", { sessionId: "bootstrap", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  await expect(waiting).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some(m => m.method === "session/set_config_option")).toBe(false)
  expect((h.client as any).configListeners.size).toBe(0)
})
