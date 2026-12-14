import { expect } from "bun:test"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)
for (const engine of ["v2", "v3"] as const) test(`${engine} restoration requires both the selected engine and saved record to be v3`, async () => {
  const h = v3Harness({ engine }), provider = createKiroAcp({ cwd: h.cwd, engine, agent: "code" })
  try {
    const model = provider("model"), store = Reflect.get(model, "config").affinityStore
    for (const savedEngine of [undefined, "v2", "v3"] as const) {
      persistSession(h.cwd, "saved", "conversation", "code", savedEngine)
      expect(store.canRestoreToolResults("conversation")).toBe(engine === "v3" && savedEngine === "v3")
    }
  } finally { await provider.shutdown(); await h.dispose() }
})
