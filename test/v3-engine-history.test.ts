import { afterEach, expect, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness(options = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("v3 compaction waits for its response and invalidates instructions on summarization", async () => {
  const h = harness()
  let compactId = -1
  h.handle((m) => {
    if (m.method === "_kiro/session/compact") { compactId = m.id; return true }
  })
  await h.client.start()
  const session = await h.client.createSession()
  const token = h.client.openInstructionDelivery(session.sessionId, "instructions")
  expect(h.client.acknowledgeInstructionDelivery(token, "end_turn")).toBe(true)
  expect(h.client.needsInstructions(session.sessionId, "instructions")).toBe(false)
  let settled = false
  const pending = h.client.executeCommand(session.sessionId, "compact").then((result) => { settled = true; return result })
  await Promise.resolve()
  expect(settled).toBe(false)
  const proc = h.processes[0]!
  proc.notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
    kind: "summarization_completed", summary: "Earlier context", executionId: "execution",
  } } } })
  expect(h.client.needsInstructions(session.sessionId, "instructions")).toBe(true)
  expect(settled).toBe(false)
  proc.reply(compactId, { success: true })
  expect(await pending).toEqual({ success: true, message: "" })
  expect(proc.messages.find((m) => m.method === "_kiro/session/compact").params).toEqual({ sessionId: session.sessionId })
  expect(proc.messages.some((m) => m.method === "_kiro.dev/commands/execute")).toBe(false)
})

test("v3 clear creates a restricted new session and returns its id", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method === "initialize") { p.reply(m.id, { agentCapabilities: { sessionCapabilities: { close: {} } } }); return true }
    if (m.method === "session/close") { p.reply(m.id, {}); return true }
  })
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("echo")
  writeFileSync(path, JSON.stringify({ tools: [] }))
  const session = await h.client.createSessionWithToolsPath(path)
  const token = h.client.openInstructionDelivery(session.sessionId, "instructions")
  h.client.acknowledgeInstructionDelivery(token, "end_turn")
  const result = await h.client.executeCommand(session.sessionId, "clear")
  expect(result.success).toBe(true)
  expect(result.data?.sessionId).not.toBe(session.sessionId)
  const requests = h.processes[0]!.messages.filter((m) => m.method === "session/new")
  expect(requests).toHaveLength(2)
  expect(requests[1]!.params._meta).toEqual(requests[0]!.params._meta)
  expect(requests[1]!.params.mcpServers[0].name).not.toBe(requests[0]!.params.mcpServers[0].name)
  expect(existsSync(path)).toBe(false)
  expect(h.processes[0]!.messages.find(m => m.method === "session/close")?.params.sessionId).toBe(session.sessionId)
  expect(h.client.getResidentSession(session.sessionId)).toBeUndefined()
  expect(h.client.needsInstructions(session.sessionId, "instructions")).toBe(true)
  expect(h.client.needsInstructions(result.data?.sessionId as string, "instructions")).toBe(true)
  expect(h.processes[0]!.messages.some((m) => m.method === "_kiro.dev/commands/execute")).toBe(false)
})

test("v3 reset skips saved and configured loads and replays into a new session", async () => {
  const h = harness()
  persistSession(h.cwd, "saved", "reset")
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, sessionId: "configured", stall: { afterMs: 0 } })
  const result = await model.doStream({ headers: { "x-session-affinity": "reset", "x-session-reset": "true" }, prompt: [
    { role: "user", content: [{ type: "text", text: "Earlier question" }] },
    { role: "assistant", content: [{ type: "text", text: "Earlier answer" }] },
    { role: "user", content: [{ type: "text", text: "New question" }] },
  ] })
  await collect(result.stream)
  const requests = h.processes[0]!.messages
  expect(requests.map((m) => m.method)).toEqual(["initialize", "session/new", "session/prompt"])
  expect(requests.at(-1)!.params.prompt[0].text).toContain("User: Earlier question")
  expect(requests.at(-1)!.params.prompt[0].text).toContain("Assistant: Earlier answer")
  expect(loadPersistedSession(h.cwd, "reset")?.kiroSessionId).toBe(requests.at(-1)!.params.sessionId)
})

test("v2 compact and clear retain the command protocol", async () => {
  const { ACPClient } = await import("../src/acp-client")
  const client = new ACPClient({ cwd: process.cwd() })
  const sent: unknown[][] = []
  ;(client as any).sendRequest = async (...args: unknown[]) => { sent.push(args); return { success: true, message: "done" } }
  for (const command of ["compact", "clear"]) expect(await client.executeCommand("session", command)).toEqual({ success: true, message: "done" })
  expect(sent).toEqual(["compact", "clear"].map((command) => ["_kiro.dev/commands/execute", { sessionId: "session", command: { command, args: {} } }]))
})
