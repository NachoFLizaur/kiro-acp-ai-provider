import { expect, test } from "bun:test"
import { lostTurnFixture } from "./v3-lost-turn-fixture"
import { readFileSync } from "node:fs"
import { TurnRegistry } from "../src/turn-registry"

for (const injected of [false, true]) for (const partial of [false, true]) test(`steering loss preserves the current query, injected=${injected}, partial=${partial}`, async () => {
  const h = await lostTurnFixture()
  h.history.push({ role: "user", content: [{ type: "text", text: "new steering request" }] })
  h.handle((m, p) => {
    if (m.method === "_session/steer") {
      if (injected)
        p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_injected", content: "new steering request" } } } })
      if (partial) p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial steering answer" } } })
      p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.reply(m.id, { queued: true }); return true
    }
    if (m.method === "session/prompt") {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "steering recovered" } } })
      p.reply(m.id, { stopReason: "end_turn" }); return true
    }
  })
  try {
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history }), parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(parts.some(part => part.type === "text-delta" && part.delta === "steering recovered")).toBe(true)
    const prompt = h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1)
    expect(prompt.params.sessionId).not.toBe(h.previous)
    expect(prompt.params.prompt[0].text).toContain("Earlier tool call: echo")
    expect(prompt.params.prompt[0].text).toContain("HOST_RESULT")
    expect(prompt.params.prompt[0].text).toContain("new steering request")
    if (!partial) expect(prompt.params.prompt[0].text).toEndWith("new steering request")
    else expect(prompt.params.prompt[0].text).toContain("partial steering answer")
    expect(parts.filter(part => part.type === "stream-start")).toHaveLength(1)
    const ids = parts.filter(part => part.type === "text-start").map(part => part.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(prompt.params.prompt[0].text.length).toBeLessThanOrEqual(40000)
  } finally { await h.dispose() }
})

test("a healthy image follow-up advances its bridge generation and can admit another host call", async () => {
  const h = await lostTurnFixture()
  let held: Promise<Response> | undefined
  h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] }
  h.handle((m, p) => {
    if (m.method === "session/cancel") { p.reply(h.promptId, { stopReason: "cancelled" }); return true }
    if (m.method !== "session/prompt") return
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0], path = binding.args[binding.args.indexOf("--tools") + 1]
    const file = JSON.parse(readFileSync(path, "utf8")), ipc = h.client.getIPCServer()!
    p.notify("session/update", {
      sessionId: m.params.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "image-tool", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "image-call", toolName: "echo", laneId: path, laneGeneration: file.laneGeneration })
    })
    return true
  })
  try {
    const parts: any[] = []
    for await (const part of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) parts.push(part)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(parts.some(part => part.type === "tool-call" && part.toolCallId === "image-call")).toBe(true)
    expect(h.client.getIPCServer()!.hasPendingCall("image-call")).toBe(true)
  } finally { await h.dispose(); await held?.catch(() => {}) }
})

for (const keyed of [false, true]) test(`steering replacement cancellation keeps the error-only shape, keyed=${keyed}`, async () => {
  const h = await lostTurnFixture(keyed ? { "x-session-affinity": "conversation" } : {}), abort = new AbortController()
  h.history.push({ role: "user", content: [{ type: "text", text: "new steering request" }] })
  h.handle((m, p) => {
    if (m.method === "_session/steer") {
      p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      p.reply(m.id, { queued: true }); return true
    }
    if (m.method === "session/new") abort.abort()
  })
  try {
    const parts: any[] = []
    for await (const part of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history, abortSignal: abort.signal })).stream) parts.push(part)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(parts[0].error.message).toBe("Request was cancelled by user")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally { await h.dispose() }
})

test("a completed image handoff releases both its old and follow-up turn registrations", async () => {
  const turns = new TurnRegistry(), h = await lostTurnFixture(undefined, turns)
  h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] }
  h.handle((m, p) => {
    if (m.method === "session/cancel") { p.reply(h.promptId, { stopReason: "cancelled" }); return true }
    if (m.method === "session/prompt") { p.reply(m.id, { stopReason: "end_turn" }); return true }
  })
  try {
    for await (const part of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) expect(part.type).not.toBe("error")
    expect(turns.cancel({ sessionId: "host" })).toBe(false)
  } finally { await h.dispose() }
})

for (const failure of ["during-abort", "follow-up", "follow-up-partial"]) test(`image handoff recovers ${failure} with image bytes and bounded paired replay`, async () => {
  const h = await lostTurnFixture()
  h.history.at(-1).content[0].output = { type: "content", value: [{ type: "text", text: "image result" }, { type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }] }
  h.handle((m, p) => {
    if (m.method === "session/cancel") {
      if (failure === "during-abort") p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      else p.reply(h.promptId, { stopReason: "cancelled" })
      return true
    }
    if (m.method === "session/prompt") {
      if (failure.startsWith("follow-up") && m.params.sessionId === h.previous) {
        if (failure === "follow-up-partial") p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial image answer" } } })
        p.notify("session/update", { sessionId: h.previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      } else {
        p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "image recovered" } } })
        p.reply(m.id, { stopReason: "end_turn" })
      }
      return true
    }
  })
  try {
    const result = await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history }), parts: any[] = []
    for await (const part of result.stream) parts.push(part)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(parts.some(part => part.type === "text-delta" && part.delta === "image recovered")).toBe(true)
    const prompt = h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1)
    expect(prompt.params.sessionId).not.toBe(h.previous)
    expect(prompt.params.prompt[0].text).toContain("Earlier tool call: echo")
    expect(prompt.params.prompt[0].text).toContain("image result")
    expect(prompt.params.prompt).toContainEqual({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" })
    if (failure === "follow-up-partial") expect(prompt.params.prompt[0].text).toContain("partial image answer")
  } finally { await h.dispose() }
})
