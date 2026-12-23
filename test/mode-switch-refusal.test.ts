import { expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"

test("a refused v2 mode switch leaves kiro-cli and its running prompt alone", async () => {
  const h = failureFixture({ engine: "v2" })
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession(), kiro = h.processes[0]
    let id = -1
    h.handle(message => message.method === "session/prompt" && (id = message.id, true))
    const prompt = h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }], onUpdate() {} })
    await expect(h.client.setMode(sessionId, "kiro_default")).rejects.toMatchObject({ reason: "agent-isolation" })
    expect(kiro.messages.some((message: any) => message.method === "session/set_mode")).toBe(false)
    expect(h.client.isRunning()).toBe(true)
    kiro.reply(id, { stopReason: "end_turn" })
    expect(await prompt).toMatchObject({ stopReason: "end_turn" })
    expect((await h.client.createSession()).sessionId).toBeTruthy()
  } finally { await h.dispose() }
})
