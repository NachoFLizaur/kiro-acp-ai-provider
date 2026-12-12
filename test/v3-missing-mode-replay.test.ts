import { expect, test } from "bun:test"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { persistSession } from "../src/session-storage"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const failFirstCreation of [false, true]) test(`a missing saved agent replays on a fresh session without sticky failure: ${failFirstCreation}`, async () => {
  const h = v3Harness()
  let creations = 0
  const path = () => join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
  h.handle((m, p) => {
    if (m.method === "session/load") {
      unlinkSync(path())
      p.notify("_kiro/customAgent/not_found", { sessionId: "saved", requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
      p.reply(m.id, { modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/new") {
      expect(existsSync(path())).toBe(true)
      creations++
      p.reply(m.id, { sessionId: `fresh-${creations}`, modes: { currentModeId: failFirstCreation && creations === 1 ? "vibe" : h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
  })
  try {
    persistSession(h.cwd, "saved", "missing-mode")
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "missing-mode" }, prompt: [
      { role: "user" as const, content: [{ type: "text" as const, text: "Remember zebra42" }] },
      { role: "assistant" as const, content: [{ type: "text" as const, text: "Remembered" }] },
      { role: "user" as const, content: [{ type: "text" as const, text: "What did I say?" }] },
    ] }
    for (let turn = 0; turn < 3; turn++) {
      if (failFirstCreation && turn === 0) await expect(model.doStream(options)).rejects.toBeInstanceOf(Error)
      else for await (const _part of (await model.doStream(options)).stream) {}
    }
    const messages = h.processes[0]!.messages
    expect(messages.filter(m => m.method === "session/load")).toHaveLength(1)
    const prompts = messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(failFirstCreation ? 2 : 3)
    expect(prompts.every(m => m.params.sessionId !== "saved")).toBe(true)
    expect(prompts[0].params.prompt[0].text).toContain("User: Remember zebra42")
  } finally { await h.dispose() }
})
