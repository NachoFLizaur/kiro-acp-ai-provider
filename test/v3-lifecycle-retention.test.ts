import { expect, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

test("model churn prunes dead observers and shutdown releases registrations", async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    const observers = Reflect.get(h.client, "sessionObservers") ?? Reflect.get(h.client, "sessionReplacementListeners")
    for (let i = 0; i < 100; i++) observers.add({ deref: () => undefined })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    expect(observers.size).toBe(1)
    await h.client.stop()
    expect(observers.size).toBe(0)
    for await (const _part of (await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {}
    expect(observers.size).toBe(1)
  } finally { await h.dispose() }
})

test("ordinary abandonment removes model affinity metadata", async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "abandoned" }, prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {}
    const sessionId = h.processes[0].messages.find((m: any) => m.method === "session/prompt").params.sessionId
    expect(Reflect.get(model, "sessionAffinities").has(sessionId)).toBe(true)
    await h.client.abandonSession(sessionId)
    expect(Reflect.get(model, "sessionAffinities").has(sessionId)).toBe(false)
  } finally { await h.dispose() }
})

test("configured-session supersession retains only its newest 64 affinity keys", async () => {
  const h = failureFixture({ engine: "v3" })
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: "configured", stall: { afterMs: 0 } })
    for (let i = 0; i < 65; i++) Reflect.get(model, "supersedeConfiguredSession").call(model, "configured", `affinity-${i}`)
    expect(Reflect.get(model, "configuredSession").call(model, "affinity-0")).toBe("configured")
    for (let i = 1; i < 65; i++) expect(Reflect.get(model, "configuredSession").call(model, `affinity-${i}`)).toBeUndefined()
    Reflect.get(model, "supersedeConfiguredSession").call(model, "configured", "affinity-0")
    expect(Reflect.get(model, "configuredSession").call(model, "affinity-1")).toBe("configured")
    expect(Reflect.get(model, "configuredSession").call(model, "affinity-0")).toBeUndefined()
  } finally { await h.dispose() }
})
