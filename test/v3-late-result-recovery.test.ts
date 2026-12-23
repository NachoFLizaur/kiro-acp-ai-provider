import { expect, test } from "bun:test"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"

const history = [user("task"), calls("image"), results({ image: { type: "content", value: [{ type: "text", text: "IMAGE TEXT" }, PNG] } })]
const image = { type: "image", data: PNG.data, mimeType: PNG.mediaType }

for (const settled of [false, true]) for (const partial of ["", "PARTIAL ANSWER"])
  test(`a replacement session gets results and images once, settled=${settled}, partial answer=${!!partial}`, async () => {
    const h = await heldCallsFixture("v3", ["image"])
    try {
      await h.send([user("task")])
      if (settled) { h.settle(); await new Promise<void>(resolve => setImmediate(resolve)) }
      h.next((message, process) => {
        const { sessionId } = message.params
        if (h.prompts.length > 2) return process.reply(message.id, { stopReason: "end_turn" })
        if (partial) process.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: partial } } })
        process.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      })
      const { parts } = await h.send(history)
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(h.prompts).toHaveLength(3)
      expect(h.prompts[2].sessionId).not.toBe(h.prompts[1].sessionId)
      const [text, ...images] = h.prompts[2].prompt
      expect(text.text.split("IMAGE TEXT")).toHaveLength(2)
      expect(images).toEqual([image])
      if (partial) expect(text.text.split(partial)).toHaveLength(2)
    } finally { await h.dispose() }
  })
