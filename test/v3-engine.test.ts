import { expect, test } from "bun:test"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v3Harness } from "./v3-fixtures"

test("v3 initializes without agentInfo and launches untrusted without v2 flags or hooks", async () => {
  const h = v3Harness({ trustAllTools: true })
  try {
    const result = await h.client.start()
    expect(result.agentInfo).toBeUndefined()
    expect(h.spawn.mock.calls[0]?.[1]).toEqual(["acp", "--agent-engine", "v3", "--workspace-trust", "untrusted"])
    expect(h.processes[0]!.messages[0].params.clientCapabilities).toEqual({})
    expect(h.client.clone().getOptions().engine).toBe("v3")
  } finally { await h.dispose() }
})

test("the provider preserves explicit engine options and leaves default selection unconfigured", async () => {
  for (const engine of [undefined, "v2", "v3"] as const) {
    const provider = createKiroAcp({ engine })
    expect(provider.getClient().getOptions().engine).toBe(engine)
    await provider.shutdown()
  }
})
