import { afterEach, expect, mock, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { ACPClient, type SessionUpdate } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getQuota } from "../src/kiro-quota"
import { v3Engine } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness(options = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}
function dispatch(client: ACPClient, method: string, params: unknown) {
  ;(client as any).handleLine(JSON.stringify({ jsonrpc: "2.0", method, params }))
}
function info(client: ACPClient, sessionId: string, kiro: Record<string, unknown>) {
  dispatch(client, "session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro } } })
}
function completion(usage = 0.014222754228855721, elapsedTime = 3721) {
  return { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", unitPlural: "credits", usage, usedTools: ["load_resource", "tool_call"] }],
    elapsedTime, status: "success", executionId: "execution", turnId: "execution", requestIds: ["request"],
  }
}
function tags(server: string, name = "echo") {
  return [{ source: "mcp", tag: `@${server}/${name}`, description: "Echo the given text back." }]
}
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test("v3 readiness uses per-session tag objects, not process-wide status", async () => {
  const h = harness()
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("echo")
  const a = await h.client.createSessionWithToolsPath(path)
  const b = await h.client.createSessionWithToolsPath(path)
  const entry = (h.client as any).sessionMcpEntries.get(a.sessionId)[0]
  let settled = false
  const ready = h.client.waitForSessionTools(a.sessionId, path, ["echo"], 1000).then((value) => { settled = true; return value })
  dispatch(h.client, "_kiro/mcp/status", { servers: { [entry.name]: { status: "connected" } } })
  dispatch(h.client, "_kiro.dev/commands/available", { sessionId: a.sessionId, tools: [{ name: "echo", source: `mcp:${entry.name}` }] })
  dispatch(h.client, "_kiro/tools/didChange", { sessionId: b.sessionId, tags: tags(entry.name) })
  await Promise.resolve()
  expect(settled).toBe(false)
  dispatch(h.client, "_kiro/tools/didChange", { sessionId: a.sessionId, tags: tags("foreign") })
  await Promise.resolve()
  expect(settled).toBe(false)
  dispatch(h.client, "_kiro/tools/didChange", { sessionId: a.sessionId, tags: tags(entry.name) })
  expect(await ready).toBe(true)
  expect(await h.client.waitForSessionTools(a.sessionId, path, ["echo"], 0)).toBe(true)
  expect(await h.client.waitForToolsReady({ sessionId: a.sessionId, expectedTools: ["echo"], timeoutMs: 0 })).toEqual([
    { name: "echo", source: `mcp:${entry.name}`, description: "Echo the given text back." },
  ])
  expect(await h.client.waitForToolsReady()).toEqual([])
})

test("v3 waitForToolsReady ignores another session and accepts an empty scoped catalogue", async () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3" })
  cleanups.push(() => client.stop())
  let settled = false
  const wait = client.waitForToolsReady({ sessionId: "a", timeoutMs: 1000 }).then((tools) => { settled = true; return tools })
  dispatch(client, "_kiro/tools/didChange", { sessionId: "b", tags: tags("bridge") })
  await Promise.resolve()
  expect(settled).toBe(false)
  dispatch(client, "_kiro/tools/didChange", { sessionId: "a", tags: [] })
  expect(await wait).toEqual([])
})

test("v3 maps turn credits and duration, merging context without clearing either", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    const sessionId = m.params.sessionId
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: completion() } } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "context_usage", contextUsage: { usagePercentage: 0.9, summarizationThreshold: 80 }, usagePercentage: 0.9,
    } } } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "session_usage", credits: [{ unit: "credit", unitPlural: "credits", usage: 0.05 }],
    } } } })
    p.reply(m.id, { stopReason: "end_turn" })
    return true
  })
  await h.client.start()
  const session = await h.client.createSession()
  await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
  expect(h.client.getMetadata(session.sessionId)).toEqual({
    sessionId: session.sessionId, contextUsagePercentage: 0.9, turnDurationMs: 3721,
    meteringUsage: [{ unit: "credit", unitPlural: "credits", value: 0.014222754228855721 }],
  })
  expect(await getQuota({ client: h.client })).toEqual({
    sessionCredits: 0.05, contextUsagePercentage: 0.9,
    metering: [{ unit: "credit", unitPlural: "credits", value: 0.05 }],
  })
})

test("v3 keeps per-turn credits separate across two turns, replay and repeated snapshots", async () => {
  const h = harness()
  const credits = [0.014222754228855721, 0.007657269651741294]
  let turn = 0
  let sessionId = ""
  h.handle((m, p) => {
    if (m.method === "session/load") {
      sessionId = m.params.sessionId
      for (const replay of [true, false]) {
        p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { ...completion(99), replay } } } })
      }
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName(), availableModes: [] }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method !== "session/prompt") return
    sessionId = m.params.sessionId
    const update = (update: SessionUpdate) => p.notify("session/update", { sessionId, update })
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
    const value = credits[turn]
    if (value !== undefined) {
      update({ sessionUpdate: "session_info_update", _meta: { kiro: completion(value, 3721 + turn) } })
      update({ sessionUpdate: "session_info_update", _meta: { kiro: completion(value, 3721 + turn) } })
    }
    update({ sessionUpdate: "session_info_update", _meta: { kiro: { ...completion(99), replay: true } } })
    const cumulative = credits.slice(0, Math.min(turn + 1, 2)).reduce((sum, value) => sum + value, 0)
    for (let i = 0; i < 3; i++) update({ sessionUpdate: "session_info_update", _meta: { kiro: {
      kind: "session_usage", credits: [{ unit: "credit", unitPlural: "credits", usage: cumulative }],
    } } })
    update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", contextUsage: { usagePercentage: 0.9 + turn } } } })
    turn++
    p.reply(m.id, { stopReason: "end_turn" })
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  for (let i = 0; i < 3; i++) {
    if (i > 0) await h.client.loadSession(sessionId)
    const result = await model.doStream({ headers: { "x-session-affinity": "credits" }, prompt: [{ role: "user", content: [{ type: "text", text: `turn ${i}` }] }] })
    const parts = await collect(result.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.type).toBe("finish")
    if (finish?.type === "finish") {
      expect(finish.providerMetadata?.kiro?.credits).toBe(credits[i] ?? null)
      expect(finish.providerMetadata?.kiro?.turnDurationMs).toBe(i < 2 ? 3721 + i : null)
      expect(finish.providerMetadata?.kiro?.contextUsagePercentage).toBe(0.9 + i)
    }
    for (const type of ["text-end", "reasoning-end"] as const) {
      const end = parts.find((p) => p.type === type)
      expect(end?.type).toBe(type)
      if (end?.type === type) expect(end.providerMetadata?.kiro?.credits).toBe(credits[i])
    }
    expect(model.getTotalCredits()).toBe(credits.slice(0, Math.min(i + 1, 2)).reduce((sum, value) => sum + value, 0))
    const quota = await getQuota({ client: h.client })
    expect(quota.sessionCredits).toBe(model.getTotalCredits())
    expect(h.client.getMetadata(sessionId)?.meteringUsage?.[0]?.value).toBe(credits[i])
  }
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/new")).toHaveLength(1)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/load")).toHaveLength(2)
})

test("v3 does not charge completion updates outside a prompt or replayed history", async () => {
  const h = harness()
  await h.client.start()
  const session = await h.client.createSession()
  info(h.client, session.sessionId, completion())
  info(h.client, session.sessionId, { ...completion(), replay: true })
  expect(h.client.getMetadata(session.sessionId)?.meteringUsage).toBeUndefined()
  info(h.client, session.sessionId, { kind: "context_usage", contextUsage: { usagePercentage: 71 } })
  expect(h.client.getMetadata(session.sessionId)?.contextUsagePercentage).toBe(71)
})

test("v3 sums credit summaries only and ignores invalid metering", () => {
  const mapped = v3Engine.mapNotification!("session/update", { sessionId: "session", update: {
    sessionUpdate: "session_info_update", _meta: { kiro: { ...completion(), promptTurnSummaries: [
      { unit: "credit", usage: 0.01 }, { unit: "credit", usage: 0.02 },
      { unit: "token", usage: 1000 }, { unit: "credit", usage: -1 }, { unit: "credit", usage: Infinity },
    ] } },
  } })
  expect(mapped?.kind).toBe("turn")
  if (mapped?.kind === "turn") expect(mapped.metadata.meteringUsage).toEqual([{ unit: "credit", unitPlural: "credits", value: 0.03 }])
})

test("v3 filters loader updates structurally and retains bridge events titled Tool Load", async () => {
  const onUpdate = mock(() => {})
  const h = harness({ onUpdate })
  const client = h.client
  await client.start()
  const { sessionId } = await client.createSession()
  const loader: SessionUpdate = { sessionUpdate: "tool_call", toolCallId: "loader", title: "Tool Load", kind: "other", status: "in_progress",
    rawInput: { id: "tool::bridge-q::q_echo" }, _meta: { kiro: { toolOrigin: "default" } },
  }
  const update = (update: SessionUpdate) => dispatch(client, "session/update", { sessionId, update })
  update(loader)
  update({ sessionUpdate: "tool_call_update", toolCallId: "loader", status: "completed", rawInput: loader.rawInput })
  expect(onUpdate).not.toHaveBeenCalled()
  const bridge = { ...loader, toolCallId: "bridge", _meta: { kiro: { serverName: "bridge-q" } } }
  update(bridge)
  update({ ...bridge, sessionUpdate: "tool_call_update", status: "completed" })
  update({ ...loader, toolCallId: "ordinary", rawInput: { text: "hello" } })
  update({ ...loader, toolCallId: "ordinary-id", rawInput: { id: "document" } })
  update({ sessionUpdate: "tool_call_update", toolCallId: "loader", status: "completed" })
  expect(onUpdate).toHaveBeenCalledTimes(5)
  expect(onUpdate.mock.calls[0]).toEqual([sessionId, bridge])
})

test("v2 continues forwarding loader-shaped calls unchanged", () => {
  const onUpdate = mock(() => {})
  const client = new ACPClient({ cwd: process.cwd(), onUpdate })
  dispatch(client, "session/update", { sessionId: "session", update: {
    sessionUpdate: "tool_call", toolCallId: "loader", title: "Tool Load", rawInput: { id: "tool::bridge::echo" },
  } })
  expect(onUpdate).toHaveBeenCalledTimes(1)
})
