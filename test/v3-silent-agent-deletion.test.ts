import { expect, test } from "bun:test"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("missing v3 profiles are restored without depending on a not-found notification", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() } }); return true
  })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    unlinkSync(path)
    expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(false)
    const creating = h.client.createSession()
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    await creating
    expect(existsSync(path)).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/set_mode")).toHaveLength(0)
    expect(h.client.getResidentSession(session.sessionId)).toBeUndefined()
  } finally { await h.dispose() }
})

test("a new v3 conversation repairs its deleted profile before creating a session", async () => {
  const h = v3Harness()
  const path = () => join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
  const presentAtCreation: boolean[] = []
  h.handle((m, p) => {
    if (m.method === "session/new") {
      presentAtCreation.push(existsSync(path()))
      p.reply(m.id, { sessionId: `fresh-${presentAtCreation.length}`, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions("claude-haiku-4.5") }); return true
    }
    if (m.method === "session/set_config_option") {
      if (!existsSync(path())) p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Agent configuration unavailable" } }) + "\n")
      else p.reply(m.id, { configOptions: v3ConfigOptions(m.params.value) })
      return true
    }
  })
  try {
    await h.client.start(); await h.client.createSession()
    unlinkSync(path())
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    for await (const _part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {}
    expect(presentAtCreation).toEqual([true, true])
    expect(h.processes[0]!.messages.at(-1).method).toBe("session/prompt")
  } finally { await h.dispose() }
})
