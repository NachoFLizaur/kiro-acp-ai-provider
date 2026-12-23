import { expect, test } from "bun:test"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const image = { type: "content", value: [PNG] }
const history = [user("task"), calls("image"), results({ image })]
const cancelledResult = { status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" }

for (const engine of ["v2", "v3"] as const) {
  test(`${engine} a tool called after an image hand-over reaches the host and gets its result`, async () => {
    const h = await heldCallsFixture(engine, ["image"])
    try {
      await h.send([user("task")])
      h.next((_, process) => { h.announce(["next"], process); void h.hold("next") })
      const followUp = await deadline(h.send(history), 4000)
      expect(followUp.parts.filter(part => part.type === "tool-call").map(part => part.toolCallId)).toEqual(["next"])
      void h.responses.get("next")!.then(() => h.settle())
      const { parts } = await deadline(h.send([...history, calls("next"), results({ next: { type: "text", value: "NEXT OUTPUT" } })]), 4000)
      expect(await h.responses.get("next")).toEqual({ status: "success", result: "NEXT OUTPUT" })
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
      expect(h.cancelled).toEqual([])
    } finally { await h.dispose() }
  })

  for (const stage of ["first prompt", "image follow-up"]) {
    test(`${engine} a user cancellation of the ${stage} refuses late calls and late results`, async () => {
      const h = await heldCallsFixture(engine, ["image"])
      try {
        await h.send([user("task")])
        let prompt = history, held = "image"
        if (stage === "image follow-up") {
          h.next((_, process) => { h.announce(["next"], process); void h.hold("next") })
          await deadline(h.send(history), 4000)
          prompt = [...history, calls("next"), results({ next: { type: "text", value: "LATE OUTPUT" } })]
          held = "next"
        }
        const lane = h.lane(), prompts = h.prompts.length
        expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
        expect(await h.responses.get(held)).toEqual(cancelledResult)
        expect(await h.hold("late", lane)).toEqual(cancelledResult)
        h.client.getIPCServer()!.resolveToolResult({ callId: held, result: "LATE OUTPUT" })
        const { parts } = await deadline(h.send(prompt), 4000)
        expect(parts.some(part => part.type === "tool-call" || part.type === "text-delta")).toBe(false)
        expect(h.prompts).toHaveLength(prompts)
        expect(await h.hold("later", lane)).toEqual(cancelledResult)
      } finally { await h.dispose() }
    })
  }
}
