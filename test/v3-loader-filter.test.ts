import { expect, test } from "bun:test"
import { v3Engine } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

test("loader filtering is structural and cannot hide an identified host call", () => {
  const loader = { sessionUpdate: "tool_call", rawInput: { id: "tool::bridge::echo" }, _meta: { kiro: { toolOrigin: "default" } } }
  expect(v3Engine.isInternalToolCall?.(loader)).toBe(true)
  for (const changed of [
    { ...loader, sessionUpdate: "agent_message_chunk" },
    { ...loader, rawInput: { id: "tool::bridge::echo", value: "host argument" } },
    { ...loader, rawInput: { id: "other" } },
    { ...loader, _meta: { kiro: { serverName: "bridge" } } },
    { ...loader, _meta: { kiro: { mcpTool: { identity: { serverName: "bridge" } } } } },
    { ...loader, _meta: { mcpToolIdentity: { serverName: "bridge" } } },
  ]) expect(v3Engine.isInternalToolCall?.(changed)).toBe(false)
})

test("a loader update is filtered while the owned host call still reaches the callback", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("filter"))
    const own = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)[0].name
    const updates: unknown[] = []
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      p.notify("session/update", { sessionId: session.sessionId, update: {
        sessionUpdate: "tool_call", rawInput: { id: `tool::${own}::echo` }, _meta: { kiro: { toolOrigin: "default" } },
      } })
      p.notify("session/update", { sessionId: session.sessionId, update: {
        sessionUpdate: "tool_call", rawInput: { id: `tool::${own}::echo` }, _meta: { kiro: { serverName: own } },
      } })
      p.reply(m.id, { stopReason: "end_turn" })
      return true
    })
    await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate: update => updates.push(update) })
    expect(updates).toHaveLength(1)
    expect((updates[0] as any)._meta.kiro.serverName).toBe(own)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
  } finally { await h.dispose() }
})
