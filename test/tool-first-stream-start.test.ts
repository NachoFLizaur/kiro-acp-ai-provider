import { afterEach, expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test("tool-first output starts the stream exactly once", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  await h.client.start()
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  cleanup.push(() => { pending.mockRestore(); ready.mockRestore() })
  h.handle((m) => { if (m.method !== "session/prompt") return; h.client.getLaneRouter()!.route({ callId: "call", toolName: "echo", args: {} }); return true })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const parts: any[] = []
  for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "echo" }] }] })).stream) parts.push(part)
  expect(parts[0].type).toBe("stream-start")
  expect(parts.filter((part) => part.type === "stream-start")).toHaveLength(1)
})
