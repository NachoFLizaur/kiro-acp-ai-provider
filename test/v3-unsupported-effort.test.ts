import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { sessionFixture, turn, user } from "./session-choice-fixture"
import { v3ConfigOptions } from "./v3-fixtures"

/** "other" is the fixture's model without effort levels. */
function withoutEffort() {
  const h = sessionFixture("v3")
  h.handle((m, p) => {
    if (m.method !== "session/set_config_option") return
    p.reply(m.id, { configOptions: v3ConfigOptions(m.params.configId === "model" ? m.params.value : "model") })
    return true
  })
  return h
}

test("setEffort fails for a model without effort levels", async () => {
  const h = withoutEffort()
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await h.client.setModel(sessionId, "other")
    const result = await h.client.setEffort(sessionId, "high")
    expect(result.success).toBe(false)
    expect(result.message).toContain("effort")
    expect(h.messages().some(m => m.params?.configId === "effortLevel")).toBe(false)
  } finally { await h.dispose() }
})

test("a requested effort stays optional and silent for a model without effort levels", async () => {
  const h = withoutEffort(), log = join(h.cwd, "debug.jsonl"), previous = process.env.KIRO_ACP_DEBUG_FILE
  process.env.KIRO_ACP_DEBUG_FILE = log
  try {
    const model = new KiroACPLanguageModel("other", { client: h.client, effort: "high", stall: { afterMs: 0 } })
    expect((await turn(model, { prompt: [user("hi")] })).error).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toContain("effortError")
  } finally {
    if (previous === undefined) delete process.env.KIRO_ACP_DEBUG_FILE
    else process.env.KIRO_ACP_DEBUG_FILE = previous
    await h.dispose()
  }
})
