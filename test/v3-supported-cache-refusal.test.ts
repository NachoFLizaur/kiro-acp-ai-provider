import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("a launch refusal after a cached supported result replaces the cache, so a restart does not relaunch v3", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const { checkEngineCompatibility, kiroCliIdentity } = await import("../src/engine-selection")
  const h = v3Harness({ engine: "v3" })
  try {
    const identity = kiroCliIdentity(h.client.getOptions())
    expect(identity).toBeDefined()
    await checkEngineCompatibility(identity, async () => {})
    h.handle((m, p) => {
      if (m.method === "initialize" && p.argv.includes("v3")) { p.stderr.write("error: invalid value 'v3' for '--agent-engine <ENGINE>'\n"); p.exit(2); return true }
    })
    await expect(h.client.start()).rejects.toThrow("v3 value rejected")
    await expect(h.client.start()).rejects.toThrow("v3 value rejected")
    expect(h.processes.filter(p => p.argv.includes("v3"))).toHaveLength(1)
  } finally { await h.dispose() }
})
