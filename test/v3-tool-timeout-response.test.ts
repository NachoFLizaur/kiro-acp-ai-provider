import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createIPCServer, type PendingToolCall } from "../src/ipc-server"
import { mcpProcess } from "./v3-call-fixture"

test("a timed-out call on v3 names the limit to Kiro and ignores the late host result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "v3-timeout-")), path = join(cwd, "tools.json"), cancelled: string[] = []
  const server = createIPCServer({
    callMs: 100,
    canDeliverResult: () => true,
    laneOwner: () => ({ serverName: "bridge", laneId: path, generation: "turn" }),
    onToolCallCancelled: id => cancelled.push(id),
    retiredCallIds: new Set()
  })
  await server.start()
  const calls: PendingToolCall[] = []
  server.getLaneRouter().register("session", call => { calls.push(call) }, path, "turn")
  writeFileSync(path, JSON.stringify({
    tools: [{ name: "slow", inputSchema: { type: "object" } }],
    ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn"
  }))
  const bridge = mcpProcess(path)
  try {
    await bridge.request("initialize").response
    const call = bridge.request("tools/call", { name: "slow", arguments: {} })
    expect((await call.response).result).toEqual({
      content: [{ type: "text", text: 'Error: Tool "slow" did not finish within the 100-millisecond tool time limit (mcpTimeout)' }],
      isError: true
    })
    const callId = calls[0]!.callId
    expect(cancelled).toEqual([callId])
    server.resolveToolResult({ callId, result: "LATE" })
    const late = await fetch(`http://127.0.0.1:${server.getPort()}/tool/result`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId, result: "LATE", code: "TOOL_TIMEOUT" })
    })
    expect(late.status).toBe(404)
    await bridge.request("ping").response
    expect(bridge.messages.filter(message => message.id === call.id)).toHaveLength(1)
    expect(JSON.stringify(bridge.messages)).not.toContain("LATE")
  } finally { await bridge.dispose(); await server.stop(); rmSync(cwd, { recursive: true, force: true }) }
})

test("a host result cannot use the timeout code to pass a refused owner", async () => {
  let allowed = true
  const server = createIPCServer({ canDeliverResult: () => allowed })
  await server.start()
  server.getLaneRouter().register("session", call => {
    allowed = false
    server.resolveToolResult({ callId: call.callId, result: "HOST_SECRET", isError: true, code: "TOOL_TIMEOUT" } as any)
  }, "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", laneId: "lane", laneGeneration: "turn" })
    })
    expect(await response.json()).toMatchObject({ code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
  } finally { await server.stop() }
})
