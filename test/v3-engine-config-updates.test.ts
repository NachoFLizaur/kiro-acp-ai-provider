import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness() {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  return h
}
function notify(h: ReturnType<typeof v3Harness>, sessionId: string, update: Record<string, unknown>) {
  h.processes[0]!.notify("session/update", { sessionId, update })
}
function withoutEffort(metadata = true) {
  const options = v3ConfigOptions().filter((option) => option.id !== "effortLevel")
  if (!metadata) for (const option of options) for (const value of option.options) delete (value as any)._meta
  return options
}

for (const metadata of [true, false]) test(`late v3 effort waits unless metadata rules out support: ${metadata}`, async () => {
  const h = harness()
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanups.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method === "session/new") {
      const configOptions = withoutEffort(metadata)
      configOptions[0]!.currentValue = "gpt-5.6-luna"
      p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions })
      return true
    }
    if (m.method === "session/set_config_option") {
      if (m.params.configId === "model") {
        p.reply(m.id, { configOptions: withoutEffort(metadata) })
        timer = setTimeout(() => notify(h, "session", { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions() }), 15)
      } else {
        p.reply(m.id, { configOptions: v3ConfigOptions("claude-haiku-5.5", m.params.value) })
      }
      return true
    }
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, effort: "low", stall: { afterMs: 0 } })
  const result = await model.doStream({ headers: { "x-session-affinity": "effort-cache" }, prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  for await (const _part of result.stream) {}
  const requests = h.processes[0]!.messages
  expect(requests.map((m) => m.method)).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/prompt"])
  expect(requests[3]!.params).toEqual({ sessionId: "session", configId: "effortLevel", value: "low" })
  expect((await h.client.requestEffortOptions("session"))?.baselineEffort).toBe("low")
})

test("v3 effort discovery times out without setting effort and logs the no-op", async () => {
  const h = harness()
  const timeout = spyOn(globalThis, "setTimeout")
  cleanups.push(() => timeout.mockRestore())
  const previous = process.env.KIRO_ACP_DEBUG_FILE
  const debug = join(h.cwd, "effort-debug.jsonl")
  process.env.KIRO_ACP_DEBUG_FILE = debug
  cleanups.push(() => { if (previous === undefined) delete process.env.KIRO_ACP_DEBUG_FILE; else process.env.KIRO_ACP_DEBUG_FILE = previous })
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: withoutEffort() })
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, effort: "low", stall: { afterMs: 0 } })
  const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  for await (const _part of result.stream) {}
  const delays = timeout.mock.calls.filter(call => call[1] === 2000).map(call => call[1]); timeout.mockRestore()
  expect(delays).toEqual([2000])
  expect(h.processes[0]!.messages.some((m) => m.method === "session/set_config_option")).toBe(false)
  expect(existsSync(debug)).toBe(true)
  const records = readFileSync(debug, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  expect(records.some((record) => record.effortRequested === "low" && record.effortError.includes("Effort options"))).toBe(true)
})

test("v3 skips effort immediately for a model that explicitly lacks effort", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions("claude-haiku-4.5") })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  const timeout = spyOn(globalThis, "setTimeout")
  cleanups.push(() => timeout.mockRestore())
  expect(await h.client.setEffort(session.sessionId, "low")).toEqual({ success: true, message: "" })
  expect(timeout).not.toHaveBeenCalled()
  timeout.mockRestore()
})

test("v3 caches config updates received before the new-session reply", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    notify(h, "session", { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions("claude-haiku-5.5", "low") })
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: withoutEffort() })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  expect(session.configOptions?.find((option) => option.id === "effortLevel")?.currentValue).toBe("low")
})

test.each(["current_mode_update", "config_option_update"])("v3 fails closed on a foreign mode from %s", async (sessionUpdate) => {
  const h = harness()
  let promptId = -1
  h.handle((m) => { if (m.method === "session/prompt") { promptId = m.id; return true } })
  await h.client.start()
  const session = await h.client.createSession()
  const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch((error) => error)
  const foreign = sessionUpdate === "current_mode_update" ? { currentModeId: "vibe" }
    : { configOptions: [{ id: "mode", currentValue: "vibe", options: [] }] }
  notify(h, session.sessionId, { sessionUpdate, ...foreign })
  h.processes[0]!.reply(promptId, { stopReason: "end_turn" })
  expect(await pending).toBeInstanceOf(KiroModeError)
  notify(h, session.sessionId, { sessionUpdate: "current_mode_update", currentModeId: h.client.getAgentName() })
  await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
  expect(session.modes.currentModeId).toBe(h.client.getAgentName()!)
})

test("a v3 mode failure wakes effort discovery and prevents prompting", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: withoutEffort() })
    return true
  })
  await h.client.start()
  await h.client.createSession()
  const pending = h.client.setEffort("session", "low").catch((error) => error)
  notify(h, "session", { sessionUpdate: "current_mode_update", currentModeId: "vibe" })
  expect(await pending).toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/prompt")).toBe(false)
})

test("v3 config notifications received before a setter reply keep the newer view", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    notify(h, m.params.sessionId, { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions("claude-haiku-5.5", "low") })
    p.reply(m.id, { configOptions: withoutEffort() })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  await h.client.setModel(session.sessionId, "claude-haiku-5.5")
  expect(session.configOptions?.find((option) => option.id === "effortLevel")?.currentValue).toBe("low")
})

for (const validReply of [true, false]) test(`v3 mode notifications preserve initial validation with valid reply ${validReply}`, async () => {
  const h = harness()
  let attempts = 0
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const sessionId = `session-${++attempts}`
    notify(h, sessionId, { sessionUpdate: "current_mode_update", currentModeId: validReply ? "vibe" : h.client.getAgentName() })
    p.reply(m.id, { sessionId, modes: { currentModeId: validReply ? h.client.getAgentName() : "vibe" }, configOptions: withoutEffort() })
    return true
  })
  await h.client.start()
  await expect(h.client.createSession()).rejects.toBeInstanceOf(KiroModeError)
})

test("v3 load replies are not overwritten by an earlier cached config notification", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions("claude-haiku-4.5") })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  notify(h, session.sessionId, { sessionUpdate: "config_option_update", configOptions: v3ConfigOptions("claude-haiku-5.5", "low") })
  const loaded = await h.client.loadSession(session.sessionId)
  expect(loaded.models.currentModelId).toBe("claude-haiku-4.5")
  expect(await h.client.requestEffortOptions(session.sessionId)).toBeUndefined()
})

test("a v3 mode failure during effort discovery escapes model recovery", async () => {
  const h = harness()
  let timer: ReturnType<typeof setTimeout> | undefined
  cleanups.push(() => clearTimeout(timer))
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "session", modes: { currentModeId: h.client.getAgentName() }, configOptions: withoutEffort() })
    timer = setTimeout(() => notify(h, "session", { sessionUpdate: "current_mode_update", currentModeId: "vibe" }), 5)
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, effort: "low", stall: { afterMs: 0 } })
  await expect(model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/prompt")).toBe(false)
})
