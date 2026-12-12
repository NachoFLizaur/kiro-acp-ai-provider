import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient, type ACPSession } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { listModels } from "../src/kiro-models"
import { v3Engine } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("v3 reads the current model and effort options without v2 model fields", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const session = await h.client.createSession()
  expect(session.models.currentModelId).toBe("claude-haiku-5.5")
  expect(session.models.availableModels.map((m) => m.modelId)).toEqual(["claude-haiku-5.5", "claude-haiku-4.5"])
  expect(await h.client.requestEffortOptions(session.sessionId)).toEqual({ runtimeEfforts: ["low", "medium", "high", "xhigh", "max"], baselineEffort: "medium" })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client })
  await (model as any).ensureModel(session)
  expect(h.processes[0]!.messages.map((m) => m.method)).toEqual(["initialize", "session/new"])
})

test("v3 switches model and effort through config options and refreshes the session", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let selected = "claude-haiku-5.5"
  let effort = "medium"
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    if (m.params.configId === "model") selected = m.params.value
    else effort = m.params.value
    p.reply(m.id, { configOptions: v3ConfigOptions(selected, effort) })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  await h.client.setEffort(session.sessionId, "low")
  expect((await h.client.requestEffortOptions(session.sessionId))?.baselineEffort).toBe("low")
  const model = new KiroACPLanguageModel("claude-haiku-4.5", { client: h.client })
  await (model as any).ensureModel(session)
  expect(session.models.currentModelId).toBe("claude-haiku-4.5")
  expect(session.configOptions?.some((o) => o.id === "effortLevel")).toBe(false)
  await h.client.setEffort(session.sessionId, "high")
  expect(await h.client.requestEffortOptions(session.sessionId)).toBeUndefined()
  const operations = h.processes[0]!.messages.filter((m) => m.method === "session/set_config_option")
  expect(operations.map((m) => m.params)).toEqual([
    { sessionId: session.sessionId, configId: "effortLevel", value: "low" },
    { sessionId: session.sessionId, configId: "model", value: "claude-haiku-4.5" },
  ])
  expect(h.processes[0]!.messages.some((m) => m.method.startsWith("_kiro.dev/commands"))).toBe(false)
})

test("v3 rejects a config reply that cannot refresh the cached view", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    p.reply(m.id, {})
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  await expect(h.client.setModel(session.sessionId, "claude-haiku-4.5")).rejects.toThrow("missing configOptions")
  expect(session.models.currentModelId).toBe("claude-haiku-5.5")
})

test("v3 listModels uses one session and its model metadata without switching", async () => {
  const h = v3Harness({ agent: undefined })
  cleanups.push(() => h.dispose())
  const models = await listModels({ cwd: h.cwd, engine: "v3" })
  expect(models).toEqual([
    { modelId: "claude-haiku-5.5", name: "claude-haiku-5.5", description: "Claude Haiku 5.5 model with 1M context window",
      runtimeEfforts: ["low", "medium", "high", "xhigh", "max"], baselineEffort: "medium" },
    { modelId: "claude-haiku-4.5", name: "claude-haiku-4.5", runtimeEfforts: [] },
  ])
  expect(h.spawn.mock.calls[0]?.[1]).toEqual(["acp", "--agent-engine", "v3"])
  expect(h.processes[0]!.messages.map((m) => m.method)).toEqual(["initialize", "session/new"])
})

test("v3 catalog efforts stay opaque and ignore an unavailable default", () => {
  const session = { configOptions: [{ id: "model", currentValue: "Runtime/Alpha.v2", options: [
    { value: "Runtime/Alpha.v2", name: "Alpha", _meta: { kiro: { hasEffort: true, effortLevels: ["Future/Burst!", "Future/Burst!", ""], defaultEffortLevel: "missing" } } },
  ] }] } as ACPSession
  expect(v3Engine.config!.listModels(session)).toEqual([{ modelId: "Runtime/Alpha.v2", name: "Alpha", runtimeEfforts: ["Future/Burst!"] }])
})
