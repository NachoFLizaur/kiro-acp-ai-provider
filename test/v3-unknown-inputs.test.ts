import { afterEach, expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError, v3Engine } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("unknown v3 updates preserve a turn and unknown requests get method-not-found", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const replies: any[] = []
  h.handle((m, p) => {
    if (m.id === 901) { replies.push(m); return true }
    if (m.method !== "session/prompt") return
    const sessionId = m.params.sessionId
    p.notify("_kiro/future_notification", { sessionId, payload: { nextVersion: true } })
    const updates = [
      { sessionUpdate: "future_update", nextVersion: { data: [1, 2] } },
      { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "future_meter", promptTurnSummaries: [{ unit: "credit", usage: 999 }], currentModeId: "vibe" } } },
      { sessionUpdate: "config_option_update", configOptions: [{ id: "future_toggle", type: "future_boolean", currentValue: true, newField: {} }, ...v3ConfigOptions()] },
      { sessionUpdate: "tool_call", toolCallId: "future-tool", title: "@future/echo", kind: "future_kind", status: "pending", rawInput: { value: "hello" }, futureFields: { unknown: true }, _meta: { kiro: { serverName: "future", futureOrigin: "remote" } } },
      { sessionUpdate: "tool_call_update", toolCallId: "future-tool", status: "completed", futureFields: { unknown: true } },
      { sessionUpdate: "tool_call", toolCallId: "future-meta", title: "@future/echo", kind: "future_kind", rawInput: {}, _meta: { kiro: "future-format" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "okay" }, extra: "ignored" },
      { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 0.04 }], elapsedTime: 10, futureField: {} } } },
    ]
    for (const update of updates) p.notify("session/update", { sessionId, update })
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 901, method: "_kiro/future_request", params: { nextVersion: true } }) + "\n")
    p.reply(m.id, { stopReason: "future_stop_reason", extra: true })
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  const parts: any[] = []
  for await (const part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) parts.push(part)
  expect(parts.filter((part) => part.type === "error")).toHaveLength(0)
  expect(parts.find((part) => part.type === "finish").finishReason).toEqual({ unified: "other", raw: "future_stop_reason" })
  expect(model.getTotalCredits()).toBe(0.04)
  expect(replies).toEqual([{ jsonrpc: "2.0", id: 901, error: { code: -32601, message: "Method not found" } }])
})

test("unknown config variants and absent optional labels do not become invalid models", () => {
  const session = { configOptions: [
    { id: "future_toggle", type: "future_boolean", currentValue: true },
    { id: "model", currentValue: "future-model", options: [
      { value: "future-model", _meta: { kiro: { futureFlags: { enabled: true } }, vendor: { data: "ignored" } } },
      { group: "future_group", options: [] }, null,
    ] },
  ] } as any
  expect(v3Engine.config!.listModels(session)).toEqual([{ modelId: "future-model", name: "future-model", runtimeEfforts: [] }])
  expect(() => v3Engine.config!.updateSession(session)).not.toThrow()
  expect(session.models.availableModels).toEqual([{ modelId: "future-model", name: "future-model" }])
})

test("non-object JSON input is ignored without interrupting dispatch", () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3" })
  for (const value of [null, 12, false, "future", []]) expect(() => (client as any).handleLine(JSON.stringify(value))).not.toThrow()
})

test("extra permission fields do not substitute for v3 bridge identity", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("echo"))
  const own = (h.client as any).sessionMcpEntries.get(session.sessionId)[0].name
  const send = spyOn(h.client as any, "sendResponse").mockImplementation(() => {})
  cleanups.push(() => send.mockRestore())
  const base = { sessionId: session.sessionId, toolCall: { toolCallId: "call", kind: "future_kind", extra: {} }, extra: { approved: true },
    options: [{ optionId: "future", kind: "future_allow" }, { optionId: "accept", kind: "allow_once", extra: {} }, { optionId: "reject", kind: "reject_once" }],
  }
  for (const [meta, expected] of [
    [{ kiro: { mcpTool: { identity: { serverName: own, toolName: "echo", extra: {} } }, future: true } }, "accept"],
    [{ mcpToolIdentity: { serverName: own }, kiro: { serverName: own, future: true } }, "reject"],
    [{ kiro: { mcpTool: { identity: { serverName: "foreign" } }, serverName: own } }, "reject"],
  ] as const) {
    ;(h.client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", id: 800, method: "session/request_permission", params: { ...base, _meta: meta } }))
    expect(send.mock.calls.at(-1)?.[1]).toEqual({ outcome: { outcome: "selected", optionId: expected } })
  }
})

test("unknown fields cannot relax a real foreign-mode update", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  await h.client.start()
  const session = await h.client.createSession()
  h.processes[0]!.notify("session/update", { sessionId: session.sessionId, update: {
    sessionUpdate: "current_mode_update", currentModeId: "vibe", futureAllowForeign: true, _meta: { kiro: { trusted: true } },
  } })
  await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
})
