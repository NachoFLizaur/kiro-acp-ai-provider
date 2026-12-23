import { expect } from "bun:test"
import { isolatedTests } from "./v3-contract-process"
const test = isolatedTests(import.meta.url)

test("an own-bridge approval is refused while the session's clear is in progress", async () => {
  const { permissionFixture } = await import("./v3-permission-fixtures")
  const h = await permissionFixture()
  try {
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
    Reflect.get(h.client, "clearingSessions").add(h.session.sessionId)
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
  } finally { await h.dispose() }
})

test("a cleared replacement starts with an empty in-memory boundary even without a saved affinity", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const { KiroACPLanguageModel } = await import("../src/kiro-acp-model")
  const h = v3Harness()
  try {
    await h.client.start()
    const previous = (await h.client.createSession()).sessionId
    const cleared = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    expect(h.client.getClearPrefix(cleared)).toBeNull()
    const model = new KiroACPLanguageModel("model", { client: h.client, sessionId: previous, stall: { afterMs: 0 } })
    const result = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] },
      { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }, { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] }] })
    for await (const _ of result.stream) {}
    expect(result.request?.body).toContain("NEW QUESTION")
    expect(result.request?.body).not.toContain("OLD HISTORY")
  } finally { await h.dispose() }
})

test("clear re-homes the saved affinity hint onto the replacement session", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const { createKiroAcp } = await import("../src/kiro-acp-provider")
  const { loadPersistedSession } = await import("../src/session-storage")
  const { sessionMappingKeys } = await import("../src/v3-turn-recovery")
  const h = v3Harness(), provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  try {
    const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
    for await (const _ of (await provider("model").doStream({ tools, headers: { "x-session-affinity": "conversation" }, prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }))
      .stream) {
    }
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const cleared = (await provider.getClient().executeCommand(previous, "clear")).data!.sessionId as string
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).toBe(cleared)
    expect(sessionMappingKeys(provider.getClient(), cleared)).toEqual(["conversation"])
  } finally { await provider.shutdown(); await h.dispose() }
})

test("a second clear of the same session while the first is in progress is refused as busy", async () => {
  const { v3Harness } = await import("./v3-fixtures")
  const h = v3Harness()
  try {
    await h.client.start()
    const previous = (await h.client.createSession()).sessionId
    const first = h.client.executeCommand(previous, "clear")
    await expect(h.client.executeCommand(previous, "clear")).rejects.toThrow("clear is in progress")
    expect((await first).success).toBe(true)
  } finally { await h.dispose() }
})
