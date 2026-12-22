import { expect, test } from "bun:test"
import { KiroModeError } from "../src/acp-errors"
import { V3SessionRegistry } from "../src/v3-session-registry"
import { loadPersistedSession } from "../src/session-storage"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const prompt = [user("Q1"), assistant("A1"), user("Q2")]

for (const end of ["stop", "crash"] as const) test(`an idle session is loaded again after a ${end} in the same client`, async () => {
  const h = sessionFixture("v3")
  try {
    const model = h.model()
    await turn(model, { headers: affinity("chat"), prompt: [user("Q1")] })
    await turn(model, { headers: affinity("closed"), prompt: [user("Q1")] })
    await turn(model, { headers: affinity("unsafe"), prompt: [user("Q1")] })
    const [idle, closed, unsafe] = h.prompts().map(m => m.params.sessionId)
    await h.client.closeSession(closed)
    h.processes[0]!.notify("session/update", { sessionId: unsafe, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await settle()
    if (end === "stop") await h.client.stop()
    else { h.processes[0]!.exit(1); await settle() }
    const next = await turn(model, { headers: affinity("chat"), prompt })
    expect(next.error).toBeUndefined()
    expect(next.body).not.toContain("A1")
    expect(h.log().filter(entry => entry.startsWith("load"))).toEqual([`load:${idle}`])
    expect(h.prompts().at(-1).params.sessionId).toBe(idle)
    for (const id of [closed, unsafe])
      await expect(h.client.loadSession(id)).rejects.toMatchObject({ modeCause: "closed-session" })
  } finally { await h.dispose() }
})

test("a session still leased to the old process after a restart is replaced once with its history", async () => {
  const h = sessionFixture("v3")
  try {
    const model = h.model()
    await turn(model, { headers: affinity("chat"), prompt: [user("Q1")] })
    const idle = h.prompts()[0].params.sessionId
    await h.client.stop()
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || m.params.sessionId !== idle) return
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: {
        code: -32000, message: "Session is held by another process", data: { errorType: "SessionHeldElsewhereError" } } }) + "\n")
      return true
    })
    expect((await turn(model, { headers: affinity("chat"), prompt })).error).toBeUndefined()
    const replacement = loadPersistedSession(h.cwd, "chat")!.kiroSessionId
    expect(replacement).not.toBe(idle)
    expect(h.log()).toEqual(["new", `prompt:${idle}`, `load:${idle}`, `prompt:${idle}`, "new", `prompt:${replacement}`])
    expect(h.prompts().at(-1).params.prompt[0].text.split("A1")).toHaveLength(2)
    expect((await turn(model, { headers: affinity("chat"), prompt: [...prompt, assistant("A2"), user("Q3")] })).body).toBe("Q3")
    expect(h.prompts().at(-1).params.sessionId).toBe(replacement)
  } finally { await h.dispose() }
})

test("a session that was mid-answer at the crash is replaced with its history", async () => {
  const h = sessionFixture("v3")
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || h.processes.length > 1) return
    p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial" } } })
    setImmediate(() => p.exit(1))
    return true
  })
  try {
    const model = h.model()
    expect((await turn(model, { headers: affinity("chat"), prompt: [user("Q1")] })).error).toBeDefined()
    const lost = h.prompts()[0].params.sessionId
    const next = await turn(model, { headers: affinity("chat"), prompt: [user("Q1"), assistant("partial"), user("Q2")] })
    expect(next.error).toBeUndefined()
    expect(next.body).toContain("partial")
    expect(h.log()).not.toContain(`load:${lost}`)
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).not.toBe(lost)
  } finally { await h.dispose() }
})

test("teardown rejects sessions that are still waiting for readiness", async () => {
  const registry = new V3SessionRegistry(), entry = registry.begin("pending", "code")
  const waiting = registry.waitForReady(entry)
  registry.clear()
  await expect(waiting).rejects.toBeInstanceOf(KiroModeError)
  expect(registry.isForgotten("pending")).toBe(false)
})
