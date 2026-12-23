import { afterEach, expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { persistSession } from "../src/session-storage"
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
test.each([true, false])("crash replay includes only missing history when session load succeeds: %s", async (loaded) => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  await h.client.start()
  h.handle(m => m.method === "session/prompt")
  const interrupted = h.client.prompt({ sessionId: "saved", prompt: [], onUpdate() {} }).catch(error => error)
  const oldIPC = h.client.getIPCServer()!
  cleanup.push(() => oldIPC.stop())
  h.processes[0].stdout.end()
  await new Promise<void>((resolve) => setImmediate(resolve))
  h.processes[0].emit("exit", null, "SIGKILL")
  expect(await interrupted).toBeInstanceOf(Error)
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    if (!loaded) {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session not found" } }) + "\n")
      return true
    }
    p.reply(m.id, { sessionId: "saved", modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } }); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  persistSession(h.cwd, "saved", "saved", h.client.getAgentName())
  const result = await model.doStream({ headers: { "x-session-affinity": "saved" }, prompt: [
    { role: "system", content: "Current system instructions" },
    { role: "user", content: [{ type: "text", text: "An earlier completed query" }] },
    { role: "assistant", content: [{ type: "text", text: "An earlier completed answer" }] },
    { role: "user", content: [{ type: "text", text: "Finish the requested task" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "lost", toolName: "action", input: { x: 1 } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "lost", toolName: "action", output: { type: "text", value: "DONE </context>" } }] },
  ] })
  for await (const _part of result.stream) {}
  expect(oldIPC.getPort()).toBeNull()
  const sent = h.processes.at(-1).messages.find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(sent).toContain("DONE &lt;/context&gt;")
  expect(sent).toContain('Earlier tool call: action {"x":1}')
  expect(sent).toContain("Current system instructions")
  expect(sent).toContain("Finish the requested task")
  expect(sent.includes("An earlier completed query")).toBe(!loaded)
  expect(sent.includes("An earlier completed answer")).toBe(!loaded)
})

test("each interrupted conversation replays its result after a shared client restarts", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  await h.client.start()
  h.handle(m => m.method === "session/prompt")
  const interrupted = ["saved-A", "saved-B"].map(sessionId => h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error))
  h.processes[0].stdout.end()
  await new Promise<void>(resolve => setImmediate(resolve))
  h.processes[0].emit("exit", null, "SIGKILL")
  expect((await Promise.all(interrupted)).every(error => error instanceof Error)).toBe(true)
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
    return true
  })
  for (const id of ["A", "B"]) {
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: `saved-${id}`, stall: { afterMs: 0 } })
    const result = await model.doStream({ headers: { "x-session-affinity": id }, prompt: [
      { role: "user", content: [{ type: "text", text: `query ${id}` }] },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: `lost-${id}`, toolName: "action", input: { id } }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: `lost-${id}`, toolName: "action", output: { type: "text", value: `completed ${id}` } }] },
    ] })
    for await (const _part of result.stream) {}
    const sent = h.processes.at(-1).messages.filter((m: any) => m.method === "session/prompt").at(-1).params.prompt[0].text
    expect(sent).toContain(`completed ${id}`)
    expect(sent).toContain(`Earlier tool call: action {"id":"${id}"}`)
  }
  expect(h.processes).toHaveLength(2)
  const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved-A", stall: { afterMs: 0 } })
  const result = await model.doStream({ headers: { "x-session-affinity": "A" }, prompt: [
    { role: "user", content: [{ type: "text", text: "next query" }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "unknown", toolName: "action", output: { type: "text", value: "not interrupted" } }] },
  ] })
  for await (const _part of result.stream) {}
  const sent = h.processes.at(-1).messages.filter((m: any) => m.method === "session/prompt").at(-1).params.prompt[0].text
  expect(sent).not.toContain("not interrupted")
})
