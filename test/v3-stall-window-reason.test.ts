import { afterEach, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.(); cleanup = undefined })
test("v3 closing notices do not reuse an earlier window's reason", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup = () => h.dispose()
  let id = -1; let sessionId = ""; let timer: ReturnType<typeof setTimeout> | undefined
  h.handle((m, p) => {
    if (m.method === "initialize") { p.reply(m.id, { agentCapabilities: { _meta: { kiro: { logging: { logDir: h.cwd } } } } }); return true }
    if (m.method !== "session/prompt") return
    id = m.id; sessionId = m.params.sessionId
    writeFileSync(join(h.cwd, "kiro.log"), JSON.stringify({ timestamp: new Date().toISOString(), level: "ERROR", message: "ModelOverloadedError" }) + "\n")
    timer = setTimeout(() => p.reply(id, { stopReason: "end_turn" }), 2000); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 10 } })
  let phase = 0; const notices: string[] = []
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {
    if (part.type !== "reasoning-delta") continue
    if (part.delta.includes("output resumed")) notices.push(part.delta)
    if (phase === 0 && part.delta.includes("logged ModelOverloaded")) {
      phase = 1; h.processes[0].notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "first" } } }); writeFileSync(join(h.cwd, "kiro.log"), "")
    } else if (phase === 1 && part.delta.includes("still waiting")) {
      phase = 2; h.processes[0].notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "second" } } }); clearTimeout(timer); h.processes[0].reply(id, { stopReason: "end_turn" })
    }
  }
  clearTimeout(timer); expect(phase).toBe(2)
  expect(notices.at(-1)).not.toContain("ModelOverloaded")
})
