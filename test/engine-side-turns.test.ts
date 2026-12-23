import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { loadPersistedSession } from "../src/session-storage"
import { PNG, calls, results } from "./held-calls-fixture"
import { affinity, engines, sessionFixture, turn, user, type Engine } from "./session-choice-fixture"

/** Each listed prompt stays open on a host tool call; the others end at once. */
function openTurns(engine: Engine, ids: Array<string | string[] | undefined>) {
  const h = sessionFixture(engine), sent: any[] = [], held = new Map<string, Promise<any>>()
  h.handle((m, p) => {
    if (m.method === "session/cancel") {
      p.reply(sent.findLast(prompt => prompt.params.sessionId === m.params.sessionId).id, { stopReason: "cancelled" })
      return true
    }
    if (m.method !== "session/prompt") return
    const open = [ids[sent.length] ?? []].flat(), { sessionId } = m.params
    sent.push(m)
    if (!open.length) return
    const binding = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0], server = h.client.getIPCServer()!
    const path = binding.args[binding.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
    for (const callId of open) p.notify("session/update", { sessionId, update: {
      sessionUpdate: "tool_call", toolCallId: `native-${callId}`, title: "echo", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: binding.name } }
    } })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } } })
    for (const callId of open) held.set(callId, fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId, toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration })
    }).then(response => response.json(), () => undefined))
    return true
  })
  return {
    ...h, sent, held,
    sessions: () => sent.map(m => m.params.sessionId),
    end: (index: number) => h.processes.at(-1)!.reply(sent[index].id, { stopReason: "end_turn" }),
    saved: () => loadPersistedSession(h.cwd, "chat")?.kiroSessionId,
    async dispose() { await h.dispose(); await Promise.all(held.values()) },
  }
}

const answer = (question: string, id: string, output: any = { type: "text", value: `${id} result` }) =>
  [user(question), calls(id), results({ [id]: output })]
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 10))

for (const engine of engines) for (const host of [false, true]) for (const image of [false, true])
  test(`${engine} resumes an open turn after a parallel request opened its own, host id=${host}, image result=${image}`, async () => {
    const h = openTurns(engine, ["main", "side"])
    try {
      const model = h.model(), headers = affinity("chat", host ? { "x-opencode-session-id": "host" } : {})
      await turn(model, { headers, prompt: [user("main question")] })
      await turn(model, { headers, prompt: [user("side question")] })
      const [main, side] = h.sessions()
      expect(side).not.toBe(main)
      const resumed = turn(model, { headers, prompt: answer("main question", "main",
        image ? { type: "content", value: [{ type: "text", text: "main result" }, PNG] } : undefined) })
      expect(await h.held.get("main")).toEqual({ status: "success", result: "main result" })
      if (!image) h.end(0)
      expect((await resumed).error).toBeUndefined()
      expect(h.client.getIPCServer()!.hasPendingCall("side")).toBe(true)
      const second = turn(model, { headers, prompt: answer("side question", "side") })
      expect(await h.held.get("side")).toEqual({ status: "success", result: "side result" })
      h.end(1)
      expect((await second).error).toBeUndefined()
      expect(h.sessions()).toEqual(image ? [main, side, main] : [main, side])
      expect(h.saved()).toBe(main)
    } finally { await h.dispose() }
  })

for (const host of [false, true]) test(`a parallel turn's image hand-over leaves out a cancelled call when its session is lost, host id=${host}`, async () => {
  const h = openTurns("v3", ["main", ["good", "refused"]])
  try {
    const model = h.model(), headers = affinity("chat", host ? { "x-opencode-session-id": "host" } : {})
    await turn(model, { headers, prompt: [user("main question")] })
    await turn(model, { headers, prompt: [user("side question")] })
    const [main, side] = h.sessions(), picture = (text: string) => ({ type: "content", value: [{ type: "text", text }, PNG] })
    const ipc = h.client.getIPCServer()!, written = ipc.resultWritten!.bind(ipc)
    ipc.resultWritten = id => { if (id === "refused") ipc.cancelToolCall(id); return written(id) }
    h.handle((m, p) => {
      if (m.method !== "session/cancel" || m.params.sessionId !== side) return
      p.notify("session/update", { sessionId: side, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      return true
    })
    const { error, body } = await turn(model, { headers, prompt: [
      user("side question"), calls("good", "refused"), results({ good: picture("GOOD TEXT"), refused: picture("REFUSED TEXT") })] })
    expect(error).toBeUndefined()
    expect(body.split("GOOD TEXT")).toHaveLength(2)
    expect(body).not.toContain("REFUSED TEXT")
    const replay = h.prompts().at(-1).params
    expect([main, side]).not.toContain(replay.sessionId)
    expect(replay.prompt.filter((block: any) => block.type === "image")).toHaveLength(1)
    expect(h.saved()).toBe(main)
  } finally { await h.dispose() }
})

for (const host of [false, true]) test(`a parallel turn that ended before its result keeps out of the saved conversation, host id=${host}`, async () => {
  const h = openTurns("v3", ["main", "side"])
  try {
    const model = h.model(), headers = affinity("chat", host ? { "x-opencode-session-id": "host" } : {})
    await turn(model, { headers, prompt: [user("main question")] })
    await turn(model, { headers, prompt: [user("side question")] })
    const [main, side] = h.sessions()
    const resumed = turn(model, { headers, prompt: answer("main question", "main") })
    await h.held.get("main")
    h.end(0)
    await resumed
    h.end(1)
    await settle()
    expect((await turn(model, { headers, prompt: answer("side question", "side") })).error).toBeUndefined()
    expect(h.sessions()).toEqual([main, side, side])
    expect(JSON.stringify(h.sent.at(-1).params.prompt)).toContain("side result")
    expect(h.saved()).toBe(main)
    await settle()
    expect(h.client.getResidentSession(side)).toBeUndefined()
    await turn(model, { headers, prompt: [...answer("main question", "main"), user("next question")] })
    expect(h.sessions().at(-1)).toBe(main)
  } finally { await h.dispose() }
})

for (const host of [false, true]) test(`a lost parallel turn stays separate through a refusal and its next tool call, host id=${host}`, async () => {
  const h = openTurns("v3", ["main", "side", "again"])
  try {
    const model = h.model({ contextWindow: 10_000 }), headers = affinity("chat", host ? { "x-opencode-session-id": "host" } : {})
    await turn(model, { headers, prompt: [user("main question")] })
    await turn(model, { headers, prompt: [user("side question")] })
    const [main, side] = h.sessions()
    h.processes[0]!.notify("session/update", { sessionId: side, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    await settle()
    for (let i = 0; i < 2; i++) {
      const refused = await turn(model, { headers, prompt: answer("x".repeat(50_000), "side") })
      expect(refused.error?.data?.reason).toBe("replay-protected-content-too-large")
    }
    expect((await turn(model, { headers, prompt: answer("side question", "side") })).error).toBeUndefined()
    const replacement = h.sessions().at(-1)
    expect([main, side]).not.toContain(replacement)
    const second = turn(model, { headers, prompt: [...answer("side question", "side"), ...answer("", "again").slice(1)] })
    expect(await h.held.get("again")).toEqual({ status: "success", result: "again result" })
    h.end(2)
    expect((await second).error).toBeUndefined()
    expect(h.sessions()).toEqual([main, side, replacement])
    expect(h.saved()).toBe(main)
    const resumed = turn(model, { headers, prompt: answer("main question", "main") })
    expect(await h.held.get("main")).toEqual({ status: "success", result: "main result" })
    h.end(0)
    expect((await resumed).error).toBeUndefined()
  } finally { await h.dispose() }
})
