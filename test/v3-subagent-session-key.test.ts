import { expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const known of [true, false]) test(`v3 preserves the parent mapping after a child with identity ${known}`, async () => {
  const h = v3Harness()
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, affinityPrompts: new Map(), stall: { afterMs: 0 } })
  const prompts: string[] = []
  h.handle((m, p) => {
    if (m.method === "session/load") { p.reply(m.id, { sessionId: m.params.sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() }); return true }
    if (m.method === "session/prompt") prompts.push(m.params.sessionId)
  })
  const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }]
  const prompt: LanguageModelV3Prompt = [{ role: "user", content: [{ type: "text", text: "parent" }] }]
  const send = async (messages: LanguageModelV3Prompt, headers: Record<string, string | undefined>) => { for await (const _part of (await model.doStream({ prompt: messages, headers, tools })).stream) {} }
  try {
    await send(prompt, { "x-session-affinity": "parent", "x-opencode-session-id": "parent-host" })
    await send([{ role: "user", content: [{ type: "text", text: "child" }] }], { "x-session-affinity": "parent", "x-parent-session-id": "parent-host", "x-opencode-session-id": known ? "child" : undefined })
    expect(loadPersistedSession(h.cwd, "parent")?.kiroSessionId).toBe(prompts[0])
    expect(loadPersistedSession(h.cwd, "child")?.kiroSessionId).toBe(known ? prompts[1] : undefined)
    prompt.push({ role: "assistant", content: [{ type: "text", text: "child done" }] }, { role: "user", content: [{ type: "text", text: "continue" }] })
    await send(prompt, { "x-session-affinity": "parent", "x-opencode-session-id": "parent-host" })
    expect(prompts[2]).toBe(prompts[0])
  } finally { ready.mockRestore(); await model.shutdownSubClients(); await h.dispose() }
})
