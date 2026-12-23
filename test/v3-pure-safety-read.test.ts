import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as promises from "node:fs/promises"
import { v3Harness } from "./v3-fixtures"

test("500 streamed chunks perform zero filesystem reads or writes during cached admission", async () => {
  const h = v3Harness()
  const spies: Array<ReturnType<typeof spyOn>> = []
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    let chunks = 0, refused = 0
    const result = h.client.prompt({ sessionId, prompt: [], onUpdate() {
      chunks++
      if (!h.client.sessionUsable(sessionId, "prompt")) refused++
      h.client.assertSessionMode(sessionId)
    } })
    const request = h.processes[0]!.messages.find(m => m.method === "session/prompt")
    const pattern = /^(read|write|append|open|close|stat|lstat|fstat|exists|access|mkdir|mkdtemp|readdir|unlink|rm|rmdir|rename|chmod|realpath|copyFile|truncate)/
    for (const module of [fs, promises]) for (const name of Object.keys(module)) {
      if (pattern.test(name) && typeof (module as any)[name] === "function") spies.push(spyOn(module as any, name))
    }
    for (let i = 0; i < 500; i++) h.processes[0]!.notify("session/update", {
      sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(i) } },
    })
    for (let i = 0; i < 100 && chunks < 500; i++) await new Promise<void>(resolve => setImmediate(resolve))
    const calls = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)
    for (const spy of spies.splice(0)) spy.mockRestore()
    expect(calls).toBe(0)
    expect(chunks).toBe(500)
    expect(refused).toBe(0)
    h.processes[0]!.reply(request.id, { stopReason: "end_turn" })
    await expect(result).resolves.toEqual({ stopReason: "end_turn" })
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally {
    for (const spy of spies) spy.mockRestore()
    await h.dispose()
  }
})
