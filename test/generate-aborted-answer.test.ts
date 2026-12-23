import { expect, test } from "bun:test"
import { engines, sessionFixture, user } from "./session-choice-fixture"

for (const engine of engines) test(`${engine}: doGenerate rejects an aborted request although Kiro ends its prompt normally`, async () => {
  const h = sessionFixture(engine), abort = new AbortController(), reason = new Error("stopped")
  let id = 0
  h.handle((m, p) => {
    if (m.method === "session/prompt") {
      id = m.id
      p.notify("session/update", {
        sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial" } }
      })
      setTimeout(() => abort.abort(reason), 10)
      return true
    }
    if (m.method === "session/cancel") { p.reply(id, { stopReason: "end_turn" }); return true }
  })
  try {
    await expect(h.model().doGenerate({ prompt: [user("hi")], abortSignal: abort.signal })).rejects.toBe(reason)
  } finally { await h.dispose() }
})
