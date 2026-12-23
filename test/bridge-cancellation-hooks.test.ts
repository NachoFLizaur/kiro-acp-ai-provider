import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const)
  for (const action of ["signal", "turn cancelled", "client close", "bridge gone", "process exit"])
    test(`${engine} reports pending bridge cancellation once on ${action}`, async () => {
      const h = v3Harness({ engine }), provider = createKiroAcp({ cwd: h.cwd, engine, agent: "code" }), client = provider.getClient()
      const notifications: string[] = [], off = provider.onToolCallCancelled(id => notifications.push(id)), abort = new AbortController()
      provider.onToolCallCancelled(() => { throw new Error("listener failure") })
      let promptId = 0
      h.handle((m, p) => {
        if (m.method === "session/prompt") { promptId = m.id; return true }
        if (m.method === "session/cancel") { p.reply(promptId, { stopReason: "cancelled" }); return true }
      })
      let prompt: Promise<unknown> | undefined, held: Promise<Response> | undefined
      try {
        await client.start()
        const server = client.getIPCServer()!, path = client.createSessionToolsFilePath("hooks")
        writeFileSync(path, JSON.stringify({ tools: [{ name: "echo", inputSchema: { type: "object" } }], cwd: h.cwd, ipcPort: server.getPort(), ipcSecret: server.getSecret(), laneGeneration: "turn" }))
        const session = await client.createSessionWithToolsPath(path)
        if (engine === "v3") client.bindBridgeGeneration(session.sessionId, "turn")
        let admitted!: () => void
        const admission = new Promise<void>(resolve => { admitted = resolve })
        server.getLaneRouter().register(session.sessionId, () => admitted(), path, engine === "v3" ? "turn" : undefined)
        const post = (route: string, body: unknown) =>
          fetch(`http://127.0.0.1:${server.getPort()}${route}`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify(body) })
        prompt = client.prompt({ sessionId: session.sessionId, prompt: [], signal: abort.signal, onUpdate() {} }).catch(error => error)
        held = post("/tool/pending", { callId: "held", toolName: "echo", laneId: path, ...(engine === "v3" ? { laneGeneration: "turn" } : {}) })
        await admission
        if (action === "signal") abort.abort()
        if (action === "turn cancelled") h.processes.at(-1)!.reply(promptId, { stopReason: "cancelled" })
        if (action === "client close") await client.stop()
        if (action === "process exit") h.processes.at(-1)!.exit(1)
        if (action === "bridge gone") await post("/tool/cancel", { callId: "held", reason: "bridge-closed", laneId: path, laneGeneration: "turn" })
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(notifications).toEqual(["held"])
        expect((await (await held).json() as any).code).toBe(engine === "v2" && action === "client close" ? "SERVER_SHUTDOWN" : "TOOL_CANCELLED")
        server.resolveToolResult({ callId: "held", result: "late" })
        server.cancelToolCall("held")
        expect(notifications).toEqual(["held"])
      } finally { off(); await provider.shutdown(); await h.dispose(); await prompt; await held?.catch(() => {}) }
    })
