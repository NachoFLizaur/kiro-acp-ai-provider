import { afterEach, expect, test } from "bun:test"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { failureFixture } from "./failure-fixtures"
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })
test.each(["restore", "fork", "fail"])("v3 repairs a prior mode violation once before prompting (%s)", async (kind) => {
  const h = failureFixture({ engine: "v3" }); cleanup.push(() => h.dispose())
  let fresh = 0
  h.handle((m, p) => {
    if (m.method === "session/set_mode") { p.reply(m.id, { modes: { currentModeId: kind === "restore" ? h.client.getAgentName() : "vibe" } }); return true }
    if (m.method === "session/new" && ++fresh > 1 && kind === "fail") { p.reply(m.id, { sessionId: "bad", modes: { currentModeId: "vibe" } }); return true }
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const options = { headers: { "x-session-affinity": "repair" }, prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
  for await (const _part of (await model.doStream(options)).stream) {}
  const path = join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`)
  unlinkSync(path)
  h.processes[0].notify("_kiro/customAgent/not_found", { sessionId: "session-1", requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
  if (kind === "fail") await expect(model.doStream(options)).rejects.toBeInstanceOf(KiroModeError)
  else {
    for await (const _part of (await model.doStream(options)).stream) {}
    expect(existsSync(path)).toBe(true)
    const prompts = h.processes[0].messages.filter((m: any) => m.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params.sessionId === "session-1").toBe(kind === "restore")
  }
  expect(h.processes[0].messages.filter((m: any) => m.method === "session/set_mode")).toHaveLength(1)
})
