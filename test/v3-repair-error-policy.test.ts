import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroACPError, KIRO_MODE_REASON } from "../src/acp-client"
import { KiroModeError } from "../src/kiro-engine"
import { failureFixture } from "./v3-failure-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

for (const failure of ["error", "timeout"]) test(`unsafe sessions are replaced without attempting repair: ${failure}`, async () => {
  const h = failureFixture({ engine: "v3" })
  cleanup.push(() => h.dispose())
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  cleanup.push(() => ready.mockRestore())
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "repair" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
  for await (const _part of (await model.doStream(options)).stream) {}
  const sessionId = h.processes[0].messages.find((m: any) => m.method === "session/prompt").params.sessionId
  h.processes[0].notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    if (failure === "error") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "injected set_mode failure" } }) + "\n")
    return true
  })
  const before = h.processes[0].messages.length
  for await (const _part of (await model.doStream(options)).stream) {}
  expect(h.processes[0].messages.slice(before).some((m: any) => m.method === "session/set_mode")).toBe(false)
  const prompts = h.processes[0].messages.slice(before).filter((m: any) => m.method === "session/prompt")
  expect(prompts).toHaveLength(1)
  expect(prompts[0].params.sessionId).not.toBe(sessionId)
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
})
