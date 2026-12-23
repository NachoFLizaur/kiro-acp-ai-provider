import { expect, test } from "bun:test"
import { consumeLostPrompt, forgetLostPrompts, preserveLostPrompts, processFailed } from "../src/client-failure"
import { v3Harness } from "./v3-fixtures"

test("fallback cleanup preserves only scoped interrupted sessions and merges later crash evidence", async () => {
  const h = v3Harness()
  try {
    processFailed(h.client, true, ["old", "consumed"])
    await preserveLostPrompts(h.client, async () => {
      expect(consumeLostPrompt(h.client, "consumed")).toBe(true)
      forgetLostPrompts(h.client)
      processFailed(h.client, true, ["new"])
    })
    expect(consumeLostPrompt(h.client, "old")).toBe(true)
    expect(consumeLostPrompt(h.client, "new")).toBe(true)
    expect(consumeLostPrompt(h.client, "consumed")).toBe(false)
    expect(consumeLostPrompt(h.client, "unrelated")).toBe(false)
    forgetLostPrompts(h.client)
    expect(consumeLostPrompt(h.client, "old")).toBe(false)
  } finally { await h.dispose() }
})
