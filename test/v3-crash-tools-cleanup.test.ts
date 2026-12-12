import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test("rewritten tools files remain tracked across a v3 crash restart", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanup.push(() => ready.mockRestore())
  h.handle((m, p) => { if (m.method !== "session/load") return; p.reply(m.id, { modes: { currentModeId: h.client.getAgentName(), availableModes: [] }, configOptions: [{ id: "model", currentValue: "model", options: [] }] }); return true })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const send = async () => { for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "crash" }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {} }
  await send(); const first = h.client.getSessionToolsFilePath("session-1")!
  h.processes[0].stdout.end(); await new Promise<void>((resolve) => setImmediate(resolve)); h.processes[0].emit("exit", null, "SIGKILL")
  await send(); const second = h.client.getSessionToolsFilePath("session-1")!
  expect(second).not.toBe(first); expect(existsSync(first)).toBe(false)
  await h.client.stop(); expect(existsSync(second)).toBe(false)
})
