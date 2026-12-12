import { expect, test } from "bun:test"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const sensitive of [false, true]) test(`buffered notifications use the live error boundary: sensitive=${sensitive}`, async () => {
  const failure = new Error("consumer callback failed")
  const h = v3Harness({ onExtension: () => { throw failure } })
  h.client.addToolsReadyListener(() => { throw failure })
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.notify(sensitive ? "_kiro/tools/didChange" : "_kiro/notice", { sessionId: "buffered", tags: [] })
    p.reply(m.id, { sessionId: "buffered", modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    if (sensitive) {
      await expect(h.client.createSession()).rejects.toBeInstanceOf(KiroModeError)
      expect(h.client.getResidentSession("buffered")).toBeUndefined()
    } else {
      const session = await h.client.createSession()
      await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
      expect(h.client.getResidentSession(session.sessionId)).toBeDefined()
    }
  } finally { await h.dispose() }
})
