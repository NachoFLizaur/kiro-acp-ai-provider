import { expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { failureFixture } from "./v3-failure-fixtures"

for (const failure of ["bridge", "mode-repair"]) test(`recovery replaces the readable bridge after ${failure}`, async () => {
  const h = failureFixture({ engine: "v3" })
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const paths: string[] = []
  h.handle((message, proc) => {
    if (failure === "mode-repair" && (message.method === "session/load" || message.method === "session/set_mode")) {
      proc.reply(message.id, { sessionId: "session-1", modes: { currentModeId: "vibe" }, configOptions: [{ id: "model", currentValue: "model", options: [] }] })
      return true
    }
    if (message.method !== "session/new") return
    const bridge = message.params.mcpServers[0]
    const path = bridge.args[bridge.args.indexOf("--tools") + 1]
    paths.push(path)
    if (!existsSync(path)) {
      proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -1, message: "Missing replacement bridge" } }) + "\n")
      return true
    }
    expect(JSON.parse(readFileSync(path, "utf8")).tools[0].name).toBe("echo")
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const send = async () => { for await (const _part of (await model.doStream({ headers: { "x-session-affinity": "recover" }, tools: [{ type: "function", name: "echo", inputSchema: {} }], prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })).stream) {} }
  try {
    await send()
    const server = Reflect.get(h.client, "sessionMcpEntries").get("session-1")[0].name
    if (failure === "bridge") h.processes[0].notify("_kiro/mcp/status", { sessionId: "session-1", servers: [{ name: server, status: "failed" }] })
    else h.processes[0].notify("session/update", { sessionId: "session-1", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await send()
    expect(paths).toHaveLength(2)
    expect(paths[1]).not.toBe(paths[0])
    expect(existsSync(paths[0]!)).toBe(false)
    expect(h.client.getResidentSession("session-1")).toBeUndefined()
  } finally { ready.mockRestore(); await h.dispose() }
})
