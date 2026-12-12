import { expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

for (const sensitive of [false, true]) test(`buffered notifications use the live error boundary: sensitive=${sensitive}`, async () => {
  const failure = new Error("consumer callback failed")
  const h = v3Harness({ onExtension: () => { throw failure } })
  let attempts = 0
  h.client.addToolsReadyListener(() => { throw failure })
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const sessionId = `buffered-${++attempts}`
    p.notify(sensitive ? "_kiro/tools/didChange" : "_kiro/notice", { sessionId, tags: [] })
    p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
    return true
  })
  try {
    await h.client.start()
    if (sensitive) {
      await expect(h.client.createSession()).rejects.toBeInstanceOf(KiroModeError)
      expect(h.client.getResidentSession("buffered-1")).toBeUndefined()
      expect(h.client.getResidentSession("buffered-2")).toBeUndefined()
    } else {
      const session = await h.client.createSession()
      await h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })
      expect(h.client.getResidentSession(session.sessionId)).toBeDefined()
    }
  } finally { await h.dispose() }
})
