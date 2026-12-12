import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test("v3 batches calls separated by more than the legacy debounce until the boundary", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  let timer: ReturnType<typeof setTimeout> | undefined; cleanup.push(() => clearTimeout(timer))
  await h.client.start()
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanup.push(() => { pending.mockRestore(); ready.mockRestore() })
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    h.client.getLaneRouter()!.route({ callId: "one", toolName: "echo", args: {} })
    timer = setTimeout(() => { h.client.getLaneRouter()!.route({ callId: "two", toolName: "echo", args: {} }); p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } }) }, 150)
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const calls: string[] = []
  for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "two calls" }] }] })).stream) if (part.type === "tool-call") calls.push(part.toolCallId)
  expect(calls).toEqual(["one", "two"])
})
