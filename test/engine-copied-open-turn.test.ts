import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { calls, heldCallsFixture, results, tools, user } from "./held-calls-fixture"
import { engines } from "./session-choice-fixture"
import { deadline } from "./v3-call-fixture"

const transcript = [user("task"), calls("one"), results({ one: { type: "text", value: "HOST OUTPUT" } })]
const copy = { "x-session-affinity": "copy", "x-opencode-session-id": "copy" }

for (const engine of engines) for (const shared of [false, true])
  test(`${engine} answers a copied conversation beside the original's open turn, both on one explicit session=${shared}`, async () => {
    const h = await heldCallsFixture(engine, ["one"])
    try {
      await h.send([user("task")])
      const { sessionId } = h.prompts[0]
      const second = new KiroACPLanguageModel("model", {
        client: h.client, turns: h.turns, stall: { afterMs: 0 }, ...(shared ? { sessionId } : {})
      })
      for (const [index, prompt] of [transcript, [...transcript, user("another question")]].entries()) {
        const result = await deadline(second.doStream({ tools, prompt, headers: copy } as any)), parts: any[] = []
        for await (const part of result.stream) parts.push(part)
        expect(parts.some(part => part.type === "error")).toBe(false)
        expect(h.prompts).toHaveLength(index + 2)
        expect(h.prompts.at(-1).sessionId).not.toBe(sessionId)
        const text = h.prompts.at(-1).prompt[0].text
        if (shared || index === 0) expect(text).toContain("HOST OUTPUT")
        else expect(text).toBe("another question")
        expect(text).not.toContain("Tool execution was cancelled")
      }
      expect(h.client.getIPCServer()!.hasPendingCall("one")).toBe(true)
      expect(h.cancelled).toEqual([])
      const resumed = h.send(transcript)
      expect(await deadline(h.responses.get("one")!)).toEqual({ status: "success", result: "HOST OUTPUT" })
      h.processes[0]!.reply(h.processes[0]!.messages.find(m => m.method === "session/prompt" && m.params.sessionId === sessionId).id, { stopReason: "end_turn" })
      expect((await deadline(resumed)).body).toBe("[tool result resumption]")
    } finally { await h.dispose() }
  })
