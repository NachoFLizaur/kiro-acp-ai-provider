import { expect, spyOn, test } from "bun:test"
import { statSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession, loadPromptHashes, persistPromptHashes } from "../src/session-storage"
import { failureFixture } from "./v3-failure-fixtures"

for (const configured of [false, true]) test(`clear rebinds the next conversation turn without replay: ${configured}`, async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const affinityPrompts = new Map<string, string[]>()
  const config = { client: h.client, ...(configured ? { sessionId: "saved" } : {}), stall: { afterMs: 0 }, affinityPrompts,
    affinityStore: { load: (key: string) => loadPromptHashes(h.cwd, key) ?? undefined, save: (key: string, hashes: string[]) => persistPromptHashes(h.cwd, key, hashes) } }
  const model = new KiroACPLanguageModel("model", config)
  const headers = { "x-session-affinity": "clear" }, tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
  let restarted: ReturnType<typeof h.client.clone> | undefined
  try {
    for await (const _part of (await model.doStream({ headers, tools, prompt: [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }] })).stream) {}
    const old = h.processes[0].messages.find((m: any) => m.method === "session/prompt").params.sessionId
    const result = await h.client.executeCommand(old, "clear")
    const replacement = result.data!.sessionId as string
    expect(loadPersistedSession(h.cwd, "clear")?.kiroSessionId).toBe(replacement)
    const files = Reflect.get(model, "sessionToolsFiles")
    expect(files.has(old)).toBe(false)
    expect(files.has(replacement)).toBe(true)
    expect(statSync(h.client.getSessionToolsFilePath(replacement)!).mode & 0o777).toBe(0o600)
    await h.client.stop()
    affinityPrompts.clear()
    restarted = h.client.clone()
    h.handle((m, p) => {
      if (m.method !== "session/load") return
      p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: m.params._meta.kiro.modeId, availableModes: [] }, configOptions: [{ id: "model", currentValue: "model", options: [] }] })
      return true
    })
    const next = new KiroACPLanguageModel("model", { ...config, client: restarted })
    for await (const _part of (await next.doStream({ headers, tools, prompt: [
      { role: "user", content: [{ type: "text", text: "OLD HISTORY" }] },
      { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] },
      { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] },
    ] })).stream) {}
    const requests = h.processes[1].messages
    expect(requests.find((m: any) => m.method === "session/load").params.sessionId).toBe(replacement)
    const prompt = requests.find((m: any) => m.method === "session/prompt")
    expect(prompt.params.sessionId).toBe(replacement)
    expect(JSON.stringify(prompt.params.prompt)).not.toContain("OLD HISTORY")
    expect(JSON.stringify(prompt.params.prompt)).not.toContain("OLD ANSWER")
    expect(JSON.stringify(prompt.params.prompt)).toContain("NEW QUESTION")
  } finally { ready.mockRestore(); await restarted?.stop(); await h.dispose() }
})
