import { afterEach, expect, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { KiroACPLanguageModel, type KiroACPStallSettings } from "../src/kiro-acp-model"
import { kiroChatLogPath } from "../src/kiro-log-hint"
import { affinity, assistant, echo, user, type Engine } from "./session-choice-fixture"
import { until } from "./unread-calls-fixture"
import { v3Harness, v3Initialize, type FakeACPProcess } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

// Hold the watchdog's timers so that only the test fires them.
function holdStallTimers() {
  const { setTimeout: realSet, clearTimeout: realClear } = globalThis
  const armed = new Map<unknown, { delay: number; fire: () => void }>()
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay: number, ...args: any[]) => {
    if (fn.name !== "onStallTick") return realSet(fn, delay, ...args)
    const handle = {}
    armed.set(handle, { delay, fire: fn })
    return handle
  }) as any
  globalThis.clearTimeout = ((handle: any) => { if (!armed.delete(handle)) realClear(handle) }) as any
  cleanups.push(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear })
  return {
    delays: () => [...armed.values()].map(timer => timer.delay),
    async tick() {
      await Bun.sleep(2) // A real timer never fires in the millisecond that armed it.
      expect(armed.size).toBe(1)
      const [[handle, timer]] = [...armed]
      armed.delete(handle)
      timer!.fire()
    },
  }
}

interface Prompt {
  session: string
  // Resolves once the client has handled the update.
  update(sessionUpdate: unknown, fields?: object): Promise<void>
  say(text: string): Promise<void>
  think(text: string): Promise<void>
  call(id: string): void
  end(stopReason?: string): void
  fail(): void
}

// A client whose prompts stay open until the test ends them; cancels and compactions are not answered.
function fixture(engine: Engine, stall?: KiroACPStallSettings) {
  const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
  const extensions: any[] = [], prompts: Prompt[] = [], turns: Array<{ parts: any[]; done: Promise<void> }> = []
  let updates = 0
  const h = v3Harness({ engine, onUpdate: () => { updates++ }, onExtension: (method, params) => {
    if (method === "_kiro/system/notify") extensions.push(params)
  } })
  process.env.TMPDIR = h.cwd
  delete process.env.XDG_RUNTIME_DIR
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true), timers = holdStallTimers()
  cleanups.push(async () => {
    ready.mockRestore()
    await h.dispose()
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
  })
  h.handle((message, proc: FakeACPProcess) => {
    if (message.method === "initialize" && engine === "v3") {
      proc.reply(message.id, { ...v3Initialize, agentCapabilities: { ...v3Initialize.agentCapabilities,
        _meta: { kiro: { strictSessionLoad: true, logging: { logDir: h.cwd } } } } })
      return true
    }
    if (message.method === "session/cancel" || message.method === "_kiro/session/compact") return true
    if (message.method !== "session/prompt") return
    const session = message.params.sessionId
    let open = true
    const finish = (reply: () => void) => { if (open) reply(); open = false }
    const update: Prompt["update"] = async (sessionUpdate, fields) => {
      const seen = updates
      proc.notify(engine === "v2" ? "_kiro.dev/session/update" : "session/update", { sessionId: session, update: { sessionUpdate, ...fields } })
      await until(() => updates > seen)
    }
    prompts.push({
      session, update,
      say: text => update("agent_message_chunk", { content: { type: "text", text } }),
      think: text => update("agent_thought_chunk", { content: { type: "text", text } }),
      call(id) {
        const args: string[] = proc.loaded.get(session)![0].args, path = args[args.indexOf("--tools") + 1]!
        const file = JSON.parse(readFileSync(path, "utf8"))
        const answer = fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, {
          method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
          body: JSON.stringify({ callId: id, toolName: "echo", args: {}, laneId: path, ...(file.laneGeneration ? { laneGeneration: file.laneGeneration } : {}) }),
        }).then(reply => reply.json(), () => undefined)
        cleanups.unshift(async () => { await answer })
      },
      end: (stopReason = "end_turn") => finish(() => proc.reply(message.id, { stopReason })),
      fail: () => finish(() => proc.error(message.id, -32000, "boom")),
    })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall })
  const send = (prompt: any[], name = "chat", abortSignal?: AbortSignal) => {
    const turn = { parts: [] as any[], done: Promise.resolve() }
    turn.done = (async () => {
      const { stream } = await model.doStream({ prompt, tools: echo, headers: affinity(name), abortSignal })
      for await (const part of stream) turn.parts.push(part)
    })()
    turns.push(turn)
    return turn
  }
  return {
    ...h, timers, extensions, prompts, send,
    async start(name = "chat", abortSignal?: AbortSignal) {
      const count = prompts.length + 1, turn = send([user(`${name} ${count}`)], name, abortSignal)
      await until(() => prompts.length === count)
      return { ...turn, prompt: prompts.at(-1)! }
    },
    // Send one of Kiro's v3 messages; resolves once the client has handled it.
    async notify(params: unknown) {
      const seen = extensions.length
      h.processes.at(-1)!.notify("_kiro/system/notify", params)
      await until(() => extensions.length > seen)
    },
    async finish() {
      for (const prompt of prompts) prompt.end()
      await Promise.all(turns.map(turn => turn.done))
    },
  }
}

// The text of every notice block, with the seconds of its closing line removed.
function notices(parts: any[]): string[] {
  const blocks = new Map<string, string>()
  for (const part of parts) if (part.type === "reasoning-delta" && part.id.startsWith("stall-"))
    blocks.set(part.id, (blocks.get(part.id) ?? "") + part.delta.replace(/ after [\d.]+s/, ""))
  return [...blocks.values()]
}
const status = (parts: any[]) => parts.findLast(part => /^(text|reasoning)-end$/.test(part.type))?.providerMetadata?.kiro?.status

test("a turn counts as silent after 300 seconds by default", async () => {
  const f = fixture("v2")
  await f.start()
  expect(f.timers.delays()).toEqual([300_000])
  await f.finish()
})

const chunk = { toolCallId: "write", title: "Write", kind: "edit" }

test("silence while Kiro writes a tool call is not a stall", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  const outputs: Array<[string, object?]> = [
    ["agent_message_chunk", { content: { text: "text" } }], ["agent_thought_chunk", { content: { text: "thought" } }],
    ["tool_call", { toolCallId: "write", title: "Write" }], ["tool_call_update", { toolCallId: "write", status: "completed" }],
  ]
  for (const [kind, fields] of outputs) {
    await prompt.update("tool_call_chunk", chunk)
    expect(f.timers.delays()).toEqual([])
    await prompt.update("session_info_update")
    expect(f.timers.delays()).toEqual([])
    await prompt.update(kind, fields)
    expect(f.timers.delays()).toEqual([50])
  }
  await f.finish()
  expect(notices(parts)).toEqual([])
  expect(status(parts)).toBeUndefined()
})

test("the timer works again after the written tool call has its result", async () => {
  const f = fixture("v2", { afterMs: 50 }), first = await f.start()
  await first.prompt.update("tool_call_chunk", chunk)
  expect(f.timers.delays()).toEqual([])
  first.prompt.call("write")
  await until(() => f.timers.delays().length === 1)
  await first.done
  const resumed = f.send([user("chat 1"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "write", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "write", toolName: "echo", output: { type: "text", value: "ok" } }] }])
  await until(() => f.timers.delays().length === 1)
  await f.timers.tick()
  await first.prompt.say("done")
  await f.finish()
  expect(notices(resumed.parts)).toEqual(["Kiro: no output for 0.1s - still waiting for output.\noutput resumed"])
})

test("a tool call that Kiro starts to write closes an open notice", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  await f.timers.tick()
  await prompt.update("tool_call_chunk", chunk)
  await f.finish()
  expect(notices(parts)).toEqual(["Kiro: no output for 0.1s - still waiting for output.\noutput resumed"])
})
