import { expect, test } from "bun:test"
import { KiroACPConnectionError, KiroACPError } from "../src/acp-client"
import { affinity, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const request = { headers: affinity("chat"), prompt: [user("hi")] }

test("v2 reports leaving the private agent with its connection error", async () => {
  const h = sessionFixture("v2")
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.notify("session/update", {
      sessionId: m.params.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "kiro_default" }
    })
    return true
  })
  try {
    const { error } = await turn(h.model(), request)
    expect(error).toBeInstanceOf(KiroACPConnectionError)
    expect(error.reason).toBe("agent-isolation")
  } finally { await h.dispose() }
})

for (const engine of engines) test(`${engine} reports an oversized message with its connection error`, async () => {
  const h = sessionFixture(engine)
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.stdout.write("x".repeat(9 * 1024 * 1024) + "\n")
    return true
  })
  try {
    const { error } = await turn(h.model(), request)
    expect(error).toBeInstanceOf(KiroACPConnectionError)
    expect(error.reason).toBe("acp-frame-too-large")
  } finally { await h.dispose() }
}, 20_000)

for (const engine of engines) test(`${engine} keeps the code and data of a prompt that Kiro refused`, async () => {
  const h = sessionFixture(engine)
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    p.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Model overloaded", data: { reason: "overloaded" } }
    }) + "\n")
    return true
  })
  try {
    const { error } = await turn(h.model(), request)
    expect(error).toBeInstanceOf(KiroACPError)
    expect({ code: error.code, data: error.data }).toEqual({ code: -32000, data: { reason: "overloaded" } })
    expect(error.message).toContain("Model overloaded")
  } finally { await h.dispose() }
})
