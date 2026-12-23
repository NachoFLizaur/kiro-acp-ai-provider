import { expect, test } from "bun:test"
import { calls, heldCallsFixture, results, user } from "./held-calls-fixture"

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 10))
const say = (process: any, sessionId: string, text: string, sessionUpdate = "agent_message_chunk") =>
  process.notify("session/update", { sessionId, update: { sessionUpdate, content: { text } } })

test("text Kiro wrote after a call is shown once, before the answer to its late result", async () => {
  const h = await heldCallsFixture("v3", ["c1"])
  try {
    await h.send([user("task")])
    say(h.processes[0], h.prompts[0].sessionId, "thinking", "agent_thought_chunk")
    say(h.processes[0], h.prompts[0].sessionId, "Meanwhile.")
    h.settle(); await tick()
    h.next((message, process) => {
      say(process, message.params.sessionId, "Done.")
      process.reply(message.id, { stopReason: "end_turn" })
    })
    const history = [user("task"), calls("c1"), results({ c1: { type: "text", value: "R" } })]
    const { parts } = await h.send(history)
    expect(parts.filter(part => /^(text|reasoning)-/.test(part.type)).map(part => part.delta ?? part.type)).toEqual([
      "reasoning-start", "thinking", "text-start", "Meanwhile.", "reasoning-end", "text-end", "text-start", "Done.", "text-end",
    ])
    expect(h.prompts[1].prompt[0].text).not.toContain("Meanwhile.")
    const next = await h.send([...history, { role: "assistant", content: [{ type: "text", text: "Meanwhile.Done." }] }, user("next")])
    expect(JSON.stringify(next.parts)).not.toContain("Meanwhile.")
  } finally { await h.dispose() }
})
