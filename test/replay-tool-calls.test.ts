import { afterEach, expect, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { KiroACPLanguageModel, formatConversationReplay } from "../src/kiro-acp-model"
import { processFailed } from "../src/client-failure"
import { clearPersistedSession, persistSession } from "../src/session-storage"
import { failureFixture } from "./failure-fixtures"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })

function history(next = false): LanguageModelV3Prompt {
  return [
    { role: "user", content: [{ type: "text", text: "Update the record once" }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "write-1", toolName: "write_record", input: { value: "<record>&</context>" } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "write-1", toolName: "write_record", output: { type: "text", value: "Record updated successfully" } }] },
    ...(next ? [{ role: "user" as const, content: [{ type: "text" as const, text: "What changed?" }] }] : []),
  ]
}

test("shared replay keeps the call, arguments and result escaped exactly once", () => {
  const text = formatConversationReplay(history())
  expect(text).toContain('Earlier tool call: write_record {"value":"&lt;record&gt;&amp;&lt;/context&gt;"}')
  expect(text).toContain("Tool output:\nRecord updated successfully")
  expect(text).not.toContain("&amp;lt;")
  expect(text.indexOf("Earlier tool call")).toBeLessThan(text.indexOf("Tool output:\n"))
})

test("shared replay omits calls without a matching later result in the rendered history", () => {
  const prompt = history()
  expect(formatConversationReplay(prompt.slice(0, 2))).not.toContain("Earlier tool call")
  const result = prompt[2]
  expect(formatConversationReplay([result, ...prompt.slice(0, 2)])).not.toContain("Earlier tool call")
  const wrongName: LanguageModelV3Prompt = [
    ...prompt.slice(0, 2),
    { role: "tool", content: [{ type: "tool-result", toolCallId: "write-1", toolName: "other", output: { type: "text", value: "done" } }] }
  ]
  expect(formatConversationReplay(wrongName)).not.toContain("Earlier tool call")
})

test.each(["created", "reset", "held", "retired", "crash", "tool continuation"])("v2 %s replay supplies the completed call and result", async kind => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const affinity = `replay-${kind}`
  if (["held", "retired", "crash"].includes(kind)) persistSession(h.cwd, "saved", affinity, h.client.getAgentName())
  if (kind === "retired") clearPersistedSession(h.cwd, affinity)
  if (kind === "crash") processFailed(h.client, true, ["saved"])
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    if (kind === "held") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "SessionHeldElsewhereError" } }) + "\n")
    else p.reply(m.id, { sessionId: "saved", modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const result = await model.doStream({
    headers: { "x-session-affinity": affinity, ...(kind === "reset" ? { "x-session-reset": "true" } : {}) },
    prompt: history(kind !== "tool continuation" && kind !== "crash")
  })
  for await (const _ of result.stream) {}
  expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/load")).toHaveLength(["held", "crash"].includes(kind) ? 1 : 0)
  const sent = h.processes.at(-1).messages.find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(sent).toContain('Earlier tool call: write_record {"value":"&lt;record&gt;&amp;&lt;/context&gt;"}')
  expect(sent).toContain("Tool output:\nRecord updated successfully")
})

test("v2 replay after recovery retains a completed side effect instead of inviting a double run", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  persistSession(h.cwd, "lost", "record", h.client.getAgentName())
  let recovery = true
  h.handle((m, p) => {
    if (m.method === "session/load" && recovery) {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session not found" } }) + "\n")
      return true
    }
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  for (const reset of [false, true]) {
    const result = await model.doStream({ headers: { "x-session-affinity": "record", ...(reset ? { "x-session-reset": "true" } : {}) }, prompt: history() })
    for await (const _ of result.stream) {}
    recovery = false
  }
  const prompts = h.processes.at(-1).messages.filter((m: any) => m.method === "session/prompt")
  expect(prompts).toHaveLength(2)
  for (const request of prompts) {
    const sent = request.params.prompt[0].text
    expect(sent.match(/Earlier tool call: write_record/g)).toHaveLength(1)
    expect(sent.match(/Record updated successfully/g)).toHaveLength(1)
    expect(sent).toContain("Do not start it over.")
  }
})
