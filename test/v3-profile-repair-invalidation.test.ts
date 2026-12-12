import { expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

test("profile repair rejects outstanding prompts locally and the next turn replays", async () => {
  const h = v3Harness()
  let held = ""
  let reading: Promise<any[]> | undefined
  h.handle(m => {
    if (m.method === "session/prompt" && !held) { held = m.params.sessionId; return true }
    if (m.method === "session/cancel") return true
  })
  try {
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "Remember zebra42" }] }]
    const options = { headers: { "x-session-affinity": "invalidation" } }
    const first = await model.doStream({ ...options, prompt })
    reading = (async () => { const parts: any[] = []; for await (const part of first.stream) parts.push(part); return parts })()
    const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), prompt: "changed" }))
    const creating = h.client.createSession()
    queueMicrotask(() => h.processes[0]!.notify("_kiro/policy/changed", {}))
    await creating
    expect(Reflect.get(h.client, "promptTokens").has(held)).toBe(false)
    expect((await reading).some(part => part.type === "error")).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/cancel").map(m => m.params.sessionId)).toEqual([held])
    prompt.push({ role: "assistant", content: [{ type: "text", text: "interrupted" }] }, { role: "user", content: [{ type: "text", text: "continue" }] })
    for await (const part of (await model.doStream({ ...options, prompt })).stream) expect(part.type).not.toBe("error")
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params.sessionId).not.toBe(held)
    expect(JSON.stringify(prompts[1].params.prompt)).toContain("zebra42")
  } finally { await h.dispose(); await reading }
})
