import { afterEach, expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroACPError, KIRO_BRIDGE_REASON } from "../src/index"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { failureFixture } from "./v3-failure-fixtures"
const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test("a failed own bridge replays the continuation on a fresh session", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose()); await h.client.start()
  const pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true); cleanup.push(() => { pending.mockRestore(); ready.mockRestore() })
  let count = 0; let promptId = -1
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || ++count !== 1) return
    promptId = m.id
    h.client.getLaneRouter()!.route({ callId: "broken", toolName: "echo", args: {} })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const headers = { "x-session-affinity": "bridge", "x-opencode-session-id": "host" }
  const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  const initial: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "hello" }] }]
  for await (const _part of (await model.doStream({ headers, tools, prompt: initial })).stream) {}
  const name = (h.client as any).sessionMcpEntries.get("session-1")[0].name
  h.processes[0].notify("_kiro/mcp/status", { sessionId: "session-1", servers: [{ name, status: "failed" }] })
  await new Promise<void>((resolve) => setImmediate(resolve))
  initial.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "broken", toolName: "echo", input: {} }] }, { role: "tool", content: [{ type: "tool-result", toolCallId: "broken", toolName: "echo", output: { type: "text", value: "host result" } }] })
  const parts: LanguageModelV3StreamPart[] = []
  const resumed = await model.doStream({ headers, tools, prompt: initial })
  h.processes[0].reply(promptId, { stopReason: "end_turn" })
  for await (const part of resumed.stream) parts.push(part)
  expect(parts.some((part) => part.type === "error")).toBe(false)
  const recovery = h.processes[0].messages.filter((m: any) => m.method === "session/prompt").at(-1)
  expect(recovery.params.sessionId).not.toBe("session-1")
  expect(JSON.stringify(recovery.params.prompt)).toContain("host result")
  for await (const _part of (await model.doStream({ headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "next" }] }] })).stream) {}
  const prompts = h.processes[0].messages.filter((m: any) => m.method === "session/prompt")
  expect(prompts.at(-1).params.sessionId).not.toBe("session-1")
  expect((h.client as any).sessionMcpEntries.get(prompts.at(-1).params.sessionId)[0].name).not.toBe(name)
})

test("an explicitly cancelled IPC request does not fail or replace its session", async () => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("disconnect")
  const session = await h.client.createSessionWithToolsPath(path)
  const server = h.client.getIPCServer()!
  let announce!: () => void
  const admitted = new Promise<void>((resolve) => { announce = resolve })
  server.getLaneRouter().register(session.sessionId, () => announce(), path, "generation")
  const abort = new AbortController()
  const request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", signal: abort.signal,
    headers: { Authorization: `Bearer ${server.getSecret()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ callId: "disconnected", toolName: "echo", args: {}, laneId: path, laneGeneration: "generation" }),
  }).catch(() => undefined)
  await admitted
  let settled = false
  const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).then(value => { settled = true; return value }, error => { settled = true; throw error })
  await fetch(`http://127.0.0.1:${server.getPort()}/tool/cancel`, { method: "POST", headers: { Authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify({ callId: "disconnected", reason: "mcp-cancelled" }) })
  abort.abort(); await request
  await Bun.sleep(20)
  expect(settled).toBe(false)
  const promptId = h.processes[0].messages.find((m: { method: string }) => m.method === "session/prompt").id
  h.processes[0].reply(promptId, { stopReason: "end_turn" })
  await expect(pending).resolves.toEqual({ stopReason: "end_turn" })
  expect(h.client.getResidentSession(session.sessionId)?.sessionId).toBe(session.sessionId)
  expect(h.client.getSessionToolsFilePath(session.sessionId)).toBe(path)
})
