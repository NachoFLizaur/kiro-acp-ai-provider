import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("a kept turn is retained and marked failed when its session is invalidated", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const { KiroACPLanguageModel } = await import("../src/kiro-acp-model")
  const h = v3Harness()
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const turn: any = { promptAbort: new AbortController(), pendingToolCalls: new Map() }
    Reflect.get(model, "pendingTurns").set("s", turn)
    Reflect.get(model, "onSessionRetired")("s", true)
    expect(Reflect.get(model, "pendingTurns").get("s")).toBe(turn)
    expect(turn.promptAbort.signal.aborted).toBe(false)
    expect(turn.failure?.modeCause).toBe("closed-session")
  } finally { await h.dispose() }
})
