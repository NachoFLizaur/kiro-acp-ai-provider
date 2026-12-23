import { expect, test } from "bun:test"
import { lostTurnFixture } from "./v3-lost-turn-fixture"
import { V3_SESSION_CAUSES } from "../src/acp-errors"
import { loadPersistedSession } from "../src/session-storage"

test("mode invalidation while host work runs replays the retained call/result instead of an empty finish", async () => {
  const h = await lostTurnFixture()
  try {
    expect(h.first.some(part => part.type === "tool-call")).toBe(true)
    h.processes[0]!.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    expect((await h.held() as any).code).toBe("TOOL_CANCELLED")
    await new Promise<void>(resolve => setImmediate(resolve))
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "text-delta" && part.delta.includes("recovered"))).toBe(true)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(result.request?.body).toContain("HOST_RESULT")
    expect(result.request?.body).toContain("zebra42")
    expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1).params.sessionId).not.toBe(h.previous)
  } finally { await h.dispose() }
})

for (const cause of Object.keys(V3_SESSION_CAUSES)) test(`a waiting turn survives session invalidation: ${cause}`, async () => {
  const h = await lostTurnFixture()
  try {
    Reflect.get(h.client, "invalidateSession").call(h.client, h.previous, cause)
    await h.held()
    await new Promise<void>(resolve => setImmediate(resolve))
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "text-delta")).toBe(true)
    expect(result.request?.body).toContain("HOST_RESULT")
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(loadPersistedSession(h.cwd, "lost-conversation")?.kiroSessionId).not.toBe(h.previous)
  } finally { await h.dispose() }
})

test("a crashed process keeps the tool turn and replays bounded history after restart", async () => {
  const h = await lostTurnFixture()
  try {
    h.history.unshift(...Array.from({ length: 200 }, (_, index) => [
      { role: "user", content: [{ type: "text", text: `${index} ${"x".repeat(500)}` }] },
      { role: "assistant", content: [{ type: "text", text: "y".repeat(500) }] },
    ]).flat())
    h.processes[0]!.exit(1)
    await h.held()
    await new Promise<void>(resolve => setImmediate(resolve))
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(h.processes).toHaveLength(2)
    expect(result.request?.body).toContain("[Earlier conversation truncated.]")
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(result.request?.body).toContain("HOST_RESULT")
    expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
  } finally { await h.dispose() }
})

test("anonymous healthy settlement reuses its exact session without a saved affinity", async () => {
  const h = await lostTurnFixture({})
  try {
    h.client.getIPCServer()!.cancelToolCall("host-call")
    await h.held()
    h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    const before = h.processes[0]!.messages.length
    const result = await h.model.doStream({ tools: h.tools, prompt: h.history })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    const messages = h.processes[0]!.messages.slice(before)
    expect(messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)).toEqual([h.previous])
    expect(messages.some(m => m.method === "session/new")).toBe(false)
    expect(messages.filter(m => m.method === "session/close").map(m => m.params.sessionId)).toEqual([h.previous])
    expect(result.request?.body).not.toContain("<context>")
  } finally { await h.dispose() }
})

test("native completion before host settlement also follows the healthy same-session path", async () => {
  const h = await lostTurnFixture()
  try {
    h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(h.client.getIPCServer()!.hasPendingCall("host-call")).toBe(true)
    const before = h.processes[0]!.messages.length
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(await h.held()).toEqual({ status: "success", result: "HOST_RESULT" })
    expect(result.request?.body).toContain("HOST_RESULT")
    const messages = h.processes[0]!.messages.slice(before)
    expect(messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)).toEqual([h.previous])
    expect(messages.some(m => m.method === "session/new" || m.method === "session/close")).toBe(false)
    expect(result.request?.body).not.toContain("<context>")
  } finally { await h.dispose() }
})

for (const failure of ["held", "missing"]) test(`a ${failure} prompt failure during host execution retains the waiting result for recovery`, async () => {
  const h = await lostTurnFixture()
  try {
    h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: h.promptId, error: { code: -32000, message: failure === "held" ? "Held elsewhere" : `Session '${h.previous}' not found`,
      data: { errorType: failure === "held" ? "SessionHeldElsewhereError" : "SessionNotFoundError" },
    } }) + "\n")
    expect((await h.held() as any).code).toBe("TOOL_CANCELLED")
    await new Promise<void>(resolve => setImmediate(resolve))
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(result.request?.body).toContain("HOST_RESULT")
  } finally { await h.dispose() }
})

test("a healthy settled timeout drops the turn and prompts the same session without replay or close", async () => {
  const h = await lostTurnFixture()
  try {
    h.client.getIPCServer()!.cancelToolCall("host-call")
    await h.held()
    h.processes[0]!.reply(h.promptId, { stopReason: "end_turn" })
    await new Promise<void>(resolve => setImmediate(resolve))
    const before = h.processes[0]!.messages.length
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })
    const parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "text-delta")).toBe(true)
    const messages = h.processes[0]!.messages.slice(before)
    expect(messages.filter(m => m.method === "session/prompt").map(m => m.params.sessionId)).toEqual([h.previous])
    expect(messages.some(m => m.method === "session/new" || m.method === "session/load" || m.method === "session/close")).toBe(false)
    expect(result.request?.body).not.toContain("<context>")
    expect(result.request?.body).not.toContain("HOST_RESULT")
  } finally { await h.dispose() }
})
