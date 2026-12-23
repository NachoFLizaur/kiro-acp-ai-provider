import { expect, test } from "bun:test"
import { bridgeProcessFixture } from "./v3-bridge-process-fixture"

test("atomic turn refreshes do not announce unchanged definitions", async () => {
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const, properties: {} } }]
  const h = await bridgeProcessFixture(tools)
  const changed = () => h.messages.filter(message => message.method === "notifications/tools/list_changed")
  try {
    await h.request("initialize")
    await h.request("tools/list")
    h.write(tools, "second")
    await h.request("tools/list")
    await Bun.sleep(150)
    expect(changed()).toHaveLength(0)
    h.write([{ ...tools[0]!, description: "Updated" }], "third")
    await h.until(() => changed().length === 1)
    await h.request("tools/list")
    h.write([{ ...tools[0]!, description: "Updated" }], "fourth")
    await h.request("tools/list")
    await Bun.sleep(150)
    expect(changed()).toHaveLength(1)
    expect(h.stderr().match(/Updated tool list:/g) ?? []).toHaveLength(1)
  } finally { await h.dispose() }
})
