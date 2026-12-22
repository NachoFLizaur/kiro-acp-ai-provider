import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createIPCServer, type ToolResultRequest } from "../src/ipc-server"
import { mcpProcess } from "./v3-call-fixture"

const MIB = 1024 * 1024
const marker = "Output beyond 500000 characters was discarded."
const text = (value: string) => ({ type: "text" as const, text: value })
const cases: Record<string, Omit<ToolResultRequest, "callId">> = {
  "text result": { result: "x".repeat(11 * MIB) },
  "error result": { result: "x".repeat(11 * MIB), isError: true },
  "structured result": { result: "x".repeat(6 * MIB), content: [text("x".repeat(6 * MIB)), text("x".repeat(6 * MIB))] },
  "result with escaped characters": { result: "\u0001".repeat(3 * MIB), content: [text("\u0001".repeat(3 * MIB))] },
  "result with a character pair at the cut": { result: `${"x".repeat(500_000)}${"😀".repeat(5 * MIB)}` },
}

for (const [name, result] of Object.entries(cases)) test(`an oversized v3 ${name} reaches Kiro as a truncated first page`, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "v3-oversized-")), path = join(cwd, "tools.json")
  const server = createIPCServer({ canDeliverResult: () => true })
  await server.start()
  server.getLaneRouter().register("session", call => server.resolveToolResult({ callId: call.callId, ...result }), path, "turn")
  writeFileSync(path, JSON.stringify({
    tools: [{ name: "large", inputSchema: { type: "object" } }],
    ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: "turn"
  }))
  const bridge = mcpProcess(path)
  try {
    await bridge.request("initialize").response
    const reply = (await bridge.request("tools/call", { name: "large", arguments: {} }).response).result
    expect(reply.content[0].text).toContain("[Tool result page 1/25;")
    expect(reply.content[0].text).toContain(marker)
    expect(reply.isError === true).toBe(result.isError === true)
  } finally { await bridge.dispose(); await server.stop(); rmSync(cwd, { recursive: true, force: true }) }
})

async function deliver(v3: boolean, result: Omit<ToolResultRequest, "callId">) {
  const server = createIPCServer(v3 ? { canDeliverResult: () => true } : {})
  await server.start()
  server.getLaneRouter().register("session", call => server.resolveToolResult({ callId: call.callId, ...result }), "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", laneId: "lane", laneGeneration: "turn" })
    })
    return await response.json() as any
  } finally { await server.stop() }
}

test("a v3 result sends no text blocks beyond the limit", async () => {
  const blocks = [text(""), text("x".repeat(600_000)), ...Array.from({ length: 1000 }, () => text("more"))]
  expect((await deliver(true, { result: "", content: blocks })).content).toEqual([text(""), text("x".repeat(500_001))])
})

const image = { type: "image" as const, data: "pixel", mimeType: "image/png" }
for (const [name, v3, result] of [
  ["a v2 result", false, { result: "x".repeat(600_000), content: [text("x".repeat(600_000))] }],
  ["a v3 result with an image", true, { result: "x".repeat(600_000), content: [text("x".repeat(600_000)), image] }],
  ["a v3 result at the page store limit", true, { result: "x".repeat(500_000), content: [text("x".repeat(500_000))] }],
] as const) test(`${name} is not cut`, async () => {
  expect(await deliver(v3, { result: result.result, content: [...result.content] })).toEqual({ status: "success", ...result })
})
