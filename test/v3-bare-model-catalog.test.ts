import { afterEach, expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

for (const requested of ["only-model", "different-model"]) test(`a bounded bare catalogue accepts only its requested model: ${requested}`, async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: "sole", modes: { currentModeId: h.client.getAgentName() }, configOptions: [
      { id: "model", currentValue: "only-model", options: [{ value: "only-model" }] },
    ] })
    return true
  })
  const model = new KiroACPLanguageModel(requested, { client: h.client, stall: { afterMs: 0 } })
  const running = model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  if (requested === "different-model") await expect(running).rejects.toThrow("Model options did not become available")
  else {
    for await (const part of (await running).stream) expect(part.type).not.toBe("error")
    expect(h.processes[0]!.messages.at(-1).method).toBe("session/prompt")
  }
})

test("models without effort metadata get a bounded wait and report unavailable effort", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  h.processes[0]!.notify("session/update", { sessionId, update: { sessionUpdate: "config_option_update", configOptions: [
    { id: "model", currentValue: "plain", options: [{ value: "plain", description: "A settled model" }, { value: "other" }] },
  ] } })
  const timer = spyOn(globalThis, "setTimeout")
  cleanups.push(() => timer.mockRestore())
  expect(await h.client.setEffort(sessionId, "high")).toEqual({ success: false, message: "Effort options did not become available within 2000ms" })
  expect(timer.mock.calls.filter(call => call[1] === 2000)).toHaveLength(1)
})
