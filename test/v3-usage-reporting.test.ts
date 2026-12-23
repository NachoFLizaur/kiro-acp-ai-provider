import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { getQuota } from "../src/kiro-quota"
import { v3Harness } from "./v3-fixtures"
import { v3Engine } from "../src/kiro-engine"
import { readFileSync } from "node:fs"

const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }]
function info(proc: any, sessionId: string, kiro: Record<string, unknown>) {
  proc.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro } } })
}

for (const window of [undefined, 100000]) for (const reported of [false, true]) test(`v3 usage: configured=${window}, reported=${reported}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(400) } } })
    info(p, m.params.sessionId, {
      kind: "context_usage",
      contextUsage: { usagePercentage: 5 },
      breakdown: reported ? { total: { tokens: 200000, percent: 100 } } : { tools: { tokens: 9771, percent: 3.8 } }
    })
    info(p, m.params.sessionId, { kind: "turn_completion", elapsedTime: 123, promptTurnSummaries: [{ unit: "credit", usage: 0.25 }, { unit: "credit", usage: 0.5 }, { unit: "token", usage: 999 }] })
    info(p, m.params.sessionId, { kind: "session_usage", credits: [{ unit: "credit", usage: 4 }] })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  const provider = createKiroAcp({ cwd: h.cwd, agent: "code", engine: "v3", contextWindow: window, stall: { afterMs: 0 } })
  try {
    const parts: any[] = []
    for await (const part of (
      await provider("model").doStream({ prompt, headers: { "x-session-affinity": "usage" }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })
    ).stream)
      parts.push(part)
    const finish = parts.find(p => p.type === "finish"), known = window ?? (reported ? 200000 : undefined)
    const input = known === undefined ? undefined : known * 0.05 - 100
    expect(finish.usage.inputTokens).toEqual({ total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined })
    expect(finish.usage.outputTokens.total).toBe(100)
    expect(finish.usage.raw).toEqual({ outputEstimated: true, contextWindow: known, contextWindowEstimated: window === undefined && reported })
    expect(finish.providerMetadata.kiro).toMatchObject({ contextUsagePercentage: 5, turnDurationMs: 123, credits: 0.75, creditsUnit: "credit" })
    expect(parts.find(p => p.type === "text-end").providerMetadata.kiro.credits).toBe(0.75)
    expect(provider.getTotalCredits()).toBe(0.75)
    expect((await getQuota({ client: provider.getClient() })).sessionCredits).toBe(4)
  } finally { await provider.shutdown(); await h.dispose() }
})

test("isolated toolless v3 requests also expose credits and context in finish metadata", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    info(p, m.params.sessionId, { kind: "context_usage", usagePercentage: 5 })
    info(p, m.params.sessionId, { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 0.1 }] })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  const provider = createKiroAcp({ cwd: h.cwd, agent: "code", engine: "v3", stall: { afterMs: 0 } })
  try {
    for await (const part of (await provider("model").doStream({ prompt })).stream) if (part.type === "finish") {
      expect(part.providerMetadata?.kiro).toMatchObject({ credits: 0.1, contextUsagePercentage: 5 })
      expect(part.usage.inputTokens.total).toBeUndefined()
    }
  } finally { await provider.shutdown(); await h.dispose() }
})

test("turn metering resets, session snapshots replace, and replay/foreign/legacy reports cannot inject credits", async () => {
  const h = v3Harness()
  let sessionId = "", round = 0
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    sessionId = m.params.sessionId
    if (++round === 1) {
      info(p, sessionId, { kind: "context_usage", usagePercentage: 0, breakdown: { total: { tokens: 200000, percent: 100 } } })
      info(p, sessionId, { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 1 }] })
      info(p, sessionId, { kind: "session_usage", credits: [{ unit: "credit", usage: 4 }] })
    } else {
      info(p, sessionId, { kind: "turn_completion", replay: true, promptTurnSummaries: [{ unit: "credit", usage: 999 }] })
      info(p, "foreign", { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 999 }] })
      p.notify("_kiro.dev/metadata", { sessionId, meteringUsage: [{ unit: "credit", value: 999 }] })
      info(p, sessionId, { kind: "session_usage", credits: [{ unit: "credit", usage: 5 }] })
    }
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for (let i = 0; i < 2; i++) for await (const part of (await model.doStream({ headers: { "x-session-affinity": "usage-owner" }, prompt })).stream) {
      if (part.type === "finish") {
        expect(part.providerMetadata?.kiro?.credits).toBe(i === 0 ? 1 : null)
        expect(part.usage.inputTokens.noCache).toBe(0)
      }
    }
    expect(model.getTotalCredits()).toBe(1)
    expect((await getQuota({ client: h.client })).sessionCredits).toBe(5)
    h.processes[0]!.notify("session/update", {
      sessionId,
      update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 999 }] } } }
    })
    expect(h.client.getMetadata(sessionId)?.meteringUsage).toBeUndefined()
    await h.client.closeSession(sessionId)
    expect((await getQuota({ client: h.client })).sessionCredits).toBe(0)
  } finally { await h.dispose() }
})

test("missing percentages and non-capacity breakdowns do not manufacture v3 input tokens", async () => {
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 200000, stall: { afterMs: 0 } })
    for await (const part of (await model.doStream({ prompt })).stream) if (part.type === "finish") {
      expect(part.usage.inputTokens.total).toBeUndefined()
      expect(part.usage.inputTokens.noCache).toBeUndefined()
    }
  } finally { await h.dispose() }
})

for (const percentage of [0, 12.3456]) test(`v3 rounds input once and provides noCache at ${percentage}%`, async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "abcd" } } })
    info(p, m.params.sessionId, { kind: "context_usage", usagePercentage: percentage })
    p.reply(m.id, { stopReason: "end_turn" }); return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 100000, stall: { afterMs: 0 } })
    for await (const part of (await model.doStream({ prompt })).stream) if (part.type === "finish") {
      const total = Math.max(0, Math.round(percentage / 100 * 100000) - 1)
      expect(part.usage.inputTokens).toEqual({ total, noCache: total, cacheRead: undefined, cacheWrite: undefined })
      expect(part.usage.outputTokens.total).toBe(1)
    }
  } finally { await h.dispose() }
})

test("credit and capacity mappings reject invalid units, values and rounded category windows", () => {
  const map = (kiro: Record<string, unknown>) => v3Engine.usageEvent!({ sessionUpdate: "session_info_update", _meta: { kiro } })
  for (const usage of [-1, NaN, Infinity, "1"]) {
    const event = map({ kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage }] })
    expect(event?.kind === "turn" && event.metadata.meteringUsage).toBeUndefined()
  }
  for (const total of [{ tokens: 200000, percent: 5 }, { tokens: 0, percent: 100 }, { tokens: 200000.5, percent: 100 }]) {
    const event = map({ kind: "context_usage", usagePercentage: 5, breakdown: { total } })
    expect(event?.kind === "context" && event.contextWindow).toBeUndefined()
  }
  expect(map({ kind: "context_usage", usagePercentage: NaN })).toBeUndefined()
  expect(map({ kind: "context_usage", usagePercentage: -1 })).toBeUndefined()
})

test("v3 tool-step finish uses the same known-window and noCache contract", async () => {
  const h = v3Harness()
  let held: Promise<Response> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    const entry = Reflect.get(h.client, "sessionMcpEntries").get(m.params.sessionId)[0]
    const path = entry.args[entry.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8")), server = h.client.getIPCServer()!
    p.notify("session/update", {
      sessionId: m.params.sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: entry.name } } }
    })
    held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "host-call", toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration }),
    })
    info(p, m.params.sessionId, { kind: "context_usage", usagePercentage: 1 })
    return true
  })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 100000, stall: { afterMs: 0 } })
    let finish = false
    for await (const part of (await model.doStream({ prompt, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }] })).stream) if (part.type === "finish") {
      finish = true
      expect(part.finishReason.unified).toBe("tool-calls")
      expect(part.usage.inputTokens).toEqual({ total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined })
    }
    expect(finish).toBe(true)
  } finally { await h.dispose(); await held?.catch(() => {}) }
})
