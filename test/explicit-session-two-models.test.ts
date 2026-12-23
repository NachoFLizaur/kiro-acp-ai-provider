import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"
import { heldCallsFixture } from "./held-calls-fixture"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5))

for (const engine of engines) for (const kind of ["explicit", "saved"] as const) for (const state of ["held", "streaming"] as const)
  test(`${engine} gives a second model its own session beside a ${state} turn on the ${kind} session`, async () => {
    const h = await heldCallsFixture(engine, ["one"], { requests: state === "held" })
    const shared = affinity("conversation")
    try {
      const running = h.send([user("Original")])
      if (state === "held") await running
      else while (!h.prompts.length) await tick()
      const native = h.prompts[0].sessionId, path = h.lane().filePath, before = readFileSync(path, "utf8")
      const loads = () => h.processes[0]!.messages.filter(m => m.method === "session/load").length, loaded = loads()
      const second = new KiroACPLanguageModel("model", {
        client: h.client, stall: { afterMs: 0 }, ...(kind === "explicit" ? { sessionId: native } : {})
      })
      const headers = kind === "explicit" ? affinity("second") : shared
      expect((await turn(second, { headers, prompt: [user("Second")] })).error).toBeUndefined()
      expect(h.prompts).toHaveLength(2)
      expect(h.prompts[1].sessionId).not.toBe(native)
      expect(loads()).toBe(loaded)
      expect(readFileSync(path, "utf8")).toBe(before)
      if (state === "held") expect(Reflect.get(h.model, "pendingTurns").has(native)).toBe(true)
      else {
        const { id } = h.processes[0]!.messages.find(m => m.method === "session/prompt")
        h.processes[0]!.reply(id, { stopReason: "end_turn" })
        await running
      }
    } finally { await h.dispose() }
  })

for (const engine of engines) test(`${engine} models starting together on one session prompt it once`, async () => {
  const h = sessionFixture(engine)
  let first: any
  h.handle(m => { if (m.method === "session/prompt" && !first) { first = m; return true } })
  try {
    const ask = (text: string) => turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt: [user(text)] })
    const both = Promise.all([ask("one"), ask("two")])
    while (h.prompts().length < 2) await tick()
    h.processes[0]!.reply(first.id, { stopReason: "end_turn" })
    for (const result of await both) expect(result.error).toBeUndefined()
    const ids = h.prompts().map(m => m.params.sessionId)
    expect(ids[0]).toBe("explicit")
    expect(ids[1]).not.toBe("explicit")
    expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
    await turn(h.model({ sessionId: "explicit" }), { headers: affinity("chat"), prompt: [user("one"), assistant("A"), user("three")] })
    expect(h.prompts().at(-1).params.sessionId).toBe("explicit")
  } finally { await h.dispose() }
})
