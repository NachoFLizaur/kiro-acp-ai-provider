import { expect, test } from "bun:test"
import { KiroACPLanguageModel, formatConversationReplay } from "../src/kiro-acp-model"
import { steeringLedgerFor } from "../src/steering-ledger"
import { failureFixture } from "./failure-fixtures"
import { v3Harness } from "./v3-fixtures"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const rounds = (count: number, id = "c"): any[] => Array.from({ length: count }, (_, i) => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: `${id}${i}`, toolName: "look", input: { i } }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: `${id}${i}`, toolName: "look", output: { type: "text", value: "r".repeat(500) } }] },
]).flat()
const media: any = { role: "user", content: [
  { type: "text", text: "Attached media from tool result:" }, { type: "file", mediaType: "image/png", data: "aW1n" }
] }
const render = (prompt: any[]) => formatConversationReplay(prompt, undefined, 0, { contextWindow: 2000 })

test("a cut replay that ends in a tool image keeps the task", () => {
  const text = render([user("OLD"), { role: "assistant", content: [{ type: "text", text: "a".repeat(5000) }] }, user("THE_TASK"), ...rounds(40), media])
  expect(text).toContain("User: THE_TASK")
  expect(text).toContain("Images returned by your last tool calls:")
  expect(text).not.toContain("OLD")
})

test("a cut replay keeps the task that a message sent during the turn belongs to", () => {
  const text = render([user("THE_TASK"), ...rounds(40), user("ALSO_THIS"), ...rounds(40, "d")])
  expect(text).toContain("User: THE_TASK")
  expect(text).toContain("User: ALSO_THIS")
  expect(text.length).toBeLessThanOrEqual(8000)
})

test("an oversized task before a later message gives way instead of refusing the replay", () => {
  const text = render([user("t".repeat(7000)), ...rounds(4), user("ALSO_THIS"), ...rounds(4, "d")])
  expect(text).toContain("User: ALSO_THIS")
  expect(text).toContain('look {"i":3}')
  expect(text).toContain('look {"i":2}')
  expect(text.length).toBeLessThanOrEqual(8000)
})

for (const engine of ["v2", "v3"]) test(`${engine}: a message delivered to a lost session survives in its replacement`, async () => {
  const h: any = engine === "v2" ? failureFixture() : v3Harness()
  try {
    steeringLedgerFor(h.client).record(
      "affinity:conv", { index: 3, text: "STEER_NOW", textOnly: true }, h.client, "lost-session", "delivered")
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 2000, stall: { afterMs: 0 } })
    const prompt = [user("THE_TASK"), ...rounds(1), user("STEER_NOW"), ...rounds(30, "d")]
    for await (const _ of (await model.doStream({ headers: { "x-session-affinity": "conv" }, prompt })).stream) {}
    const text = h.processes.flatMap((p: any) => p.messages).find((m: any) => m.method === "session/prompt").params.prompt[0].text
    expect(text).toContain("User: STEER_NOW")
    expect(text).toContain("User: THE_TASK")
  } finally { await h.dispose() }
})
