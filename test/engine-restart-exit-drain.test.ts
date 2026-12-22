import { expect, test } from "bun:test"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) test(`${engine}: a restart lets output read before the exit settle its prompt`, async () => {
  const h = v3Harness({ engine })
  try {
    let restarted: Promise<unknown> | undefined
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || restarted) return
      const { sessionId } = m.params
      const frames: object[] = Array.from({ length: 200 }, () => ({ method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } } } }))
      frames.push({ id: m.id, result: { stopReason: "end_turn" } })
      p.stdout.write(frames.map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""))
      p.exit(1)
      restarted = h.client.start()
      return true
    })
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    let text = ""
    const prompt = h.client.prompt({ sessionId, prompt: [], onUpdate: (update: any) => { text += update.content.text } })
    expect((await deadline(prompt)).stopReason).toBe("end_turn")
    expect(text).toBe(".".repeat(200))
    await deadline(restarted!)
    expect(h.client.isRunning()).toBe(true)
  } finally { await h.dispose() }
})
