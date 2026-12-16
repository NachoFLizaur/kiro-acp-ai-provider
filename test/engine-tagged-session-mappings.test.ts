import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, persistSession } from "../src/session-storage"
import { inlineAgentId } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"
import { ACPClient } from "../src/acp-client"

for (const engine of ["v2", "v3"] as const)
  for (const savedEngine of ["v2", "v3", undefined] as const)
    test(`${engine} handles saved engine ${savedEngine ?? "legacy-v2"} without cross-engine loading`, async () => {
      const h = v3Harness({ engine, agent: undefined })
      persistSession(h.cwd, "saved", "conversation", savedEngine === "v3" ? inlineAgentId(h.client.getOptions()) : undefined, savedEngine)
      try {
        const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
        const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "remember" }] },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: { a: 1 } }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "result" } }] },
        { role: "user", content: [{ type: "text", text: "continue" }] }]
        const result = await model.doStream({ prompt, headers: { "x-session-affinity": "conversation" } })
        for await (const part of result.stream) expect(part.type).not.toBe("error")
        const compatible = engine === (savedEngine ?? "v2")
        expect(h.processes[0]!.messages.filter(m => m.method === "session/load")).toHaveLength(compatible ? 1 : 0)
        if (!compatible) {
          expect(result.request?.body).toContain("Earlier tool call: echo")
          expect(result.request?.body).toContain("result")
          expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).not.toBe("saved")
          expect(h.processes[0]!.messages.some(m => m.method === "session/set_mode")).toBe(false)
        }
        expect(loadPersistedSession(h.cwd, "conversation")?.engine).toBe(engine)
      } finally { await h.dispose() }
    })

test("v2 refuses a v3-tagged mapping even if the stored agent name matches", async () => {
  const h = v3Harness({ engine: "v2", agent: "code" })
  persistSession(h.cwd, "foreign-v3", "conversation", h.client.getAgentName(), "v3")
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const part of (await model.doStream({ headers: { "x-session-affinity": "conversation" }, prompt: [{ role: "user", content: [{ type: "text", text: "continue" }] }] })).stream)
      expect(part.type).not.toBe("error")
    expect(h.processes[0]!.messages.some(m => m.method === "session/load")).toBe(false)
    expect(loadPersistedSession(h.cwd, "conversation")).toMatchObject({ engine: "v2", agentName: h.client.getAgentName() })
  } finally { await h.dispose() }
})

test("v2's private-profile path rejects a foreign-mode load instead of repairing it", async () => {
  const h = v3Harness({ engine: "v2", agent: "code" })
  h.handle((m, p) => {
    if (m.method !== "session/load") return
    p.reply(m.id, { sessionId: "foreign", modes: { currentModeId: "vibe", availableModes: [{ id: "vibe" }] } })
    return true
  })
  try {
    await h.client.start()
    await expect(h.client.loadSession("foreign")).rejects.toMatchObject({ reason: "agent-isolation" })
    expect(h.processes[0]!.messages.some(m => m.method === "session/set_mode")).toBe(false)
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) test(`actual ${engine === "v2" ? "v3" : "v2"} model mappings are replaced by ${engine} with bounded paired replay`, async () => {
  const h = v3Harness({ engine, agent: "code" }), other = engine === "v2" ? "v3" : "v2"
  const producer = new ACPClient({ cwd: h.cwd, engine: other, agent: "code" })
  const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "remember" }] },
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "call", toolName: "echo", input: { a: 1 } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "call", toolName: "echo", output: { type: "text", value: "actual-result" } }] },
  { role: "user", content: [{ type: "text", text: "continue" }] }]
  const options = { prompt, headers: { "x-session-affinity": "conversation" } }
  try {
    const first = new KiroACPLanguageModel("model", { client: producer, contextWindow: 10000, stall: { afterMs: 0 } })
    for await (const part of (await first.doStream(options)).stream) expect(part.type).not.toBe("error")
    expect(loadPersistedSession(h.cwd, "conversation")).toMatchObject({ engine: other, agentName: other === "v3" ? inlineAgentId(producer.getOptions()) : producer.getAgentName() })
    await producer.stop()
    const second = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
    const result = await second.doStream(options)
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(h.processes.at(-1)!.messages.some(m => m.method === "session/load")).toBe(false)
    expect(result.request?.body).toContain("Earlier tool call: echo")
    expect(result.request?.body).toContain("actual-result")
    expect(result.request?.body?.length).toBeLessThanOrEqual(40000)
    expect(loadPersistedSession(h.cwd, "conversation")?.engine).toBe(engine)
  } finally { await producer.stop(); await h.dispose() }
})
