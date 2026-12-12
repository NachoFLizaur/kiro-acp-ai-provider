import { expect, spyOn, test } from "bun:test"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

for (const change of ["mode", "file"]) test(`a bridge failure followed by ${change} abandons its binding and replays`, async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "bridge-mode" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
      prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "remember zebra42" }] }] }
    for await (const _part of (await model.doStream(options)).stream) {}
    const p = h.processes[0]!
    const old = p.messages.find(m => m.method === "session/prompt").params.sessionId
    const path = h.client.getSessionToolsFilePath(old)!
    const name = Reflect.get(h.client, "sessionMcpEntries").get(old)[0].name
    p.notify("_kiro/mcp/status", { sessionId: old, servers: [{ name, status: "failed" }] })
    if (change === "mode") p.notify("session/update", { sessionId: old, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    else writeFileSync(join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`), "{}")
    for (let turn = 0; turn < 3; turn++) for await (const _part of (await model.doStream({ ...options, prompt: [
      ...options.prompt, { role: "assistant", content: [{ type: "text", text: "Remembered" }] }, { role: "user", content: [{ type: "text", text: `recall ${turn}` }] },
    ] })).stream) {}
    const prompts = p.messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(4)
    expect(existsSync(path)).toBe(false)
    expect(prompts.slice(1).every(m => m.params.sessionId !== old)).toBe(true)
    expect(prompts[1].params.prompt[0].text).toContain("User: remember zebra42")
    expect(h.client.getSessionToolsFilePath(prompts[1].params.sessionId)).not.toBe(path)
  } finally { ready.mockRestore(); await h.dispose() }
})
