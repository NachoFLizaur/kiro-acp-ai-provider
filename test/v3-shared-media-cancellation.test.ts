import { expect, test } from "bun:test"
import { heldCallsFixture, calls, results, user } from "./held-calls-fixture"

const media = (data: string) => ({ role: "user", content: [
  { type: "text", text: "Attached media from tool result:" }, { type: "file", data, mediaType: "image/png" }
] })
const attached = { type: "text", value: "Media attached in the following user message." }

for (const split of [false, true]) test(`media shared with a cancelled result is dropped, results in separate messages=${split}`, async () => {
  const h = await heldCallsFixture("v3", ["cancelled", "good"])
  try {
    await h.send([user("task")])
    h.client.getIPCServer()!.cancelToolCall("cancelled")
    h.next((message, process) => process.reply(message.id, { stopReason: "end_turn" }))
    void h.responses.get("good")!.then(() => h.settle())
    const output = split
      ? [results({ cancelled: attached }), results({ good: attached })]
      : [results({ cancelled: attached, good: attached })]
    const { parts } = await h.send([user("task"), calls("cancelled", "good"), ...output, media("c2hhcmVk")])
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(JSON.stringify(h.prompts)).not.toContain("c2hhcmVk")
  } finally { await h.dispose() }
})

test("media of a later tool step survives an earlier cancelled result", async () => {
  const h = await heldCallsFixture("v3", ["cancelled", "good"])
  try {
    await h.send([user("task")])
    h.client.getIPCServer()!.cancelToolCall("cancelled")
    await h.send([user("task"), calls("cancelled", "good"), results({ cancelled: attached }), media("Zmlyc3Q="),
      results({ good: attached }), media("c2Vjb25k")])
    expect(JSON.stringify(h.prompts)).not.toContain("Zmlyc3Q=")
    expect(JSON.stringify(h.prompts)).toContain("c2Vjb25k")
  } finally { await h.dispose() }
})
