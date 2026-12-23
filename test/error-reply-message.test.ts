import { expect, test } from "bun:test"
import { failureFixture } from "./failure-fixtures"

for (const engine of ["v2", "v3"] as const) for (const message of [{ text: "broken" }, 7, null])
  test(`${engine}: an error reply with the message ${JSON.stringify(message)} settles its request`, async () => {
    const h = failureFixture({ engine, agent: undefined })
    h.handle((request, kiro) => {
      if (request.method !== "initialize") return false
      kiro.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message } }) + "\n")
      return true
    })
    try { await expect(h.client.start()).rejects.toThrow("JSON-RPC error (code: -32000)") } finally { await h.dispose() }
  }, 5_000)
