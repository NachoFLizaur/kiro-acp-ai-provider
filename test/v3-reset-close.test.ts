import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
for (const failure of [false, true]) test(`v3 reset completes when close error is ${failure}`, async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  h.handle((m, p) => { if (m.method !== "session/close") return; p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...(failure ? { error: { code: -32000, message: "Close failed" } } : { result: {} }) }) + "\n"); return true })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanup.push(() => ready.mockRestore())
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const send = async (reset = false) => { for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "close", ...(reset ? { "x-session-reset": "true" } : {}) }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {} }
  await send(); const old = h.client.getSessionToolsFilePath("session-1")!
  await send(true)
  expect(h.processes[0].messages.filter((m: any) => m.method === "session/close").map((m: any) => m.params.sessionId)).toEqual(["session-1"])
  expect(existsSync(old)).toBe(false)
})

test("reset retires a buffered call on an open stream through the same turn path", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  await h.client.start()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  cleanup.push(() => { ready.mockRestore(); pending.mockRestore() })
  let promptId = -1
  h.handle((m) => {
    if (m.method !== "session/prompt" || promptId !== -1) return
    promptId = m.id
    h.client.getLaneRouter()!.route({ callId: "buffered", toolName: "echo", args: {} })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "open-reset" }, tools: [{ type: "function" as const, name: "echo", inputSchema: {} }], prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
  const first = await model.doStream(options)
  const reading = (async () => { for await (const _part of first.stream) {} })()
  for await (const _part of (await model.doStream({ ...options, headers: { ...options.headers, "x-session-reset": "true" } })).stream) {}
  await reading
  expect(h.client.getIPCServer()!.hasRetiredCall("buffered")).toBe(true)
  expect(h.client.getResidentSession("session-1")).toBeUndefined()
})
