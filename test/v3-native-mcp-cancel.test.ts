import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { failureFixture } from "./v3-failure-fixtures"

test("MCP notifications/cancelled retires only the call and leaves the Kiro session resident", async () => {
  const h = failureFixture({ engine: "v3" })
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    await h.client.start()
    const server = h.client.getIPCServer()!, path = h.client.createSessionToolsFilePath("native-cancel")
    writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }], ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn" }))
    const session = await h.client.createSessionWithToolsPath(path)
    let callId = "", promptId = -1
    server.getLaneRouter().register(session.sessionId, call => { callId = call.callId }, path, "turn")
    h.handle(m => { if (m.method === "session/prompt") { promptId = m.id; return true } })
    let settled = false
    const prompt = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).then(value => { settled = true; return value })
    proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    const replies = new Map<number, unknown>()
    const reading = (async () => {
      const reader = proc!.stdout.getReader(), decoder = new TextDecoder(); let buffer = ""
      for (;;) { const chunk = await reader.read(); if (chunk.done) break; buffer += decoder.decode(chunk.value, { stream: true }); let end: number
        while ((end = buffer.indexOf("\n")) >= 0) { const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1); if (typeof message.id === "number") replies.set(message.id, message) }
      }
    })()
    const send = (message: unknown) => { proc!.stdin.write(JSON.stringify(message) + "\n"); proc!.stdin.flush() }
    const wait = async (ready: () => boolean) => { for (let i = 0; i < 500 && !ready(); i++) await Bun.sleep(2); expect(ready()).toBe(true) }
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }); await wait(() => replies.has(1))
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: {} } }); await wait(() => !!callId)
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } }); await wait(() => server.hasRetiredCall(callId))
    expect(settled).toBe(false)
    h.processes[0].reply(promptId, { stopReason: "end_turn" }); await prompt
    expect(h.client.getResidentSession(session.sessionId)?.sessionId).toBe(session.sessionId)
    expect(replies.has(2)).toBe(false)
    proc.kill(); await proc.exited; await reading
  } finally { proc?.kill(); await h.dispose() }
})
