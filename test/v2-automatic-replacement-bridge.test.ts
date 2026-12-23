import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { getSessionFilePath, loadPersistedSession, persistSession } from "../src/session-storage"
import { deadline } from "./v3-call-fixture"
import { affinity, assistant, sessionFixture, turn, user } from "./session-choice-fixture"

const headers = affinity("chat"), reset = affinity("chat", { "x-session-reset": "true" })
const prompt = [user("Q1"), assistant("A1"), user("Q2")]
const settle = () => new Promise<void>(resolve => setImmediate(resolve))

async function started() {
  const h = sessionFixture("v2"), model = h.model()
  expect((await turn(model, { headers, prompt: [user("Q1")] })).error).toBeUndefined()
  const id = loadPersistedSession(h.cwd, "chat")!.kiroSessionId
  return { ...h, model, id, path: Reflect.get(model, "sessionToolsFiles").get(id).filePath as string }
}

for (const cause of ["failed load", "incompatible record"] as const) test(`a v2 session replaced after a ${cause} closes its bridge`, async () => {
  const h = await started()
  try {
    if (cause === "failed load") h.handle((m, p) => {
      if (m.method !== "session/load") return
      p.error(m.id, -32603, "Internal error"); return true
    })
    else persistSession(h.cwd, h.id, "chat", "another-agent", "v2")
    expect((await turn(h.model, { headers, prompt })).error).toBeUndefined()
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).not.toBe(h.id)
    expect(existsSync(h.path)).toBe(false)
  } finally { await h.dispose() }
})

test("a v2 reset closes the old bridge even when the new session refuses the model", async () => {
  const h = await started()
  Reflect.set(h.model, "ensureModel", async () => { throw new Error("model refused") })
  try {
    expect((await turn(h.model, { headers: reset, prompt })).error?.message).toBe("model refused")
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).not.toBe(h.id)
    expect(existsSync(h.path)).toBe(false)
  } finally { await h.dispose() }
})

test("a v2 bridge that was busy at the reset closes when its prompt ends", async () => {
  const h = sessionFixture("v2"), model = h.model()
  let first: any
  h.handle(m => { if (m.method === "session/prompt" && !first) { first = m; return true } })
  try {
    const running = turn(model, { headers, prompt: [user("Q1")] })
    for (let i = 0; !first && i < 100; i++) await settle()
    const id = first.params.sessionId, path = Reflect.get(model, "sessionToolsFiles").get(id).filePath
    expect((await turn(model, { headers: reset, prompt })).error).toBeUndefined()
    expect(existsSync(path)).toBe(true)
    h.processes[0]!.reply(first.id, { stopReason: "end_turn" })
    await deadline(running)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(getSessionFilePath(h.cwd, "chat"))).toBe(true)
  } finally { await h.dispose() }
})

test("a v2 bridge with a waiting call at the reset closes when that turn ends", async () => {
  const h = sessionFixture("v2"), model = h.model()
  let first: any, held: Promise<Response> | undefined
  h.handle((m, p) => {
    if (m.method !== "session/prompt" || first) return
    first = m
    const { sessionId } = m.params, server = h.client.getIPCServer()!
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0]
    p.notify("session/update", {
      sessionId,
      update: { sessionUpdate: "tool_call", toolCallId: "native", title: "echo", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } } }
    })
    held = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", args: {}, laneId: binding.args[binding.args.indexOf("--tools") + 1] })
    })
    return true
  })
  try {
    await turn(model, { headers, prompt: [user("Q1")] })
    const id = first.params.sessionId, path = Reflect.get(model, "sessionToolsFiles").get(id).filePath
    expect((await turn(model, { headers: reset, prompt })).error).toBeUndefined()
    expect(existsSync(path)).toBe(true)
    h.client.getIPCServer()!.cancelToolCall("call")
    await deadline(held!)
    h.processes[0]!.reply(first.id, { stopReason: "end_turn" })
    for (let i = 0; existsSync(path) && i < 20; i++) await settle()
    expect(existsSync(path)).toBe(false)
  } finally { await h.dispose(); await held?.catch(() => {}) }
})
