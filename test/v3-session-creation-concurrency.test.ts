import { expect, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./failure-fixtures"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

test("independent v3 conversations can have session/new requests in flight together", async () => {
  const h = v3Harness()
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const running: Array<Promise<any>> = []
  let release = () => {}, creations = 0
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const sessionId = `concurrent-${++creations}`
      const reply = () => p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      if (creations === 1) release = reply
      else reply()
      return true
    })
    for (const affinity of ["first", "second"]) {
      const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
      running.push(model.doStream({ headers: { "x-session-affinity": affinity }, tools: [{ type: "function", name: "echo", inputSchema: { type: "object" } }],
        prompt: [{ role: "user", content: [{ type: "text", text: affinity }] }] }))
    }
    await new Promise<void>(done => setImmediate(done))
    expect(creations).toBe(2)
    release()
    for (const result of await Promise.all(running)) for await (const part of result.stream) expect(part.type).not.toBe("error")
    const paths = h.processes[0]!.messages.filter(m => m.method === "session/new").map(m => m.params.mcpServers[0].args)
    expect(paths[0]).not.toEqual(paths[1])
  } finally { release(); await Promise.allSettled(running); ready.mockRestore(); await h.dispose() }
})

for (const firstFails of [false, true]) test(`v2 session creation remains serialized and releases after failure=${firstFails}`, async () => {
  const h = failureFixture()
  let release = () => {}, creations = 0
  const running: Array<Promise<any>> = []
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const sessionId = `legacy-${++creations}`
      const reply = () => p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [] } })
      if (creations === 1) release = firstFails
        ? () => p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "injected failure" } }) + "\n") : reply
      else reply()
      return true
    })
    for (const name of ["first", "second"]) running.push(h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath(name)).catch(error => error))
    await new Promise<void>(done => setImmediate(done))
    expect(creations).toBe(1)
    release()
    const results = await Promise.all(running)
    expect(creations).toBe(2)
    expect(results[0] instanceof Error).toBe(firstFails)
    expect(results[1].sessionId).toBe("legacy-2")
  } finally { release(); await Promise.allSettled(running); await h.dispose() }
})
