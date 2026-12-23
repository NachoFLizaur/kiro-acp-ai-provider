import { expect, test } from "bun:test"
import { hasLostPrompt, processFailed } from "../src/client-failure"
import { inlineAgentId } from "../src/kiro-engine"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { TurnRegistry } from "../src/turn-registry"
import { failureFixture } from "./failure-fixtures"
import { heldTurnV2 } from "./held-turn-v2-fixture"
import { v3Harness } from "./v3-fixtures"
import { lostTurnFixture } from "./v3-lost-turn-fixture"

const REFUSED = "replay-protected-content-too-large"
const LARGE_TASK = `TASK ${"x".repeat(50_000)}`
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })

function prompts(h: any): any[] {
  return h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt")
}

async function attempt(model: KiroACPLanguageModel, options: any): Promise<string> {
  try {
    const result = await model.doStream(options)
    for await (const _ of result.stream) {}
    return String((result.request as any)?.body)
  } catch (error: any) { return error.data?.reason ?? String(error) }
}

function loads(h: any, m: any, p: any): boolean {
  if (m.method !== "session/load") return false
  p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] },
    models: { currentModelId: "model", availableModels: [] } })
  return true
}

async function held(engine: string) {
  if (engine === "v2") {
    const h = await heldTurnV2(LARGE_TASK)
    return { ...h, sent: prompts(h).length }
  }
  const turns = new TurnRegistry()
  const h = await lostTurnFixture(undefined, turns, [user(LARGE_TASK)])
  h.processes[0]!.exit(1)
  await h.held()
  await new Promise(resolve => setTimeout(resolve, 10))
  const createModel = () =>
    new KiroACPLanguageModel("model", { client: h.client, turns, contextWindow: 10_000, stall: { afterMs: 0 } })
  return { ...h, turns, createModel, sent: prompts(h).length }
}

for (const engine of ["v2", "v3"]) {
  test(`${engine}: a refused replay into a loaded session is refused again until the host shortens it`, async () => {
    const h: any = engine === "v2" ? failureFixture() : v3Harness()
    try {
      persistSession(h.cwd, "saved", "conv",
        engine === "v2" ? h.client.getAgentName() : inlineAgentId(h.client.getOptions()), engine as "v2" | "v3")
      processFailed(h.client, true, ["saved"])
      if (engine === "v2") h.handle((m: any, p: any) => {
        if (m.method !== "session/load") return
        p.reply(m.id, { sessionId: "saved", modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
        return true
      })
      const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10_000, stall: { afterMs: 0 } })
      const prompt = [
        user(LARGE_TASK),
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "action", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "action", output: { type: "text", value: "TOOL_DONE" } }] },
      ]
      const headers = { "x-session-affinity": "conv" }
      for (let i = 0; i < 3; i++) expect(await attempt(model, { headers, prompt })).toBe(REFUSED)
      expect(prompts(h)).toHaveLength(0)
      expect(await attempt(model, { headers, prompt: [user("short task"), ...prompt.slice(1)] })).toContain("TOOL_DONE")
      expect(prompts(h).map(m => m.params.sessionId)).toEqual(["saved"])
      expect(hasLostPrompt(h.client, "saved")).toBe(false)
    } finally { await h.dispose() }
  })

  test(`${engine}: a refused replay of a held call is refused again until the host shortens it`, async () => {
    const h = await held(engine)
    try {
      const request = { tools: h.tools, headers: h.headers, prompt: h.history }
      for (let i = 0; i < 3; i++) expect(await attempt(h.model, request)).toBe(REFUSED)
      expect(prompts(h)).toHaveLength(h.sent)
      expect(await attempt(h.model, { ...request, prompt: [user("short task"), ...h.history.slice(1)] })).toContain("HOST_RESULT")
      expect(prompts(h)).toHaveLength(h.sent + 1)
    } finally { await h.dispose() }
  })

  test(`${engine}: another model object replays the held call of a crashed session`, async () => {
    const h = await held(engine)
    try {
      const request = { tools: h.tools, headers: h.headers, prompt: h.history }
      expect(await attempt(h.createModel(), request)).toBe(REFUSED)
      expect(await attempt(h.createModel(), request)).toBe(REFUSED)
      const body = await attempt(h.createModel(), { ...request, prompt: [user("short task"), ...h.history.slice(1)] })
      expect(body).toContain("Earlier tool call: echo")
      expect(body).toContain("HOST_RESULT")
      expect(prompts(h)).toHaveLength(h.sent + 1)
      expect(await attempt(h.createModel(), request)).toBe("[late tool result]")
    } finally { await h.dispose() }
  })

  test(`${engine}: a turn cancelled after a refusal is not replayed`, async () => {
    const h = await held(engine)
    try {
      const request = { tools: h.tools, headers: h.headers, prompt: h.history }
      expect(await attempt(h.model, request)).toBe(REFUSED)
      expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      const short = { ...request, prompt: [user("short task"), ...h.history.slice(1)] }
      expect(await attempt(h.model, short)).toBe("[late tool result]")
      expect(await attempt(h.createModel(), short)).toBe("[late tool result]")
      expect(prompts(h)).toHaveLength(h.sent)
    } finally { await h.dispose() }
  })
}

for (const engine of ["v2", "v3"]) test(`${engine}: a retry cancelled after it was sent keeps the result it carried`, async () => {
  const h = await held(engine)
  try {
    const request = { tools: h.tools, headers: h.headers, prompt: h.history }
    expect(await attempt(h.model, request)).toBe(REFUSED)
    const short = { ...request, prompt: [user("short task"), ...h.history.slice(1)] }
    let promptId = 0
    h.handle((m: any, p: any) => {
      if (m.method === "session/cancel") p.reply(promptId, { stopReason: "cancelled" })
      else if (m.method === "session/prompt") promptId = m.id
      else return engine === "v2" && loads(h, m, p)
      return true
    })
    const sent = attempt(h.model, short)
    while (!promptId) await Bun.sleep(1)
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await sent
    expect(await attempt(h.model, short)).toBe("[late tool result]")
    expect(prompts(h)).toHaveLength(h.sent + 1)
    h.handle((m: any, p: any) => engine === "v2" && loads(h, m, p))
    const next = await attempt(h.model, {
      ...short, prompt: [...short.prompt, user("next question")], headers: { ...h.headers, "x-session-reset": "true" }
    })
    expect(next).toContain("HOST_RESULT")
    expect(next).not.toContain("Tool execution was cancelled")
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"]) test(`${engine}: a turn cleared after a refusal is not replayed`, async () => {
  const h = await held(engine)
  try {
    const request = { tools: h.tools, headers: h.headers, prompt: h.history }
    expect(await attempt(h.model, request)).toBe(REFUSED)
    if (engine === "v2") h.handle((m: any, p: any) => {
      if (m.method !== "_kiro.dev/commands/execute") return loads(h, m, p)
      p.reply(m.id, { success: true, message: "" })
      return true
    })
    expect((await h.client.executeCommand(h.previous, "clear")).success).toBe(true)
    expect(await attempt(h.model, { ...request, prompt: [user("short task"), ...h.history.slice(1)] })).toBe("[late tool result]")
    expect(prompts(h)).toHaveLength(h.sent)
  } finally { await h.dispose() }
})

test("a replay into a session with another id clears the crashed session's marker", async () => {
  const h = await heldTurnV2("short task", 10_000, false)
  try {
    expect(hasLostPrompt(h.client, h.previous)).toBe(true)
    expect(await attempt(h.model, { tools: h.tools, headers: h.headers, prompt: h.history })).toContain("HOST_RESULT")
    expect(prompts(h).at(-1).params.sessionId).not.toBe(h.previous)
    expect(hasLostPrompt(h.client, h.previous)).toBe(false)
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"]) test(`${engine}: cancelling while the replay is being set up stops it before the prompt`, async () => {
  const h = await held(engine)
  try {
    let cancelled = false
    h.handle((m: any, p: any) => {
      if (m.method === (engine === "v2" ? "session/load" : "session/new")) cancelled = h.turns.cancel({ sessionId: "host" })
      return engine === "v2" && loads(h, m, p)
    })
    const prompt = [user("short task"), ...h.history.slice(1)]
    const parts: any[] = []
    for await (const part of (await h.createModel().doStream({ tools: h.tools, headers: h.headers, prompt })).stream) parts.push(part)
    expect(cancelled).toBe(true)
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect(prompts(h)).toHaveLength(h.sent)
  } finally { await h.dispose() }
})
