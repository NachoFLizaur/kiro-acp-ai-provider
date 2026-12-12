import { expect, spyOn, test } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getSessionFilePath, loadPersistedSession, loadPromptHashes, persistPromptHashes, persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

test("clear rebinds every saved mapping after its model is collected", async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const affinityPrompts = new Map<string, string[]>()
  const config = { client: h.client, stall: { afterMs: 0 }, affinityPrompts,
    affinityStore: { load: (key: string) => loadPromptHashes(h.cwd, key) ?? undefined, save: (key: string, hashes: string[]) => persistPromptHashes(h.cwd, key, hashes) } }
  const options = { headers: { "x-session-affinity": "collected" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }] }
  try {
    const weak = await (async () => {
      const model = new KiroACPLanguageModel("claude-haiku-5.5", config)
      for await (const _part of (await model.doStream({ ...options, prompt: [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }] })).stream) {}
      return new WeakRef(model)
    })()
    for (let i = 0; i < 5; i++) { await new Promise<void>(resolve => setImmediate(resolve)); Bun.gc(true) }
    expect(weak.deref()).toBeUndefined()
    const previous = loadPersistedSession(h.cwd, "collected")!.kiroSessionId
    persistSession(h.cwd, previous, "alias")
    persistPromptHashes(h.cwd, "alias", ["old-hash"])
    persistSession(h.cwd, "unrelated", "unrelated")
    const untouched = readFileSync(getSessionFilePath(h.cwd, "unrelated"), "utf8")
    const replacement = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    for (const affinity of ["collected", "alias"]) {
      expect(loadPersistedSession(h.cwd, affinity)).toMatchObject({ kiroSessionId: replacement, cleared: true, supersededSessionId: previous })
      expect(loadPromptHashes(h.cwd, affinity)).toEqual([])
    }
    expect(readFileSync(getSessionFilePath(h.cwd, "unrelated"), "utf8")).toBe(untouched)
    const next = new KiroACPLanguageModel("claude-haiku-5.5", config)
    for await (const _part of (await next.doStream({ ...options, prompt: [
      { role: "user", content: [{ type: "text", text: "OLD HISTORY" }] },
      { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] },
      { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] },
    ] })).stream) {}
    const prompt = h.processes[0]!.messages.filter(m => m.method === "session/prompt").at(-1)
    expect(prompt.params.sessionId).toBe(replacement)
    expect(JSON.stringify(prompt.params.prompt)).not.toContain("OLD HISTORY")
    expect(JSON.stringify(prompt.params.prompt)).not.toContain("OLD ANSWER")
    expect(JSON.stringify(prompt.params.prompt)).toContain("NEW QUESTION")
  } finally { ready.mockRestore(); await h.dispose() }
})
