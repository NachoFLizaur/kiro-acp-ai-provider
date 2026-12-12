import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

test.each(["single", "parallel", "loader"])("v3 remembers only the current host response boundary (%s)", async (kind) => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  const timers: ReturnType<typeof setTimeout>[] = []; cleanup.push(() => timers.forEach(clearTimeout))
  await h.client.start()
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  cleanup.push(() => { pending.mockRestore(); ready.mockRestore() })
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    const update = (update: unknown) => p.notify("session/update", { sessionId: m.params.sessionId, update })
    const announce = (id: string, name = "echo") => update({ sessionUpdate: "tool_call", toolCallId: id, toolName: name, rawInput: {} })
    const boundary = () => update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
    const route = (id: string) => h.client.getLaneRouter()!.route({ callId: id, toolName: "echo", args: {} })
    if (kind === "loader") { announce("loader", "load_resource"); boundary() }
    announce("one")
    if (kind === "parallel") { announce("two"); boundary() }
    if (kind === "single") boundary()
    timers.push(setTimeout(() => route("one"), 10))
    if (kind !== "single") timers.push(setTimeout(() => {
      if (kind === "loader") announce("two")
      route("two")
      if (kind === "loader") boundary()
    }, 160))
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const started = Date.now()
  const parts: string[] = []
  for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "call" }] }] })).stream) {
    if (part.type === "tool-call") parts.push(part.toolCallId)
  }
  expect(parts).toEqual(kind === "single" ? ["one"] : ["one", "two"])
  expect(Date.now() - started).toBeLessThan(800)
})
