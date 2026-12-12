import { expect, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { existsSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { failureFixture } from "./v3-failure-fixtures"

for (const failure of ["reply", "after-create"]) test(`refused fresh sessions are closed and forgotten: ${failure}`, async () => {
  const h = failureFixture({ engine: "v3" })
  let attempts = 0
  const paths: string[] = []
  let restore = () => {}
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const bridge = m.params.mcpServers[0]
    paths.push(bridge.args[bridge.args.indexOf("--tools") + 1])
    p.reply(m.id, { sessionId: `refused-${++attempts}`, modes: { currentModeId: failure === "reply" ? "vibe" : h.client.getAgentName(), availableModes: [] },
      configOptions: [{ id: "model", currentValue: "model", options: [] }] })
    return true
  })
  try {
    await h.client.start()
    unlinkSync(join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`))
    if (failure === "after-create") {
      const create = h.client.createSessionWithToolsPath
      const spy = spyOn(h.client, "createSessionWithToolsPath").mockImplementation(async path => {
        const session = await create.call(h.client, path)
        h.processes[0].notify("session/update", { sessionId: session.sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
        return session
      })
      restore = () => spy.mockRestore()
    }
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const options = { headers: { "x-session-affinity": "fresh" }, tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
      prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "hello" }] }] }
    for (let i = 0; i < 3; i++) await expect(model.doStream(options)).rejects.toBeInstanceOf(KiroModeError)
    const messages = h.processes[0].messages
    expect(messages.filter((m: any) => m.method === "session/close").map((m: any) => m.params.sessionId)).toEqual(
      Array.from({ length: failure === "reply" ? 6 : 3 }, (_, index) => `refused-${index + 1}`))
    expect(messages.filter((m: any) => m.method === "session/prompt")).toHaveLength(0)
    expect(paths.every(path => !existsSync(path))).toBe(true)
    for (const name of ["sessions", "ownedSessions", "sessionMcpEntries", "sessionBridgePaths", "sessionSafety", "sessionToolsFiles"]) {
      expect(Reflect.get(h.client, name).size).toBe(0)
    }
  } finally { restore(); await h.dispose() }
})
