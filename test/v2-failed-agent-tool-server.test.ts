import { expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"

test("a refused agent closes the tool server although its process never closes", async () => {
  const h = failureFixture()
  try {
    await h.client.start()
    const { sessionId } = await h.client.createSession(), server = h.client.getIPCServer()!, proc = h.processes[0]
    proc.kill = () => true
    proc.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "kiro_default" } })
    await Reflect.get(h.client, "agentTeardown")
    expect(server.getPort()).toBeNull()
    expect(Reflect.get(h.client, "process")).toBe(proc)
    proc.emit("close", 1, null)
  } finally { await h.dispose() }
}, 10_000)
