import { expect, test } from "bun:test"
import { v3Harness, v3Initialize } from "./v3-fixtures"

test("v3 starts from a reply without agentInfo", async () => {
  const h = v3Harness({ engine: "v3" })
  try {
    expect((await h.client.start()).agentInfo).toBeUndefined()
    expect(h.client.isRunning()).toBe(true)
  } finally { await h.dispose() }
})

test("v2 still refuses a reply without agentInfo", async () => {
  const h = v3Harness({ engine: "v2" })
  h.handle((message, proc) => { if (message.method === "initialize") { proc.reply(message.id, v3Initialize); return true } })
  try {
    await expect(h.client.start()).rejects.toThrow("missing agentInfo")
  } finally { await h.dispose() }
})
