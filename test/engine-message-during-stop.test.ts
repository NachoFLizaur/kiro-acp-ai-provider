import { expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { ACPClient } from "../src/acp-client"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { deadline } from "./v3-call-fixture"
import { affinity, assistant, echo, engines, sessionFixture, turn, user, type Engine } from "./session-choice-fixture"

const headers = affinity("chat", { "x-opencode-session-id": "host" })
const third = [user("Q1"), assistant("A1"), user("Q2"), assistant("partial"), user("Q3")]

/** A second prompt that has streamed text or handed out a tool call; the process takes `exitMs` to end once it is stopped. */
async function open(engine: Engine, kind: "text" | "tool", exitMs = 100) {
  const h = sessionFixture(engine), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const provider = createKiroAcp({ cwd: h.cwd, engine, agent: "code", stall: { afterMs: 0 } }), client = provider.getClient()
  const model = provider.languageModel("model"), opened: string[] = []
  let prompts = 0, held: Promise<unknown> | undefined
  h.handle((message, process) => {
    if (h.processes.indexOf(process) > 0 && /^session\/(new|load)$/.test(message.method)) {
      const args = message.params.mcpServers[0].args
      opened.push(`${message.method.slice(8)} with tools: ${existsSync(args[args.indexOf("--tools") + 1])}`)
    }
    if (message.method !== "session/prompt" || ++prompts !== 2) return
    const { sessionId } = message.params, update = (value: object) => process.notify("session/update", { sessionId, update: value })
    if (kind === "text") update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })
    else {
      const ipc = client.getIPCServer()!, lane = Reflect.get(model, "sessionToolsFiles").get(sessionId)
      const serverName = Reflect.get(client, "sessionMcpEntries").get(sessionId)[0].name
      update({ sessionUpdate: "tool_call", toolCallId: "native", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName } } })
      update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
      held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
        method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
        body: JSON.stringify({ callId: "held", toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
      }).catch(() => {})
    }
    return true
  })
  await turn(model, { headers, prompt: [user("Q1")] })
  let reached!: () => void
  const shown = new Promise<void>(resolve => { reached = resolve })
  const { stream } = await model.doStream({ tools: echo, headers, prompt: third.slice(0, 3) } as any)
  const running = (async () => {
    for await (const part of stream) if (part.type === (kind === "text" ? "text-delta" : "tool-call")) reached()
  })()
  await deadline(shown)
  if (kind === "tool") await running
  const process = h.processes[0]!, exit = process.exit.bind(process)
  process.exit = code => { setTimeout(() => exit(code), exitMs) }
  return { ...h, provider, client, model, opened, exit, running,
    async dispose() { ready.mockRestore(); await provider.shutdown(); await h.dispose(); await held; await running },
  }
}

for (const engine of engines) for (const kind of ["text", "tool"] as const) if (engine === "v2" || kind === "tool") for (const delay of [undefined, 1, 50])
  test(`${engine} a message sent after an interrupt while the client stops continues the session: ${kind}, delay ${delay}`, async () => {
    const h = await open(engine, kind)
    try {
      expect(h.provider.cancelTurn({ sessionId: "host" })).toBe(true)
      const stopping = h.client.stop()
      if (delay) await Bun.sleep(delay)
      expect((await deadline(turn(h.model, { headers, prompt: third }), 4000)).error).toBeUndefined()
      await stopping
      const [first, , last] = h.prompts()
      expect(h.opened).toEqual(["load with tools: true"])
      expect(last.params.sessionId).toBe(first.params.sessionId)
      expect(last.params.prompt.at(-1).text).toBe("Q3")
    } finally { await h.dispose() }
  })

for (const engine of engines) for (const kind of ["text", "tool"] as const)
  test(`${engine} a message after an interrupt and a crash is answered with its tools and context: ${kind}`, async () => {
    const h = await open(engine, kind)
    try {
      h.provider.cancelTurn({ sessionId: "host" })
      h.exit(1)
      expect((await deadline(turn(h.model, { headers, prompt: third }), 4000)).error).toBeUndefined()
      const [first, , last] = h.prompts(), replayed = engine === "v3" && kind === "text"
      expect(h.opened).toEqual([`${replayed ? "new" : "load"} with tools: true`])
      expect(last.params.sessionId === first.params.sessionId).toBe(!replayed)
      expect(last.params.prompt.at(-1).text.includes("A1")).toBe(replayed)
    } finally { await h.dispose() }
  })

for (const end of ["stop", "crash"]) test(`two conversations that write during a ${end} both load with their tools`, async () => {
  const h = sessionFixture("v3"), model = h.model(), opened: boolean[] = []
  try {
    for (const id of ["one", "two"]) await turn(model, { headers: affinity(id), prompt: [user("Q1")] })
    h.handle((message, process) => {
      if (h.processes.indexOf(process) < 1 || message.method !== "session/load") return
      const args = message.params.mcpServers[0].args
      opened.push(existsSync(args[args.indexOf("--tools") + 1]))
    })
    const process = h.processes[0]!, exit = process.exit.bind(process)
    process.exit = code => { setTimeout(() => exit(code), 50) }
    if (end === "stop") void h.client.stop()
    else exit(1)
    const next = [user("Q1"), assistant("A1"), user("Q2")]
    await deadline(Promise.all(["one", "two"].map(id => turn(model, { headers: affinity(id), prompt: next }))), 4000)
    expect(opened).toEqual([true, true])
    expect(h.log().filter(entry => entry === "new")).toHaveLength(2)
  } finally { await h.dispose() }
})
