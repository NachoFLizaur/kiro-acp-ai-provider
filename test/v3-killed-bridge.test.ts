import { expect, spyOn, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { failureFixture } from "./v3-failure-fixtures"
import { KiroBridgeError } from "../src/kiro-engine"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"

test("SIGKILL during a real bridge call fails its session without a status notification", async () => {
  const h = failureFixture({ engine: "v3" })
  let proc: ReturnType<typeof Bun.spawn> | undefined
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  try {
    await h.client.start()
    const server = h.client.getIPCServer()!, path = h.client.createSessionToolsFilePath("killed")
    writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }], ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn" }))
    const session = await h.client.createSessionWithToolsPath(path)
    let callId = ""
    server.getLaneRouter().register(session.sessionId, call => { callId = call.callId }, path, "turn")
    h.handle(message => message.method === "session/prompt")
    let settled = false
    const prompt = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).then(value => { settled = true; return value }, error => { settled = true; return error })
    proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } }) + "\n"); proc.stdin.flush()
    for (let i = 0; i < 500 && !callId; i++) await Bun.sleep(2)
    expect(callId).not.toBe("")
    proc.kill("SIGKILL"); await proc.exited
    for (let i = 0; i < 500 && !settled; i++) await Bun.sleep(2)
    expect(settled).toBe(true)
    expect(await prompt).toBeInstanceOf(KiroBridgeError)
    expect(h.client.getResidentSession(session.sessionId)).toBeUndefined()
    h.handle(() => false)
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: session.sessionId, stall: { afterMs: 0 } })
    for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "killed" }, tools: [{ type: "function", name: "echo", inputSchema: {} }], prompt: [{ role: "user", content: [{ type: "text", text: "recover" }] }] })).stream) {}
    const next = h.client.getSessionToolsFilePath("session-2")!
    expect(next).not.toBe(path)
    expect(JSON.parse(readFileSync(next, "utf8")).tools[0].name).toBe("echo")
  } finally { ready.mockRestore(); proc?.kill(); await h.dispose() }
})
