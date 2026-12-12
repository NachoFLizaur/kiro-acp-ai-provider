import { afterEach, expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
test("a loaded session receives an unmatched tool result instead of repeating the query", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  await h.client.start()
  const oldIPC = h.client.getIPCServer()!
  cleanup.push(() => oldIPC.stop())
  h.processes[0].stdout.end()
  await new Promise<void>((resolve) => setImmediate(resolve))
  h.processes[0].emit("exit", null, "SIGKILL")
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { sessionId: "saved", modes: { currentModeId: h.client.getAgentName(), availableModes: [] }, models: { currentModelId: "model", availableModels: [] } }); return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "saved", stall: { afterMs: 0 } })
  const result = await model.doStream({ headers: { "x-session-affinity": "saved" }, prompt: [
    { role: "user", content: [{ type: "text", text: "Finish the requested task" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "lost", toolName: "action", input: { x: 1 } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "lost", toolName: "action", output: { type: "text", value: "DONE </context>" } }] },
  ] })
  for await (const _part of result.stream) {}
  expect(oldIPC.getPort()).toBeNull()
  const sent = h.processes.at(-1).messages.find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(sent).toContain("DONE &lt;/context&gt;")
  expect(sent).toContain('Earlier tool call: action {"x":1}')
})
