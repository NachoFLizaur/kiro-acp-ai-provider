import { expect, test } from "bun:test"
import { cases } from "../scripts/live/cases"
import { v3Harness } from "./v3-fixtures"

for (const reply of [{}, { message: "Compacted" }, { success: false, message: "Unavailable" }]) test(`compact normalizes its session operation reply: ${JSON.stringify(reply)}`, async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method !== "_kiro/session/compact") return; p.reply(m.id, reply); return true })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    expect(await h.client.executeCommand(sessionId, "compact")).toMatchObject({ success: reply.success !== false, message: reply.message ?? "" })
  } finally { await h.dispose() }
})

test("invalid compaction replies identify the actual session method", async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method !== "_kiro/session/compact") return; p.reply(m.id, []); return true })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await expect(h.client.executeCommand(sessionId, "compact")).rejects.toThrow("_kiro/session/compact")
  } finally { await h.dispose() }
})

test("history, context and stall live cases have explicit prompt costs", () => {
  for (const [name, prompts] of [["compact", 1], ["clear", 2], ["stall-hint", 1], ["context-usage", 1]] as const) {
    expect(cases.find(item => item.name === name)?.prompts).toBe(prompts)
  }
})

test("compact refuses malformed explicit success flags", async () => {
  const h = v3Harness()
  h.handle((m, p) => { if (m.method !== "_kiro/session/compact") return; p.reply(m.id, { success: "false" }); return true })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    await expect(h.client.executeCommand(sessionId, "compact")).rejects.toThrow("_kiro/session/compact")
  } finally { await h.dispose() }
})
