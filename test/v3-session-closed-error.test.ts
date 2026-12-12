import { expect, test } from "bun:test"
import { KiroACPError, KIRO_SESSION_CLOSED_REASON } from "../src/index"
import { KiroModeError } from "../src/kiro-engine"
import { v3Harness } from "./v3-fixtures"

for (const operation of ["clear", "close"]) test(`${operation} reports session closure without a mode failure`, async () => {
  const h = v3Harness()
  h.handle(m => m.method === "session/prompt")
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const running = h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    if (operation === "clear") await h.client.executeCommand(sessionId, "clear")
    else await h.client.closeSession(sessionId)
    const error = await running
    expect(error).toBeInstanceOf(KiroACPError)
    expect(error).not.toBeInstanceOf(KiroModeError)
    expect(error.data.reason).toBe(KIRO_SESSION_CLOSED_REASON)
    expect(error.message).toBe("Kiro session was closed")
  } finally { await h.dispose() }
})
