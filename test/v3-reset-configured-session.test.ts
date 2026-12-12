import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, loadPromptHashes, persistPromptHashes } from "../src/session-storage"
import { failureFixture } from "./v3-failure-fixtures"

for (const history of [true, false]) test(`configured held sessions remain superseded after the first turn: history ${history}`, async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || m.params.sessionId !== "held") return
    p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Session held elsewhere", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
    return true
  })
  try {
    const config = { client: h.client, sessionId: "held", stall: { afterMs: 0 }, affinityPrompts: new Map<string, string[]>(),
      affinityStore: { load: (key: string) => loadPromptHashes(h.cwd, key) ?? undefined, save: (key: string, hashes: string[]) => persistPromptHashes(h.cwd, key, hashes) } }
    const options = { headers: { "x-session-affinity": "conversation" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
    const prompt: any[] = history ? [
      { role: "user", content: [{ type: "text", text: "PRIOR QUESTION" }] },
      { role: "assistant", content: [{ type: "text", text: "PRIOR ANSWER" }] },
    ] : []
    prompt.push({ role: "user", content: [{ type: "text", text: "FIRST QUESTION" }] })
    const firstModel = new KiroACPLanguageModel("model", config)
    for await (const part of (await firstModel.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    const firstBinding = loadPersistedSession(h.cwd, "conversation")!
    const replacement = firstBinding.kiroSessionId
    prompt.push({ role: "assistant", content: [{ type: "text", text: "FIRST ANSWER" }] },
      { role: "user", content: [{ type: "text", text: "SECOND QUESTION" }] })
    const secondModel = new KiroACPLanguageModel("model", config)
    for await (const part of (await secondModel.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    const messages = h.processes[0].messages
    const prompts = messages.filter((m: any) => m.method === "session/prompt")
    expect(prompts.at(-1).params.sessionId).toBe(replacement)
    expect(messages.filter((m: any) => m.method === "session/new")).toHaveLength(1)
    expect(messages.filter((m: any) => m.method === "session/load" && m.params.sessionId === "held")).toHaveLength(history ? 0 : 1)
    expect(prompts.filter((m: any) => m.params.sessionId === "held")).toHaveLength(history ? 0 : 1)
    expect(prompts.filter((m: any) => JSON.stringify(m.params.prompt).includes("<context>"))).toHaveLength(history ? 1 : 0)
    expect(JSON.stringify(prompts.at(-1).params.prompt)).not.toContain("FIRST QUESTION")
    expect(JSON.stringify(prompts.at(-1).params.prompt)).toContain("SECOND QUESTION")
    expect(firstBinding.supersededSessionId).toBe("held")
  } finally { ready.mockRestore(); await h.dispose() }
})
