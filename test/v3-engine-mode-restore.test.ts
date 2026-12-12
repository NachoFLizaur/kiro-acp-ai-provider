import { afterEach, expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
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

test.each(["reply", "current_mode_update", "config_option_update"])("v3 restores its own mode after load using %s confirmation", async (confirmation) => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: "code-old", fallbackAgent: "vibe" })
      p.reply(m.id, { modes: { currentModeId: "vibe", availableModes: [] }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      expect(m.params).toEqual({ sessionId: "saved", modeId: h.client.getAgentName() })
      const modeId = h.client.getAgentName()
      if (confirmation === "reply") p.reply(m.id, { modes: { currentModeId: modeId } })
      else {
        p.notify("session/update", { sessionId: "saved", update: confirmation === "current_mode_update"
          ? { sessionUpdate: confirmation, currentModeId: modeId }
          : { sessionUpdate: confirmation, configOptions: [{ id: "mode", currentValue: modeId, options: [] }, ...v3ConfigOptions()] },
        })
        p.reply(m.id, {})
      }
      return true
    }
  })
  await h.client.start()
  const session = await h.client.loadSession("saved")
  expect(session.modes.currentModeId).toBe(h.client.getAgentName()!)
  h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: "code-old", fallbackAgent: "vibe" })
  await expect(h.client.prompt({ sessionId: "saved", prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/cancel")).toHaveLength(0)
})

for (const failure of ["error", "foreign"]) test(`v3 handles mode restoration ${failure} without guessing ownership`, async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: "code-old" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      if (failure === "error") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Mode unavailable" } }) + "\n")
      else p.reply(m.id, { modes: { currentModeId: "vibe" } })
      return true
    }
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
  const running = model.doStream({ headers: { "x-session-affinity": "restore" }, prompt: [
    { role: "user", content: [{ type: "text", text: "Remember zebra42" }] },
    { role: "assistant", content: [{ type: "text", text: "Remembered" }] },
    { role: "user", content: [{ type: "text", text: "What did I say?" }] },
  ] })
  if (failure === "error") {
    await expect(running).rejects.toMatchObject({ code: -32603, message: "Mode unavailable" })
    expect(h.processes[0]!.messages.some(m => m.method === "session/new" || m.method === "session/prompt")).toBe(false)
    return
  }
  const result = await running
  for await (const _part of result.stream) {}
  const requests = h.processes[0]!.messages
  const prompts = requests.filter((m) => m.method === "session/prompt")
  expect(prompts).toHaveLength(1)
  expect(prompts[0]!.params.sessionId).not.toBe("saved")
  expect(prompts[0]!.params.prompt[0].text).toContain("User: Remember zebra42")
  expect(requests.filter((m) => m.method === "session/new")).toHaveLength(1)
  expect(requests.filter((m) => m.method === "session/cancel")).toHaveLength(0)
})

test("v3 never tolerates its own missing agent during load", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
    p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
    return true
  })
  await h.client.start()
  await expect(h.client.loadSession("saved")).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/set_mode")).toBe(false)
})

test("v3 sends at most one cancellation for repeated mode failures", async () => {
  const h = harness()
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const session = await h.client.createSession()
  const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch((error) => error)
  for (let i = 0; i < 3; i++) h.processes[0]!.notify("_kiro/customAgent/not_found", {
    sessionId: session.sessionId, requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe",
  })
  expect(await pending).toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/cancel")).toHaveLength(1)
})

test("v3 rejects a mode change queued after confirmation but before load registration", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() } })
      queueMicrotask(() => queueMicrotask(() => p.notify("session/update", { sessionId: "saved", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })))
      return true
    }
  })
  await h.client.start()
  const result = await h.client.loadSession("saved").catch((error) => error)
  expect(result).toBeInstanceOf(Error)
  await expect(h.client.prompt({ sessionId: "saved", prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(Error)
})
