import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { loadPersistedSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"
import { deadline, mcpProcess } from "./v3-call-fixture"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)

test("a confirmed v2 replacement closes only its idle superseded SDK bridge", async () => {
  const h = v3Harness({ engine: "v2" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true), headers = { "x-session-affinity": "conversation" }
  const options = {
    headers,
    tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]
  }
  let oldBridge: ReturnType<typeof mcpProcess> | undefined, newBridge: ReturnType<typeof mcpProcess> | undefined
  try {
    for await (const _ of (await model.doStream(options)).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const oldPath = Reflect.get(model, "sessionToolsFiles").get(previous).filePath
    oldBridge = mcpProcess(oldPath)
    await oldBridge.request("initialize").response
    for await (const _ of (await model.doStream({ ...options, headers: { ...headers, "x-session-reset": "true" } })).stream) {}
    const replacement = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    expect(replacement).not.toBe(previous)
    expect(await deadline(oldBridge.proc.exited, 2000)).toBe(0)
    expect(existsSync(oldPath)).toBe(false)
    const path = Reflect.get(model, "sessionToolsFiles").get(replacement).filePath
    newBridge = mcpProcess(path)
    await newBridge.request("initialize").response
    expect(newBridge.proc.exitCode).toBeNull()
    expect(h.processes[0]!.messages.some(message => message.method === "session/close")).toBe(false)
  } finally { ready.mockRestore(); await oldBridge?.dispose(); await newBridge?.dispose(); await h.dispose() }
})

test("v2 does not retire a bridge while its native prompt still owns it", async () => {
  const h = v3Harness({ engine: "v2" })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle(message => message.method === "session/prompt")
    const running = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    expect(h.client.retireLegacyBridge(session.sessionId)).toBe(false)
    await h.client.stop()
    await running
  } finally { await h.dispose() }
})

for (const guard of ["prompt", "pending call", "unowned file", "shared file", "missing lifecycle flag"] as const) test(`legacy retirement preserves a bridge with ${guard}`, async () => {
  const h = v3Harness({ engine: "v2" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  let pending: Promise<Response> | undefined, running: Promise<unknown> | undefined, promptId = 0
  try {
    for await (const _ of (
      await model.doStream({
        headers: { "x-session-affinity": "guard" },
        tools: [{ type: "function", name: "echo", inputSchema: {} }],
        prompt: [{ role: "user", content: [{ type: "text", text: "query" }] }]
      })
    ).stream) {
    }
    const id = loadPersistedSession(h.cwd, "guard")!.kiroSessionId
    const entries = Reflect.get(h.client, "sessionMcpEntries"), entry = entries.get(id)[0]
    const path = entry.args[entry.args.indexOf("--tools") + 1], owned = Reflect.get(h.client, "sessionToolsFiles") as Set<string>
    const file = JSON.parse(readFileSync(path, "utf8")), server = h.client.getIPCServer()!
    if (guard === "prompt") {
      h.handle(message => { if (message.method === "session/prompt") { promptId = message.id; return true } })
      running = h.client.prompt({ sessionId: id, prompt: [], onUpdate() {} })
      expect(server.hasPendingLane(path)).toBe(false)
    } else if (guard === "pending call") {
      server.getLaneRouter().register(id, () => {}, path)
      pending = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
        method: "POST",
        headers: { authorization: `Bearer ${server.getSecret()}` },
        body: JSON.stringify({ callId: "held", toolName: "echo", args: {}, laneId: path })
      })
      for (let i = 0; !server.hasPendingCall("held") && i < 100; i++) await Bun.sleep(1)
      expect(server.hasPendingLane(path)).toBe(true)
    } else if (guard === "unowned file") owned.delete(path)
    else if (guard === "shared file") entries.set("other-owner", [entry])
    else { delete file.retireOnRemoval; writeFileSync(path, JSON.stringify(file)) }
    expect(h.client.retireLegacyBridge(id)).toBe(false)
    expect(existsSync(path)).toBe(true)
    if (guard === "prompt") { h.processes[0]!.reply(promptId, { stopReason: "end_turn" }); await running }
    if (guard === "pending call") { server.resolveToolResult({ callId: "held", result: "ok" }); await pending }
    if (guard === "unowned file") owned.add(path)
    if (guard === "shared file") entries.delete("other-owner")
    if (guard === "missing lifecycle flag") { file.retireOnRemoval = true; writeFileSync(path, JSON.stringify(file)) }
    expect(h.client.retireLegacyBridge(id)).toBe(true)
    expect(existsSync(path)).toBe(false)
  } finally { ready.mockRestore(); await h.dispose(); await pending?.catch(() => {}); await running?.catch(() => {}) }
})
