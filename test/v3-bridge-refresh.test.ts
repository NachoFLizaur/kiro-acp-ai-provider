import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { bridgeProcessFixture } from "./v3-bridge-process-fixture"

const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object" as const, properties: {} } })

test("a persistent bridge reloads before each call and refuses removed or unreadable definitions", async () => {
  const h = await bridgeProcessFixture([tool("old")])
  const seen: string[] = []
  h.server.getLaneRouter().register("session", call => { seen.push(call.toolName); h.server.resolveToolResult({ callId: call.callId, result: call.toolName }) }, h.path, "first")
  try {
    await h.request("initialize")
    expect((await h.request("tools/list")).result.tools[0].name).toBe("old")
    h.write([tool("new")], "first")
    expect((await h.request("tools/call", { name: "old", arguments: {} })).error.code).toBe(-32602)
    expect(seen).toEqual([])
    expect((await h.request("tools/call", { name: "new", arguments: {} })).result.content[0].text).toBe("new")
    writeFileSync(h.path, "{}")
    expect((await h.request("tools/call", { name: "new", arguments: {} })).error.code).toBe(-32602)
    expect(seen).toEqual(["new"])
  } finally { await h.dispose() }
})
