import { expect, test } from "bun:test"
import { bridgeProcessFixture } from "./v3-bridge-process-fixture"

test("the persistent bridge and IPC preserve each turn's captured generation", async () => {
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const, properties: {} } }]
  const h = await bridgeProcessFixture(tools), seen: string[] = []
  const handler = (call: any) => { seen.push(call.laneGeneration); h.server.resolveToolResult({ callId: call.callId, result: "done" }) }
  h.server.getLaneRouter().register("session", handler, h.path, "first")
  try {
    await h.request("initialize")
    expect((await h.request("tools/call", { name: "echo", arguments: {} })).result.isError).not.toBe(true)
    h.server.getLaneRouter().cancel(h.path, "first")
    h.server.getLaneRouter().register("session", handler, h.path, "second")
    h.write(tools, "second")
    expect((await h.request("tools/call", { name: "echo", arguments: {} })).result.isError).not.toBe(true)
    expect(seen).toEqual(["first", "second"])
  } finally { await h.dispose() }
})
