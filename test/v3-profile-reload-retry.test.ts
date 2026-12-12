import { expect, spyOn, test } from "bun:test"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"
import { virtualTest } from "./v3-virtual-time"

test("a rewritten profile waits for reload and retries one unconfirmed session with replay", async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const timers: Array<ReturnType<typeof setTimeout>> = []
  try {
    await h.client.start()
    await h.client.createSession()
    unlinkSync(join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`))
    let phase = 0, attempts = 0
    const paths: string[] = []
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      attempts++
      const entry = m.params.mcpServers[0]
      paths.push(entry.args[entry.args.indexOf("--tools") + 1])
      expect(phase).toBe(attempts)
      p.reply(m.id, { sessionId: attempts === 1 ? "stale" : "confirmed", modes: { currentModeId: attempts === 1 ? "vibe" : h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      if (attempts === 1) timers.push(setTimeout(() => { phase = 2; p.notify("_kiro/policy/changed", { sessionId: "stale" }) }, 20))
      return true
    })
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
    const running = model.doStream({ headers: { "x-session-affinity": "reload" }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }], prompt: [
      { role: "user", content: [{ type: "text", text: "Remember zebra42" }] },
      { role: "assistant", content: [{ type: "text", text: "Remembered" }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ] })
    timers.push(setTimeout(() => { phase = 1; h.processes[0]!.notify("_kiro/policy/changed", {}) }, 20))
    for await (const part of (await running).stream) expect(part.type).not.toBe("error")
    expect(attempts).toBe(2)
    expect(paths[0]).not.toBe(paths[1])
    expect(existsSync(paths[0]!)).toBe(false)
    expect(existsSync(paths[1]!)).toBe(true)
    expect(Reflect.get(model, "sessionToolsFiles").get("confirmed").filePath).toBe(paths[1])
    const prompts = h.processes[0]!.messages.filter(m => m.method === "session/prompt")
    expect(prompts.map(m => m.params.sessionId)).toEqual(["confirmed"])
    expect(JSON.stringify(prompts[0].params.prompt)).toContain("zebra42")
  } finally { for (const timer of timers) clearTimeout(timer); ready.mockRestore(); await h.dispose() }
})

virtualTest("unconfirmed creation retries once within a bounded wait and the next request starts over", async () => {
  const h = v3Harness()
  let attempts = 0
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: `refused-${++attempts}`, modes: { currentModeId: "vibe" }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    for (let request = 0; request < 2; request++) {
      const start = Date.now()
      await expect(h.client.createSession()).rejects.toBeInstanceOf(KiroModeError)
      expect(attempts).toBe((request + 1) * 2)
      expect(Date.now() - start).toBeGreaterThanOrEqual(2000)
      expect(Date.now() - start).toBeLessThan(2100)
    }
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(0)
    expect(Reflect.get(h.client, "sessionSafety").size).toBe(0)
  } finally { await h.dispose() }
})
