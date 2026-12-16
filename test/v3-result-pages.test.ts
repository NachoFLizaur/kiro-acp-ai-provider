import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createIPCServer } from "../src/ipc-server"
import { deadline, mcpProcess } from "./v3-call-fixture"

for (const isError of [false, true]) test(`persistent bridge pages large ${isError ? "error" : "success"} text, preserves images and expires generations`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "result-pages-")), path = join(cwd, "tools.json")
  const server = createIPCServer()
  await server.start()
  const text = "X".repeat(80000)
  const write = (generation: string) =>
    writeFileSync(
      path,
      JSON.stringify({ tools: [{ name: "large", inputSchema: { type: "object" } }], ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: generation })
    )
  write("turn")
  server.getLaneRouter().register("session", call => server.resolveToolResult({ callId: call.callId, result: text, isError,
    content: [{ type: "text", text }, { type: "image", data: "pixel", mimeType: "image/png" }],
  }), path, "turn")
  const bridge = mcpProcess(path)
  try {
    await bridge.request("initialize").response
    const first = (await bridge.request("tools/call", { name: "large", arguments: {} }).response).result
    expect(first.content[0].text.length).toBeLessThan(25000)
    if (!isError) expect(first.content[1]).toEqual({ type: "image", data: "pixel", mimeType: "image/png" })
    expect(first.isError === true).toBe(isError)
    const reader = (await bridge.request("tools/list").response).result.tools.find((tool: any) => tool.name.startsWith("read_tool_result_"))
    expect(reader).toBeDefined()
    const id = /id="([a-f0-9]+)"/.exec(first.content[0].text)![1]
    let combined = first.content[0].text.split("\n\n[Tool result page")[0]
    const expected = isError ? `Error: ${text}` : text
    for (let page = 2; page <= Math.ceil(expected.length / 20000); page++) {
      const result = (await bridge.request("tools/call", { name: reader.name, arguments: { id, page } }).response).result
      expect(result.isError).toBe(false)
      expect(result.content[0].text.length).toBeLessThan(25000)
      combined += result.content[0].text.split("\n\n[Tool result page")[0]
    }
    expect(combined).toBe(expected)
    expect((await bridge.request("tools/call", { name: reader.name, arguments: { id: "/etc/passwd", page: 1 } }).response).result.isError).toBe(true)
    write("next")
    expect((await bridge.request("tools/call", { name: reader.name, arguments: { id, page: 2 } }).response).result.isError).toBe(true)
  } finally { await bridge.dispose(); await server.stop(); rmSync(cwd, { recursive: true, force: true }) }
})

test("paging does not revive an MCP-cancelled large result", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pages-cancel-")), path = join(cwd, "tools.json")
  let admitted!: () => void, retired!: () => void, callId = ""
  const admission = new Promise<void>(resolve => { admitted = resolve }), retirement = new Promise<void>(resolve => { retired = resolve })
  const server = createIPCServer({ onToolCallCancelled: () => retired() })
  await server.start()
  server.getLaneRouter().register("session", call => { callId = call.callId; admitted() }, path, "turn")
  writeFileSync(
    path,
    JSON.stringify({ tools: [{ name: "large", inputSchema: { type: "object" } }], ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn" })
  )
  const bridge = mcpProcess(path)
  try {
    await bridge.request("initialize").response
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "large", arguments: {} } })
    await deadline(admission)
    bridge.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2 } })
    await deadline(retirement)
    server.resolveToolResult({ callId, result: "SECRET".repeat(20000) })
    await bridge.request("ping").response
    expect(server.hasRetiredCall(callId)).toBe(true)
    expect(bridge.messages.some(message => message.id === 2)).toBe(false)
  } finally { await bridge.dispose(); await server.stop(); rmSync(cwd, { recursive: true, force: true }) }
})
