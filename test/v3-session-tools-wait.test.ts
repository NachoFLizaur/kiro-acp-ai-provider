import { expect, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("waiting for a tool that never appears resolves false and keeps the session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("own")
    const { sessionId } = await h.client.createSessionWithToolsPath(path)
    expect(await h.client.waitForSessionTools(sessionId, path, ["echo"], 10)).toBe(true)
    expect(await h.client.waitForSessionTools(sessionId, path, ["missing"], 10)).toBe(false)
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === sessionId)).toBe(false)
  } finally { await h.dispose() }
})

test("a tool wait that outlives its registration does not close the reloaded session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const path = h.client.createSessionToolsFilePath("own")
    const { sessionId } = await h.client.createSessionWithToolsPath(path)
    const waiting = h.client.waitForSessionTools(sessionId, path, ["missing"], 20)
    await h.client.loadSession(sessionId)
    expect(await waiting).toBe(false)
    expect(h.client.sessionUsable(sessionId, "tool")).toBe(true)
  } finally { await h.dispose() }
})

test("the client-wide tools wait refuses, because v3 reports tools per session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    await expect(h.client.waitForToolsReady({ timeoutMs: 10 })).rejects.toMatchObject({ modeCause: "tools-unobserved" })
  } finally { await h.dispose() }
})
