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

test("a task too large to stay beside a later message keeps its beginning and its place", () => {
  const text = render([user("OLD"), { role: "assistant", content: [{ type: "text", text: "done" }] },
    user(`THE_TASK ${"t".repeat(7000)}`), ...rounds(4), user("ALSO_THIS"), ...rounds(4, "d")])
  const task = text.match(/User: THE_TASK t+\n\[Replay message truncated\.\]/)?.[0] ?? ""
  expect(task.length).toBeGreaterThan(1500)
  expect(text.indexOf(task)).toBeLessThan(text.indexOf("User: ALSO_THIS"))
  expect(text).toContain("User: ALSO_THIS")
  expect(text).toContain('look {"i":3}')
  expect(text).toContain('look {"i":2}')
  expect(text.length).toBeLessThanOrEqual(8000)
})

test("a task that fits beside the newest result stays whole", () => {
  const task = `THE_TASK ${"t".repeat(3000)}`
  const text = render([user(task), ...rounds(10), user("ALSO_THIS"), ...rounds(1, "d")])
  expect(text).toContain(`User: ${task}\n\n[Earlier conversation truncated.]`)
  expect(text).toContain('look {"i":0}')
})

test("several messages of one turn share the room, the short ones whole", () => {
  const text = render([user(`FIRST ${"a".repeat(5000)}`), ...rounds(5), user("SHORT"), ...rounds(5, "d"),
    user(`THIRD ${"b".repeat(5000)}`), ...rounds(5, "e"), user("ALSO_THIS"), ...rounds(5, "f")])
  expect(["User: FIRST a", "User: SHORT\n", "User: THIRD b", "User: ALSO_THIS\n"].map(item => text.indexOf(item)).every(
    (at, index, all) => at > (all[index - 1] ?? 0))).toBe(true)
  expect(text.length).toBeLessThanOrEqual(8000)
})

test("a message sent while a tool ran survives when the call and its result are dropped", () => {
  const [call, result] = rounds(1, "c")
  const text = render([user("THE_TASK"), call, user("STEERED"), result, ...rounds(30, "d"), user("ALSO_THIS"), ...rounds(5, "e")])
  expect(text).toContain("User: THE_TASK\n\n[Earlier conversation truncated.]\n\nUser: STEERED\n\n[Earlier conversation truncated.]")
})

test("a task is not the reason for a refusal while its truncation marker fits", () => {
  const outcome = (prompt: any[]) => {
    try { return render(prompt) } catch (error: any) { return error.data.reason as string }
  }
  let compared = 0
  for (let size = 6000; size < 7950; size++) {
    const later = [user("q".repeat(size)), ...rounds(1, "d")]
    const alone = outcome(later)
    if (alone.startsWith("replay-") || alone.length > 8000 - 40) continue
    const text = outcome([user("t".repeat(7000)), ...rounds(1), ...later])
    expect(text).not.toStartWith("replay-")
    expect(text.length).toBeLessThanOrEqual(8000)
    expect(text).toMatch(/(User: ?t*\n\[Replay message|\[Earlier conversation) truncated\.\]/)
    compared++
  }
  expect(compared).toBeGreaterThan(1000)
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
