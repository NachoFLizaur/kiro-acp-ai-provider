import { afterEach, expect, test } from "bun:test"
import { readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

for (const engine of ["v2", "v3"] as const)
  test(`${engine}: a finished tool result is sent again after another session fails isolation`, async () => {
    const h = v3Harness({ engine })
    cleanups.push(() => h.dispose())
    let held: Promise<unknown> | undefined
    h.handle((m, p) => {
      if (engine === "v2" && m.params?.mcpServers?.length) {
        const source = `mcp:${m.params.mcpServers[0].name}`
        setTimeout(() => p.notify("_kiro.dev/commands/available", { sessionId: "session-1", tools: [{ name: "echo", source }] }), 5)
      }
      if (m.method !== "session/prompt" || held) return
      const { sessionId } = m.params, server = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0]
      const path = server.args[server.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
      p.notify("session/update", { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "kiro-call", title: "echo", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: server.name } } } })
      p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
      held = fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
        body: JSON.stringify({ callId: "host-call", toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration }) }).catch(() => {})
      return true
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
    const headers = { "x-session-affinity": "chat" }
    const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
    const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "Call echo" }] }]
    for await (const part of (await model.doStream({ tools, headers, prompt })).stream) expect(part.type).not.toBe("error")

    const stray = join(Reflect.get(h.client, "privateSessionDirectory").directory, "stray")
    writeFileSync(stray, "")
    await expect(h.client.createSession()).rejects.toThrow("Private session cwd")
    unlinkSync(stray)
    await deadline(Reflect.get(h.client, "agentTeardown"))

    const before = h.processes.flatMap(p => p.messages).length
    prompt.push({ role: "assistant", content: [{ type: "tool-call", toolCallId: "host-call", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "host-call", toolName: "echo", output: { type: "text", value: "HOST_RESULT" } }] })
    for await (const part of (await model.doStream({ tools, headers, prompt })).stream) expect(part.type).not.toBe("error")
    const sent = h.processes.flatMap(p => p.messages).slice(before).filter(m => m.method === "session/prompt")
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent)).toContain("HOST_RESULT")
    await held
  })
