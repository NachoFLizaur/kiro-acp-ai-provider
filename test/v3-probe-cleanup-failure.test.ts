import { afterEach, expect, spyOn, test } from "bun:test"
import { resetEngineCompatibility } from "../src/engine-selection"
import { engineDefaults, engineFor } from "../src/kiro-engine"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

afterEach(() => { engineDefaults.value = "v2"; resetEngineCompatibility() })

const refuseProbe = (h: ReturnType<typeof v3Harness>, close: (m: any, p: any) => void) => h.handle((m, p) => {
  if (!p.argv.includes("v3")) return
  if (m.method === "session/close") { close(m, p); return true }
  if (m.method !== "session/new") return
  p.reply(m.id, { sessionId: "probe", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
  return true
})

test("a proven v3 incompatibility still falls back when closing the probe fails", async () => {
  engineDefaults.value = "v3"
  const h = v3Harness({ engine: undefined })
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  refuseProbe(h, (m, p) => p.error(m.id, -32000, "close failed"))
  try {
    await deadline(h.client.start())
    expect(engineFor(h.client).id).toBe("v2")
    expect(h.client.getEngineStatus().fallbackReason).toBe("inline agent ignored: vibe mode")
    expect(warning).toHaveBeenCalledTimes(1)
  } finally { warning.mockRestore(); await h.dispose() }
})

test("an explicit v3 client names the proven incompatibility when closing the probe fails", async () => {
  const h = v3Harness()
  refuseProbe(h, (_m, p) => p.exit(1))
  try {
    await expect(h.client.start()).rejects.toThrow("Kiro v3 unavailable: inline agent ignored: vibe mode")
  } finally { await h.dispose() }
})
