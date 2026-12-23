import { expect, spyOn, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

for (const action of ["model", "effort", "effort-options", "mode", "steer", "clear-steers", "command"]) {
  test(`an unknown v3 session cannot issue ${action}`, async () => {
    const h = v3Harness()
    try {
      await h.client.start()
      const send = spyOn(h.client as any, "sendRequest").mockResolvedValue({ success: true })
      try {
        const result = action === "model" ? h.client.setModel("unknown", "model")
          : action === "effort" ? h.client.setEffort("unknown", "low")
          : action === "effort-options" ? h.client.requestEffortOptions("unknown")
          : action === "mode" ? h.client.setMode("unknown", "vibe")
          : action === "steer" ? h.client.steer("unknown", "text")
          : action === "clear-steers" ? h.client.clearSteers("unknown") : h.client.executeCommand("unknown", "native")
        await expect(result).rejects.toThrow("unknown session")
        expect(send).not.toHaveBeenCalled()
      } finally { send.mockRestore() }
    } finally { await h.dispose() }
  })
}
