import { expect, test } from "bun:test"
import { compatibleContinuation, continuationIdentityMatches } from "../src/continuation-history"
import { lostTurnFixture } from "./v3-lost-turn-fixture"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const pair = (id: string): any[] => [
  { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "echo", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: "r" } }] }
]

test("a history too long to fingerprint is replayed and its waiting turn is cancelled", async () => {
  const old = Array.from({ length: 2100 }, (_, index) => pair(`old-${index}`)).flat()
  const h = await lostTurnFixture({}, undefined, [user("start"), ...old, user("query")])
  try {
    const owner = Reflect.get(h.model, "pendingTurns").get(h.previous)
    expect(owner.continuationHistory).toBeNull()
    const wrong = structuredClone(h.history)
    wrong.at(-2).content[0].input = { key: "other" }
    expect(continuationIdentityMatches(undefined, wrong, owner.pendingToolCalls, ["host-call"])).toBe(false)
    expect(compatibleContinuation(undefined, h.history, owner.pendingToolCalls, ["host-call"])).toBe(false)
    const result = await h.model.doStream({ tools: h.tools, prompt: h.history })
    for await (const _ of result.stream) {}
    expect(result.request?.body).toContain("HOST_RESULT")
    expect(owner.promptAbort.signal.aborted).toBe(true)
    expect(Reflect.get(h.model, "pendingTurns").has(h.previous)).toBe(false)
    expect((await h.held()).status).toBe("error")
  } finally { await h.dispose() }
})
