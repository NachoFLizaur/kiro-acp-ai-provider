import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { failureFixture } from "./v3-failure-fixtures"

test("the shared failure fixture preserves its upstream bytes", () => {
  const source = readFileSync(new URL("./failure-fixtures.ts", import.meta.url))
  expect(createHash("sha256").update(source).digest("hex")).toBe("8014725e53c7d280aa7d9c4bb0b73b92521c6a0dd722dd62d8c19df252bb0a7d")
})

test("v3 recovery replies extend the shared fixture without changing its defaults", async () => {
  const h = failureFixture()
  try {
    await h.client.start()
    const first = await h.client.createSession()
    expect(first.modes.currentModeId).toBe(h.client.getAgentName()!)
    expect(first.models.currentModelId).toBe("model")
    expect((await h.client.loadSession("saved")).sessionId).toBe("saved")
    await h.client.closeSession(first.sessionId)
    expect(h.processes[0].messages.some((m: any) => m.method === "session/close")).toBe(true)
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      p.reply(m.id, { sessionId: "custom", modes: { currentModeId: h.client.getAgentName(), availableModes: [] } })
      return true
    })
    expect((await h.client.createSession()).sessionId).toBe("custom")
  } finally { await h.dispose() }
})
