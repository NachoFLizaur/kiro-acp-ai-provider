import { expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const confirmation of ["reply", "current_mode_update", "config_option_update", "error", "timeout", "delayed-empty"]) test(`restart load confirms its new agent before use: ${confirmation}`, async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let parallel: Promise<unknown> | undefined
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.notify("session/update", { sessionId: "saved", update: { sessionUpdate: "config_option_update", configOptions: [{ id: "mode", currentValue: "vibe", options: [] }, ...v3ConfigOptions()] } })
      p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      expect(m.params).toEqual({ sessionId: "saved", modeId: h.client.getAgentName() })
      for (const action of ["prompt", "tool", "approve"] as const) expect(h.client.sessionUsable("saved", action)).toBe(false)
      parallel = h.client.prompt({ sessionId: "saved", prompt: [], onUpdate() {} }).catch(error => error)
      if (confirmation === "timeout") return true
      if (confirmation === "delayed-empty") { setTimeout(() => p.reply(m.id, {}), 1800); return true }
      if (confirmation === "error") { p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "mode unavailable" } }) + "\n"); return true }
      const modeId = h.client.getAgentName()
      if (confirmation !== "reply") p.notify("session/update", { sessionId: "saved", update: confirmation === "current_mode_update"
        ? { sessionUpdate: confirmation, currentModeId: modeId }
        : { sessionUpdate: confirmation, configOptions: [{ id: "mode", currentValue: modeId, options: [] }, ...v3ConfigOptions()] } })
      p.reply(m.id, confirmation === "reply" ? { currentModeId: modeId } : {})
      return true
    }
  })
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
    const start = Date.now()
    for await (const part of (await model.doStream({ headers: { "x-session-affinity": "restart" },
      tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [
        { role: "user", content: [{ type: "text", text: "Remember zebra42" }] },
        { role: "assistant", content: [{ type: "text", text: "Remembered" }] },
        { role: "user", content: [{ type: "text", text: "continue" }] },
      ],
    })).stream) expect(part.type).not.toBe("error")
    const messages = h.processes[0]!.messages
    expect(messages.filter(m => m.method === "session/set_mode")).toHaveLength(1)
    expect(await parallel).toBeInstanceOf(Error)
    const failed = confirmation === "error" || confirmation === "timeout" || confirmation === "delayed-empty"
    expect(Date.now() - start).toBeLessThan(2100)
    const prompts = messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(1)
    expect(prompts[0].params.sessionId === "saved").toBe(!failed)
    expect(JSON.stringify(prompts[0].params.prompt).includes("<context>")).toBe(failed)
    expect(messages.filter(m => m.method === "session/new")).toHaveLength(failed ? 1 : 0)
    if (failed) expect(h.client.getResidentSession("saved")).toBeUndefined()
  } finally { ready.mockRestore(); await h.dispose() }
})
