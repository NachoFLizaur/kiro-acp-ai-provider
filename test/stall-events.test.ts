import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { ACPClient } from "../src/acp-client"
import type { KiroACPStallEvent, KiroACPStallSettings } from "../src/index"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v2Engine, v3Engine } from "../src/kiro-engine"
import { kiroChatLogPath, readStallHintDetail } from "../src/kiro-log-hint"
import { SteeringLedger } from "../src/steering-ledger"
import { assistant, echo, engines, user, type Engine } from "./session-choice-fixture"
import { PNG } from "./held-calls-fixture"
import { v3Harness, v3Initialize, type FakeACPProcess } from "./v3-fixtures"

setDefaultTimeout(20_000)

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

// The clock of the tests stands still, so waits measure real time.
async function until(predicate: () => boolean) {
  for (const end = performance.now() + 4000; !predicate(); await Bun.sleep(1))
    if (performance.now() > end) throw new Error("Condition was not reached")
}

// Hold the watchdog's timers and the clock, so that only the test fires and moves them.
function holdStallTimers() {
  const { setTimeout: realSet, clearTimeout: realClear } = globalThis, realNow = Date.now
  const armed = new Map<unknown, { at: number; fire: () => void }>()
  let now = Date.now()
  Date.now = () => now
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay: number, ...args: any[]) => {
    // An abort without an answer need not take its real time.
    if (fn.name !== "onStallTick") return realSet(fn, fn.name === "endUnanswered" ? 0 : delay, ...args)
    const handle = {}
    armed.set(handle, { at: now + delay, fire: fn })
    return handle
  }) as any
  globalThis.clearTimeout = ((handle: any) => { if (!armed.delete(handle)) realClear(handle) }) as any
  cleanups.push(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; Date.now = realNow })
  return {
    armed: () => armed.size,
    advance(ms: number) { now += ms },
    // Fire every timer that is armed now.
    tick() {
      for (const [handle, timer] of [...armed]) {
        armed.delete(handle)
        now = Math.max(now, timer.at)
        timer.fire()
      }
    },
  }
}

type Request = { headers?: any; tools?: typeof echo; abortSignal?: AbortSignal }
type Answer = boolean | void | Promise<boolean | void>
type Stall = Extract<KiroACPStallEvent, { state: "start" | "change" }>
const host = (id: string) => ({ "x-session-affinity": id, "x-opencode-session-id": id })

// A provider whose prompts stay open until the test ends them; cancels are not answered.
function fixture(engine: Engine, stall: KiroACPStallSettings = { afterMs: 50_000 }, sessionId?: string) {
  const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
  const events: KiroACPStallEvent[] = [], order: string[] = [], turns: Array<Promise<void>> = []
  const prompts: Array<ReturnType<typeof control>> = []
  let updates = 0
  const h = v3Harness({ engine })
  process.env.TMPDIR = h.cwd
  delete process.env.XDG_RUNTIME_DIR
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const handle = (ACPClient.prototype as any).handleNotification
  const handled = spyOn(ACPClient.prototype as any, "handleNotification").mockImplementation(function (this: ACPClient, ...args: any[]) {
    handle.apply(this, args)
    updates++
  })
  const provider = createKiroAcp({ cwd: h.cwd, engine, agent: "code", stall, sessionId })
  cleanups.push(async () => {
    await provider.shutdown()
    handled.mockRestore()
    ready.mockRestore()
    await h.dispose()
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
  })
  const timers = holdStallTimers()

  function control(id: number, session: string, proc: FakeACPProcess) {
    let open = true
    // Collects the frames that `burst` sends in one read.
    let frames: string[] | undefined
    const finish = (reply: () => void) => { if (open) reply(); open = false }
    // Resolves once the client has handled the notification.
    const notify = async (method: string, params: object) => {
      if (frames) { frames.push(JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId: session, ...params } })); return }
      const seen = updates
      proc.notify(method, { sessionId: session, ...params })
      await until(() => updates > seen)
    }
    const update = (sessionUpdate: string, fields: object = {}) =>
      notify(engine === "v2" ? "_kiro.dev/session/update" : "session/update", { update: { sessionUpdate, ...fields } })
    const v3Message = (message: string) => notify("_kiro/system/notify", { level: "warning", message })
    return {
      proc, update,
      // Send the updates of `run`, and the end or failure of the prompt, in one read.
      burst(run: () => void, last?: "end" | "fail") {
        frames = []
        run()
        const lines = frames
        frames = undefined
        if (last) finish(() => { lines.push(JSON.stringify({ jsonrpc: "2.0", id,
          ...(last === "end" ? { result: { stopReason: "end_turn" } } : { error: { code: -32000, message: "boom" } }) })) })
        proc.stdout.write(lines.map(line => line + "\n").join(""))
      },
      say: (text: string) => update("agent_message_chunk", { content: { type: "text", text } }),
      pause: () => engine === "v2" ? update("stream_stall_notice", { message: "raw" })
        : v3Message("The model response paused unexpectedly. Waiting for it to resume…"),
      load: () => engine === "v2" ? update("retry_warning", { message: "raw", capacity: true })
        : v3Message("The selected model is experiencing high load."),
      announce: (toolCallId: string, fields: object = {}) => update("tool_call", { toolCallId, toolName: "echo", rawInput: {},
        _meta: { kiro: { serverName: proc.loaded.get(session)![0].name } }, ...fields }),
      settle: (toolCallId: string, status: string) => update("tool_call_update", { toolCallId, status,
        _meta: { kiro: { serverName: proc.loaded.get(session)![0].name, ...(status === "failed" ? { failureReason: "cancelled" } : {}) } } }),
      usage: () => update("session_info_update", { _meta: { kiro: { kind: "context_usage" } } }),
      // Send a tool call to the SDK as Kiro's bridge does.
      request(callId: string, lane = true) {
        const [{ args }] = proc.loaded.get(session)!, path = args[args.indexOf("--tools") + 1]
        const file = JSON.parse(readFileSync(path, "utf8"))
        const answer = fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, {
          method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
          body: JSON.stringify({ callId, toolName: "echo", args: {}, ...(lane ? { laneId: path } : {}), ...(file.laneGeneration ? { laneGeneration: file.laneGeneration } : {}) }),
        }).then(reply => reply.json(), () => undefined)
        cleanups.unshift(async () => { await answer })
      },
      call(callId: string) {
        if (engine === "v3") {
          void this.announce(`kiro-${callId}`)
          void this.usage()
        }
        this.request(callId)
      },
      meter: () => engine === "v2" ? notify("_kiro.dev/metadata", { meteringUsage: [{ value: 2, unit: "credit", unitPlural: "credits" }] })
        : update("session_info_update", { _meta: { kiro: { kind: "turn_completion", promptTurnSummaries: [{ unit: "credit", usage: 2 }] } } }),
      end: (stopReason = "end_turn") => finish(() => proc.reply(id, { stopReason })),
      fail: () => finish(() => proc.error(id, -32000, "boom")),
      // Nothing answers this prompt any more.
      lose: () => { open = false },
    }
  }

  let initialize: ((id: number, proc: FakeACPProcess) => void) | undefined
  h.handle((message, proc) => {
    if (message.method === "session/cancel") { result.onCancel?.(); return true }
    if (message.method === "initialize" && initialize) { initialize(message.id, proc); return true }
    if (message.method !== "session/prompt") return
    order.push("prompt")
    prompts.push(control(message.id, message.params.sessionId, proc))
    return true
  })
  const model = provider("model")
  const result = {
    ...h, provider, model, timers, events, order, prompts,
    onCancel: undefined as (() => void) | undefined,
    onInitialize(answer: typeof initialize) { initialize = answer },
    listen(answer: (event: KiroACPStallEvent) => Answer = () => {}) {
      return provider.onStall!(event => {
        events.push(event)
        order.push(event.state)
        return answer(event)
      })
    },
    send(prompt: any[], { headers = host("chat"), tools = echo, abortSignal }: Request = {}) {
      const parts: any[] = [], result = model.doStream({ prompt, tools, headers, abortSignal })
      const done = (async () => { for await (const part of (await result).stream) parts.push(part) })()
      turns.push(done)
      return { parts, done }
    },
    async start(name = "chat", request: Request = {}) {
      const count = prompts.length + 1, turn = this.send([user(`${name} ${count}`)], { headers: host(name), ...request })
      await until(() => prompts.length === count)
      return { ...turn, prompt: prompts.at(-1)! }
    },
    async finish() {
      for (const prompt of prompts) prompt.end()
      await Promise.all(turns)
    },
  }
  return result
}

// The history of the turn "chat 1" with the result of its tool call.
const withResult = [user("chat 1"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "held", toolName: "echo", input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "held", toolName: "echo", output: { type: "text", value: "ok" } }] }]
const PAUSED = "Kiro: the model's response paused - waiting for it to resume."
const LOADED = "Kiro: the request to the model is delayed - Kiro reports high load."
const silent = (seconds: number) => `Kiro: no output for ${seconds}s - still waiting for output.`

const stalls = (events: KiroACPStallEvent[]) => events.filter((event): event is Stall => event.state !== "end")
const states = (events: KiroACPStallEvent[]) => events.map(event => event.state)
const notices = (parts: any[]) => parts.filter(part => part.type === "reasoning-delta" && part.id.includes("stall-")).map(part => part.delta)
const isNotice = (part: any) => typeof part.id === "string" && part.id.includes("stall-")
const kiro = (parts: any[]) => parts.findLast(part => part.type === "text-end")?.providerMetadata?.kiro

const listeners: Record<string, () => Answer> = {
  "answers false": () => false,
  "answers nothing": () => {},
  "throws": () => { throw new Error("listener") },
  "answers false later": async () => false,
  "answers nothing later": async () => {},
  "rejects": async () => { throw new Error("listener") },
  "never answers": () => new Promise(() => {}),
}

type Fixture = ReturnType<typeof fixture>
// How a stall can end after "before" and two reports.
const endings: Record<string, (f: Fixture, turn: Awaited<ReturnType<Fixture["start"]>>) => Promise<unknown> | void> = {
  "output": async (_, { prompt }) => { await prompt.say("after"); prompt.end() },
  "reasoning": async (_, { prompt }) => { await prompt.update("agent_thought_chunk", { content: { type: "text", text: "after" } }); prompt.end() },
  "a tool call": (_, { prompt }) => prompt.call("held"),
  "the end of the turn": (_, { prompt }) => prompt.end(),
  "a failure": (_, { prompt }) => prompt.fail(),
  "a crash": async (f, { prompt }) => {
    prompt.lose()
    prompt.proc.exit(1)
    await until(() => f.prompts.length === 2)
    await f.prompts[1]!.say("after")
    f.prompts[1]!.end()
  },
}

for (const engine of engines) {
  test(`${engine}: a stall is told from its start over every change to its end`, async () => {
    const f = fixture(engine), begun = Date.now()
    f.listen()
    const { prompt } = await f.start()
    f.timers.advance(1_000)
    await prompt.say("before")
    f.timers.advance(5_000)
    await prompt.pause()
    await prompt.pause()
    await prompt.load()
    expect(states(f.events)).toEqual(["start", "change"])
    await prompt.say("after")
    f.timers.tick()
    await f.finish()
    const [first] = f.events, second = f.events[3]!, since = begun + 1_000
    expect(f.events).toEqual([
      { id: first!.id, sessionId: "chat", state: "start", notice: PAUSED, since },
      { id: first!.id, sessionId: "chat", state: "change", notice: LOADED, since },
      { id: first!.id, sessionId: "chat", state: "end" },
      { id: second.id, sessionId: "chat", state: "start", notice: silent(50), since: since + 5_000 },
      { id: second.id, sessionId: "chat", state: "end" },
    ])
    expect(second.id).not.toBe(first!.id)
  })

  // The stream of one turn with reports, silence and output after them.
  const run = async (listener?: () => Answer) => {
    const f = fixture(engine)
    if (listener) f.listen(event => event.state === "start" ? listener() : undefined)
    const { prompt, parts } = await f.start()
    await prompt.say("before")
    f.timers.advance(5_000)
    await prompt.pause()
    await prompt.load()
    f.timers.tick()
    await prompt.meter()
    await prompt.say("after")
    f.timers.tick()
    // Lets a later answer arrive.
    await new Promise(setImmediate)
    f.timers.tick()
    await f.finish()
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    return { parts, events: f.events }
  }

  for (const [name, listener] of Object.entries(listeners)) test(`${engine}: a listener that ${name} leaves the stream as it is without one`, async () => {
    const without = await run(), { parts, events } = await run(listener)
    expect(notices(without.parts)).toEqual([PAUSED, `\n${LOADED}`, "\noutput resumed after 50s", silent(50), "\nturn ended after 100s without further output"])
    expect(parts).toEqual(without.parts)
    expect(states(events)).toEqual(["start", "change", "end", "start", "change", "end"])
  })

  // Only v3 repeats the prompt of a crash.
  for (const [name, end] of Object.entries(endings)) if (engine === "v3" || name !== "a crash")
    test(`${engine}: a stall that ends with ${name} before an answer has the notice as without a listener`, async () => {
      const play = async (answer?: () => Answer) => {
        const f = fixture(engine)
        if (answer) f.listen(event => event.state === "start" ? answer() : undefined)
        const turn = await f.start()
        if (name !== "a crash") await turn.prompt.say("before")
        await turn.prompt.pause()
        await turn.prompt.load()
        await end(f, turn)
        await turn.done
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
        return turn.parts.map(part => typeof part.id === "string" ? { ...part, id: part.id.replace(/^recovered-\w+-/, "recovered-") } : part)
      }
      const without = await play()
      expect(notices(without)).toEqual([PAUSED, `\n${LOADED}`, expect.stringMatching(/^\n(output resumed|turn ended) after /)])
      expect(await play(() => new Promise(() => {}))).toEqual(without)
      expect((await play(async () => true)).some(isNotice)).toBe(false)
    })

  for (const later of [false, true]) test(`${engine}: a host that answers true${later ? " later" : ""} shows the stall instead of the stream`, async () => {
    const { parts, events } = await run(() => later ? Promise.resolve(true) : true)
    expect(states(events)).toEqual(["start", "change", "end", "start", "change", "end"])
    expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-delta", "text-end", "finish"])
    expect(kiro(parts)).toEqual({ credits: 2, creditsUnit: "credit", status: { stalledMs: 150_000 } })
  })

  test(`${engine}: a stall ends when a tool call is handed to the host`, async () => {
    const f = fixture(engine)
    f.listen()
    const { prompt, done } = await f.start()
    await prompt.pause()
    prompt.call("held")
    await done
    expect(states(f.events)).toEqual(["start", "end"])
  })

  for (const how of ["end", "fail"] as const) test(`${engine}: a stall ends with its turn (${how})`, async () => {
    const f = fixture(engine)
    f.listen(() => true)
    const { prompt, parts, done } = await f.start()
    await prompt.say("text")
    await prompt.pause()
    prompt[how]()
    await done
    expect(states(f.events)).toEqual(["start", "end"])
    expect(parts.some(isNotice)).toBe(false)
    expect(kiro(parts).status).toEqual({ stalledMs: 1 })
    expect(parts.at(-1).type).toBe(how === "end" ? "finish" : "error")
  })

  test(`${engine}: an abort ends the stall before Kiro answers, and none starts after it`, async () => {
    const f = fixture(engine), abort = new AbortController()
    f.listen()
    const { prompt, done } = await f.start("chat", { abortSignal: abort.signal })
    await prompt.pause()
    abort.abort()
    expect(states(f.events)).toEqual(["start", "end"])
    await prompt.load()
    f.timers.tick()
    await prompt.say("late")
    await prompt.pause()
    prompt.end("cancelled")
    await done
    expect(states(f.events)).toEqual(["start", "end"])
  })

  test(`${engine}: cancelTurn ends the stall at once`, async () => {
    const f = fixture(engine)
    f.listen()
    const { done, prompt } = await f.start()
    f.timers.tick()
    expect(f.provider.cancelTurn({ sessionId: "chat" })).toBe(true)
    expect(states(f.events)).toEqual(["start", "end"])
    await done
    prompt.end("cancelled")
    expect(states(f.events)).toEqual(["start", "end"])
  })

  test(`${engine}: a reader that cancels the stream ends the stall`, async () => {
    const f = fixture(engine)
    f.listen()
    const { stream } = await f.model.doStream({ prompt: [user("hello")], tools: echo, headers: host("chat") })
    await until(() => f.prompts.length === 1)
    f.timers.tick()
    await stream.cancel()
    await until(() => f.events.length > 1)
    expect(states(f.events)).toEqual(["start", "end"])
  })

  test(`${engine}: a crash of Kiro ends the stall${engine === "v3" ? " before the prompt is repeated" : ""}`, async () => {
    const f = fixture(engine)
    f.listen()
    const { prompt, done } = await f.start()
    await prompt.pause()
    prompt.lose()
    prompt.proc.exit(1)
    if (engine === "v3") {
      await until(() => f.prompts.length === 2)
      await f.prompts[1]!.pause()
    }
    await f.finish()
    await done
    expect(f.order).toEqual(engine === "v3" ? ["prompt", "start", "end", "prompt", "start", "end"] : ["prompt", "start", "end"])
    if (engine === "v3") expect(f.events[2]!.id).not.toBe(f.events[0]!.id)
  })

  test(`${engine}: shutdown ends the stalls of a turn and of a subagent`, async () => {
    const f = fixture(engine)
    f.listen()
    const turns = [await f.start("main"), await f.start("child", { headers: { ...host("child"), "x-parent-session-id": "main" } })]
    f.timers.tick()
    expect(states(f.events)).toEqual(["start", "start"])
    for (const { prompt } of turns) prompt.lose()
    await f.provider.shutdown()
    expect(states(f.events)).toEqual(["start", "start", "end", "end"])
    await Promise.allSettled(turns.map(turn => turn.done))
  })

  test(`${engine}: parallel turns and a subagent report under their own ids`, async () => {
    const f = fixture(engine)
    f.listen(event => event.sessionId === "child")
    const one = await f.start("one"), two = await f.start("two")
    const child = await f.start("child", { headers: { ...host("child"), "x-parent-session-id": "one" } })
    f.timers.tick()
    await f.finish()
    const started = f.events.filter(event => event.state === "start"), ended = f.events.filter(event => event.state === "end")
    expect(started.map(event => event.sessionId)).toEqual(["one", "two", "child"])
    expect(new Set(started.map(event => event.id)).size).toBe(3)
    expect(new Map(ended.map(event => [event.id, event.sessionId]))).toEqual(new Map(started.map(event => [event.id, event.sessionId])))
    expect([one, two, child].map(turn => notices(turn.parts).length > 0)).toEqual([true, true, false])
  })

  test(`${engine}: a side request without tools reports no stall and keeps its notice`, async () => {
    const f = fixture(engine)
    f.listen(() => true)
    const { parts } = await f.start("title", { tools: [] })
    f.timers.tick()
    await f.finish()
    expect(f.events).toEqual([])
    expect(notices(parts)).toEqual([silent(50), "\nturn ended after 50s without further output"])
  })
}

test("a request without a host session id reports a stall without one", async () => {
  const f = fixture("v2")
  f.listen()
  await f.start("chat", { headers: {} })
  f.timers.tick()
  await f.finish()
  expect(f.events.map(event => Object.keys(event).sort())).toEqual([["id", "notice", "since", "state"], ["id", "state"]])
})

test("with live off the events are the only live sign of a stall", async () => {
  const f = fixture("v2", { live: "off", afterMs: 50_000 })
  f.listen()
  const { prompt, parts } = await f.start()
  await prompt.say("text")
  await prompt.pause()
  await prompt.load()
  await prompt.say("more")
  f.timers.tick()
  await f.finish()
  expect(stalls(f.events).map(event => event.notice)).toEqual([PAUSED, LOADED, silent(50)])
  expect(states(f.events)).toEqual(["start", "change", "end", "start", "end"])
  expect(parts.some(isNotice)).toBe(false)
  expect(kiro(parts).status).toEqual({ stalledMs: 50_001 })
})

test("afterMs 0 reports nothing", async () => {
  const f = fixture("v2", { afterMs: 0 })
  f.listen(() => true)
  const { prompt } = await f.start()
  await prompt.pause()
  expect(f.timers.armed()).toBe(0)
  await f.finish()
  expect(f.events).toEqual([])
})

// Write one error line to kiro-cli's log.
function logError() {
  const path = kiroChatLogPath()
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${new Date().toISOString()} ERROR ServiceError { kind: ModelOverloadedError }\n`)
}
const OVERLOADED = "kiro-cli logged ModelOverloaded; the model may be overloaded and kiro-cli is retrying."

test("every tick of an unexplained silence tells the new seconds, and the stream only the first", async () => {
  const f = fixture("v2")
  f.listen()
  const { parts } = await f.start()
  for (let i = 0; i < 3; i++) f.timers.tick()
  await f.finish()
  expect(states(f.events)).toEqual(["start", "change", "change", "end"])
  expect(stalls(f.events).map(event => event.notice)).toEqual([silent(50), silent(100), silent(150)])
  expect(notices(parts)).toEqual([silent(50), "\nturn ended after 150s without further output"])
})

for (const shown of [true, false]) test(`a tick replaces a reported problem only with new log evidence (${shown ? "host" : "stream"} shows it)`, async () => {
  const f = fixture("v2"), reads = spyOn(v2Engine, "stallLog")
  cleanups.push(() => reads.mockRestore())
  // Reads of one file share their result, and a later one ends later.
  const read = async (count: number) => {
    expect(reads).toHaveBeenCalledTimes(count)
    return readStallHintDetail(0, kiroChatLogPath())
  }
  f.listen(() => shown)
  const { prompt, parts } = await f.start()
  await prompt.pause()
  expect(await read(1)).toBeUndefined()
  f.timers.tick()
  expect(await read(2)).toBeUndefined()
  expect(states(f.events)).toEqual(["start"])
  logError()
  f.timers.tick()
  expect((await read(3))?.reason).toBe("ModelOverloaded")
  f.timers.tick()
  await read(4)
  f.timers.tick()
  await prompt.say("text")
  await f.finish()
  const evidence = `Kiro: no output for 150s - ${OVERLOADED}`
  expect(stalls(f.events).map(event => event.notice)).toEqual([PAUSED, evidence])
  expect(notices(parts)).toEqual(shown ? [] : [PAUSED, `\n${evidence}`, "\noutput resumed after 200s (ModelOverloaded)"])
  expect(kiro(parts).status).toMatchObject({ stalledMs: 200_000, reason: "ModelOverloaded" })
})

// A host whose answers to a start come when the test gives them.
function deciding(f: ReturnType<typeof fixture>, count = 1) {
  const answers: Array<(answer: boolean) => void> = []
  for (let i = 0; i < count; i++)
    f.provider.onStall!(event => event.state === "start" ? new Promise<boolean>(resolve => { answers.push(resolve) }) : undefined)
  return answers
}

test("a late false writes every notice that was told so far, and the block goes on as usual", async () => {
  const f = fixture("v2"), [answer] = [deciding(f)], { prompt, parts } = await f.start()
  await prompt.say("before")
  await prompt.pause()
  await prompt.load()
  await prompt.pause()
  expect(notices(parts)).toEqual([])
  answer[0]!(false)
  await until(() => notices(parts).length > 0)
  expect(notices(parts)).toEqual([PAUSED, `\n${LOADED}`, `\n${PAUSED}`])
  await prompt.load()
  await prompt.say("after")
  await f.finish()
  expect(notices(parts)).toEqual([PAUSED, `\n${LOADED}`, `\n${PAUSED}`, `\n${LOADED}`, expect.stringContaining("output resumed")])
  expect(parts.filter(part => /^text-(start|end)$/.test(part.type))).toHaveLength(4)
})

test("a late false after repeated ticks writes only the first", async () => {
  const f = fixture("v2"), answers = deciding(f), { parts } = await f.start()
  f.timers.tick()
  f.timers.tick()
  answers[0]!(false)
  await until(() => notices(parts).length > 0)
  f.timers.tick()
  await f.finish()
  expect(notices(parts)).toEqual([silent(50), "\nturn ended after 150s without further output"])
})

for (const late of [true, false]) test(`a late ${late} to a stall that is over changes nothing, even while the next one is open`, async () => {
  const f = fixture("v2"), answers = deciding(f), { prompt, parts } = await f.start()
  await prompt.pause()
  await prompt.say("text")
  const first = [PAUSED, expect.stringContaining("output resumed")]
  await until(() => notices(parts).length > 1)
  await prompt.load()
  answers[0]!(late)
  await prompt.update("session_info_update")
  await new Promise(setImmediate)
  expect(notices(parts)).toEqual(first)
  answers[1]!(false)
  await until(() => notices(parts).length > 2)
  await f.finish()
  expect(notices(parts)).toEqual([...first, LOADED, expect.stringContaining("turn ended")])
})

test("a late true after a crash changes nothing while the prompt is repeated", async () => {
  const f = fixture("v3"), answers = deciding(f), { prompt, parts, done } = await f.start()
  f.listen()
  await prompt.pause()
  f.handle(message => {
    // The new session waits for the late answer.
    if (message.method === "session/new") answers[0]!(true)
  })
  prompt.lose()
  prompt.proc.exit(1)
  await done
  expect(notices(parts)).toEqual([PAUSED, expect.stringContaining("turn ended")])
})

test("a late false after an abort writes nothing", async () => {
  const f = fixture("v2"), answers = deciding(f), abort = new AbortController()
  const { prompt, parts, done } = await f.start("chat", { abortSignal: abort.signal })
  await prompt.pause()
  abort.abort()
  answers[0]!(false)
  await prompt.update("session_info_update")
  prompt.end("cancelled")
  await done
  expect(notices(parts)).toEqual([])
})

test("nothing is written while an answer is pending", async () => {
  const f = fixture("v2")
  deciding(f)
  const { prompt, parts } = await f.start()
  await prompt.say("before")
  await prompt.pause()
  f.timers.tick()
  await new Promise(setImmediate)
  expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta"])
  await f.finish()
})

test("a true that arrived counts although another listener never answers", async () => {
  const f = fixture("v2"), answers = deciding(f, 2), { prompt, parts } = await f.start()
  await prompt.pause()
  answers[1]!(true)
  await prompt.load()
  await prompt.say("text")
  await f.finish()
  expect(parts.some(isNotice)).toBe(false)
})

test("a pending answer writes nothing after an abort or a cancelled turn", async () => {
  for (const how of ["abort", "cancel"]) {
    const f = fixture("v2"), abort = new AbortController()
    deciding(f)
    const { prompt, parts, done } = await f.start("chat", { abortSignal: abort.signal })
    await prompt.pause()
    if (how === "abort") abort.abort()
    else f.provider.cancelTurn({ sessionId: "chat" })
    prompt.end("cancelled")
    await done
    expect(notices(parts)).toEqual([])
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  }
})

test("one true among several listeners is enough, now or later", async () => {
  const f = fixture("v2"), other: string[] = []
  f.listen(() => { throw new Error("listener") })
  const off = f.provider.onStall!(event => { other.push(event.state); return true })
  const answers = deciding(f, 2), { prompt, parts } = await f.start()
  await prompt.pause()
  await prompt.say("one")
  off()
  await prompt.pause()
  answers[2]!(false)
  answers[3]!(true)
  await prompt.load()
  await prompt.say("two")
  await f.finish()
  expect(states(f.events)).toEqual(["start", "end", "start", "change", "end"])
  expect(other).toEqual(["start", "end"])
  expect(parts.some(isNotice)).toBe(false)
})

test("a listener hears every stall that starts while it is subscribed, up to its end", async () => {
  const f = fixture("v2"), late: string[] = [], off = f.listen(() => true), { prompt, parts } = await f.start()
  await prompt.pause()
  const offLate = f.provider.onStall!(event => { late.push(event.state) })
  off()
  await prompt.load()
  await prompt.say("text")
  expect(states(f.events)).toEqual(["start", "change", "end"])
  expect(late).toEqual([])
  expect(parts.some(isNotice)).toBe(false)
  await prompt.pause()
  offLate()
  await prompt.load()
  await prompt.say("more")
  await prompt.pause()
  await f.finish()
  expect(states(f.events)).toEqual(["start", "change", "end"])
  expect(late).toEqual(["start", "change", "end"])
  expect(notices(parts).filter(text => text.includes("Kiro:"))).toEqual([PAUSED, `\n${LOADED}`, PAUSED])
})

test("a listener that another one removes during the start hears nothing of the stall, even when it comes back", async () => {
  const f = fixture("v2"), second: string[] = [], listener = (event: KiroACPStallEvent) => { second.push(event.state) }
  let off = () => {}
  f.listen(event => { if (event.state === "start") off() })
  off = f.provider.onStall!(listener)
  const { prompt } = await f.start()
  await prompt.pause()
  f.provider.onStall!(listener)
  await prompt.load()
  await f.finish()
  expect(states(f.events)).toEqual(["start", "change", "end"])
  expect(second).toEqual([])
})

test("a listener that cancels the turn at the start gets the end, and no later listener a start", async () => {
  const f = fixture("v2"), second: string[] = []
  f.listen(event => { if (event.state === "start") f.provider.cancelTurn({ sessionId: "chat" }) })
  f.provider.onStall!(event => { second.push(event.state) })
  const { parts, done } = await f.start()
  f.timers.tick()
  await done
  expect(states(f.events)).toEqual(["start", "end"])
  expect(second).toEqual([])
  expect(parts.map(part => part.type)).toEqual(["error"])
})

test("a listener that cancels the turn at the end of a stall keeps its tool call from the host", async () => {
  const f = fixture("v2")
  const { prompt, parts, done } = await f.start()
  prompt.call("held")
  await until(() => f.provider.getClient().getIPCServer()!.hasPendingCall("held"))
  f.listen(event => { if (event.state === "end") f.provider.cancelTurn({ sessionId: "chat" }) })
  await prompt.pause()
  await done
  expect(states(f.events)).toEqual(["start", "end"])
  expect(parts.filter(part => !isNotice(part)).map(part => part.type)).toEqual(["stream-start", "error"])
  expect(Reflect.get(f.model, "pendingTurns").size).toBe(0)
})

test("rejected answers to a change and an end are ignored", async () => {
  const f = fixture("v2")
  f.listen(async event => { if (event.state !== "start") throw new Error("listener"); return true })
  const { prompt, parts } = await f.start()
  await prompt.pause()
  await prompt.load()
  await prompt.say("text")
  await f.finish()
  expect(states(f.events)).toEqual(["start", "change", "end"])
  expect(parts.at(-1).type).toBe("finish")
})

for (const shown of [true, false]) test(`a generated answer ${shown ? "leaves out" : "contains"} the notice of a stall that the ${shown ? "host" : "stream"} shows`, async () => {
  const f = fixture("v2")
  f.listen(() => shown)
  const result = f.model.doGenerate({ prompt: [user("hello")], tools: echo, headers: host("chat") })
  await until(() => f.prompts.length === 1)
  await f.prompts[0]!.pause()
  await f.prompts[0]!.say("text")
  await f.finish()
  const { content } = await result
  expect(states(f.events)).toEqual(["start", "end"])
  expect(content.map(part => part.type)).toEqual(shown ? ["text"] : ["reasoning", "text"])
})

type Turn = { parts: any[]; done: Promise<void>; prompt: Fixture["prompts"][number]; abort: AbortController }
// How a turn can end during a stall and before it wrote anything.
const silentEnds: Record<string, (turn: Turn) => Promise<unknown> | void> = {
  "its end": async ({ prompt }) => { await prompt.meter(); prompt.end() },
  "a failure": ({ prompt }) => prompt.fail(),
  "an abort that Kiro answers": ({ prompt, abort }) => { abort.abort(); prompt.end("cancelled") },
  "an abort that Kiro does not answer": ({ abort }) => abort.abort(),
}
const metadata = (parts: any[]) => parts.filter(part => part.type === "reasoning-end").map(part => part.providerMetadata)

for (const engine of engines) for (const [name, end] of Object.entries(silentEnds)) for (const later of [false, true])
  test(`${engine}: a turn without output keeps the status of a stall that the host shows after ${name}${later ? " of a later step" : ""}`, async () => {
    const play = async (answer?: () => Answer, live?: "off") => {
      const f = fixture(engine, { afterMs: 50_000, live }), abort = new AbortController()
      if (answer) f.listen(event => event.state === "start" ? answer() : undefined)
      let turn: { parts: any[]; done: Promise<void>; prompt: Turn["prompt"] } = await f.start("chat", { abortSignal: later ? undefined : abort.signal })
      if (later) {
        await turn.prompt.pause()
        f.timers.advance(7_000)
        turn.prompt.call("held")
        await turn.done
        turn = { ...turn, ...f.send(withResult, { abortSignal: abort.signal }) }
        await until(() => f.timers.armed() === 1)
      }
      await turn.prompt.pause()
      f.timers.advance(5_000)
      await end({ ...turn, abort })
      await turn.done
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      return turn.parts
    }
    const without = await play(), shown = await play(() => true)
    expect(metadata(without)).toEqual([{ kiro: expect.objectContaining({ status: { stalledMs: later ? 12_000 : 5_000 } }) }])
    const strip = (parts: any[]) => parts.filter(part => part.type !== "reasoning-delta")
    expect(shown.map(part => part.type)).toEqual(strip(without).map(part => part.type))
    expect(shown.filter(part => part.type !== "finish")).toEqual(strip(without).filter(part => part.type !== "finish"))
    if (name.startsWith("an abort")) expect(metadata(await play(() => new Promise(() => {})))).toEqual(metadata(without))
    expect((await play(() => true, "off")).some(isNotice)).toBe(false)
  })

test("a cancelled turn without output has no block for a stall that the host shows", async () => {
  const f = fixture("v2")
  f.listen(() => true)
  const { prompt, parts, done } = await f.start()
  await prompt.pause()
  f.provider.cancelTurn({ sessionId: "chat" })
  await done
  expect(parts.map(part => part.type)).toEqual(["error"])
})

test("a generated answer without output keeps the status of a stall that the host shows", async () => {
  const f = fixture("v2")
  f.listen(() => true)
  const result = f.model.doGenerate({ prompt: [user("hello")], tools: echo, headers: host("chat") })
  await until(() => f.prompts.length === 1)
  await f.prompts[0]!.pause()
  f.prompts[0]!.end()
  expect((await result).content).toEqual([{ type: "reasoning", text: "", providerMetadata: { kiro: { status: { stalledMs: 1 } } } }])
})

for (const engine of engines) {
  test(`${engine}: a stall after a tool result reports with a new id`, async () => {
    const f = fixture(engine)
    f.listen()
    const { prompt, done } = await f.start()
    await prompt.pause()
    prompt.call("held")
    await done
    f.send(withResult)
    await until(() => f.timers.armed() === 1)
    await prompt.pause()
    await prompt.say("done")
    await f.finish()
    expect(states(f.events)).toEqual(["start", "end", "start", "end"])
    expect(f.events.map(event => event.sessionId)).toEqual(Array(4).fill("chat"))
    expect(f.events[2]!.id).not.toBe(f.events[0]!.id)
    expect(f.events[3]!.id).toBe(f.events[2]!.id)
  })

  test(`${engine}: the follow-up for an image from a tool keeps the stall time of the prompt that it replaces`, async () => {
    const f = fixture(engine, { afterMs: 50_000 })
    f.listen(() => true)
    const { prompt, done } = await f.start()
    await prompt.pause()
    f.timers.advance(5_000)
    prompt.call("held")
    await done
    const image = { type: "content", value: [PNG] }
    f.onCancel = () => prompt.end("cancelled")
    const resumed = f.send([...withResult.slice(0, 2), { role: "tool", content: [{ type: "tool-result", toolCallId: "held", toolName: "echo", output: image }] }])
    await until(() => f.prompts.length === 2)
    await f.prompts[1]!.say("done")
    f.prompts[1]!.end()
    await resumed.done
    expect(kiro(resumed.parts)?.status).toEqual({ stalledMs: 5_000 })
  })

  for (const [name, headers] of [["a fork", { "x-session-affinity": "chat", "x-opencode-session-id": "fork" }], ["a side question", host("chat")]] as const)
    test(`${engine}: ${name} beside an open turn reports its own stall`, async () => {
      const f = fixture(engine)
      f.listen()
      await f.start()
      f.send([user("chat 1"), assistant("so far"), user("side question")], { headers })
      await until(() => f.prompts.length === 2)
      f.timers.tick()
      expect(f.events.map(event => event.sessionId)).toEqual(["chat", headers["x-opencode-session-id"]])
      await f.prompts[1]!.say("answer")
      expect(states(f.events)).toEqual(["start", "start", "end"])
      expect(f.events[2]!.id).toBe(f.events[1]!.id)
      await f.finish()
      expect(new Set(f.events.map(event => event.id)).size).toBe(2)
      expect(states(f.events)).toEqual(["start", "start", "end", "end"])
    })

  test(`${engine}: a request whose tool result cannot be sent ends its stall and reports none after it`, async () => {
    const f = fixture(engine)
    f.listen()
    const { prompt, done } = await f.start()
    prompt.call("held")
    await done
    let fail = (_error: Error) => {}
    const steer = spyOn(SteeringLedger.prototype, "steerMessages").mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    cleanups.push(() => steer.mockRestore())
    const resumed = f.send(withResult)
    await until(() => steer.mock.calls.length === 1)
    f.timers.tick()
    expect(states(f.events)).toEqual(["start"])
    fail(new Error("not sent"))
    await expect(resumed.done).rejects.toThrow("not sent")
    expect(states(f.events)).toEqual(["start", "end"])
    expect(f.prompts).toHaveLength(1)
    await prompt.say("late")
    await prompt.pause()
    expect(f.timers.armed()).toBe(0)
    expect(states(f.events)).toEqual(["start", "end"])
    // The turn still waits for the result.
    steer.mockRestore()
    f.send(withResult)
    await until(() => f.timers.armed() === 1)
    prompt.end()
    await Promise.allSettled([resumed.done])
  })

  for (const last of ["end", "fail"] as const) test(`${engine}: an answer that is there at once counts before output of the same read (${last})`, async () => {
    const play = async (answer?: () => Answer) => {
      const f = fixture(engine)
      if (answer) f.listen(event => event.state === "start" ? answer() : undefined)
      const { prompt, parts, done } = await f.start()
      prompt.burst(() => {
        for (const text of ["one", "two", "three", "four"]) {
          void prompt.pause()
          void prompt.load()
          void prompt.say(text)
          void prompt.say("!")
        }
        void prompt.pause()
      }, last)
      await done
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      return { parts, events: f.events }
    }
    const without = await play(), shown = await play(async () => true), refused = await play(async () => false)
    expect(shown.parts.some(isNotice)).toBe(false)
    expect(shown.parts.flatMap(part => part.type === "text-delta" ? [part.delta] : [])).toEqual(["one", "!", "two", "!", "three", "!", "four", "!"])
    expect(shown.parts.at(-1).type).toBe(last === "end" ? "finish" : "error")
    expect(kiro(shown.parts).status).toEqual({ stalledMs: 5 })
    expect(states(shown.events)).toEqual([...Array(4).fill(["start", "change", "end"]).flat(), "start", "end"])
    expect(refused.parts).toEqual(without.parts)
  })
}

test("the end of a stall removes its abort listener", async () => {
  const f = fixture("v2"), added = spyOn(AbortSignal.prototype, "addEventListener"), removed = spyOn(AbortSignal.prototype, "removeEventListener")
  cleanups.push(() => { added.mockRestore(); removed.mockRestore() })
  f.listen()
  const { prompt } = await f.start()
  added.mockClear()
  await prompt.pause()
  const [[, listener]] = added.mock.calls
  removed.mockClear()
  await prompt.say("text")
  expect(removed.mock.calls.map(call => call[1])).toContain(listener)
  await f.finish()
})

test("a request without tools that resumes the configured session reports its stall", async () => {
  const f = fixture("v2", undefined, "session-configured")
  f.listen()
  await f.start("chat", { tools: [], headers: {} })
  f.timers.tick()
  await f.finish()
  expect(states(f.events)).toEqual(["start", "end"])
})

for (const how of ["succeeds", "fails", "is aborted"] as const) for (const reported of [true, false])
  test(`a silence that goes on while a prompt is repeated is a new stall until that ${how} (after ${reported ? "a report" : "silence"})`, async () => {
    const play = async (...answers: Answer[]) => {
      const f = fixture("v3"), abort = new AbortController()
      if (answers.length) f.listen(event => event.state === "start" ? answers.shift() : undefined)
      const { prompt, parts, done } = await f.start("chat", { abortSignal: abort.signal })
      if (reported) await prompt.pause()
      else f.timers.tick()
      const { since } = stalls(f.events)[0] ?? {}
      let go: (() => void) | undefined
      f.onInitialize((id, proc) => { go = () => how === "succeeds" ? proc.reply(id, v3Initialize) : proc.error(id, -32000, "no start") })
      prompt.lose()
      prompt.proc.exit(1)
      await until(() => !!go)
      f.timers.tick()
      f.timers.tick()
      if (how === "is aborted") abort.abort()
      go!()
      if (how === "succeeds") {
        await until(() => f.prompts.length === 2)
        await f.prompts[1]!.say("answer")
        f.prompts[1]!.end()
      }
      await done
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      return { events: f.events, since, parts: parts.map(part => typeof part.id === "string" ? { ...part, id: part.id.replace(/^recovered-\w+-/, "recovered-") } : part)
        .filter(part => part.type !== "finish") }
    }
    const first = reported ? 50 : 100, ended = expect.stringContaining(`turn ended after ${first + 50}s`)
    const without = await play(), refused = await play(false, false), later = await play(false, true), back = await play(true, false), shown = await play(true, true)
    expect(notices(without.parts)).toEqual([reported ? PAUSED : silent(50), ended])
    expect(refused.parts).toEqual(without.parts)
    expect(later.parts).toEqual(without.parts)
    expect(notices(back.parts)).toEqual([silent(first), ended])
    expect(notices(shown.parts)).toEqual([])
    expect(metadata(shown.parts)).toEqual(metadata(without.parts))
    for (const { events, since } of [refused, later, back, shown]) {
      expect(states(events)).toEqual(["start", "end", "start", "change", "end"])
      expect(stalls(events).slice(1)).toEqual([
        { id: events[2]!.id, sessionId: "chat", state: "start", notice: silent(first), since: since! },
        { id: events[2]!.id, sessionId: "chat", state: "change", notice: silent(first + 50), since: since! },
      ])
      expect(events[4]!.id).toBe(events[2]!.id)
      expect(events[2]!.id).not.toBe(events[0]!.id)
    }
  })

test("a host that took a stall over and unsubscribed gets nothing of the silence while the prompt is repeated", async () => {
  const f = fixture("v3"), off = f.listen(() => true), { prompt, parts, done } = await f.start()
  await prompt.pause()
  let fail: (() => void) | undefined
  f.onInitialize((id, proc) => { fail = () => proc.error(id, -32000, "no start") })
  off()
  prompt.lose()
  prompt.proc.exit(1)
  await until(() => !!fail)
  f.timers.tick()
  fail!()
  await done
  expect(states(f.events)).toEqual(["start", "end"])
  expect(notices(parts)).toEqual([silent(50), expect.stringContaining("turn ended after 50s")])
})

// What the lane router knows of a session's tool calls.
const correlations = (f: Fixture) => [...Reflect.get(f.provider.getClient().getLaneRouter()!, "lanes").values()]
  .map((lane: any) => [...lane.pendingCorrelations.values()].map((call: any) => [call.toolCallId, call.hostCallId]))
const laterTrue = async () => true

for (const engine of engines) for (const pending of [true, false]) for (const status of ["failed", "completed"])
  test(`${engine}: a tool call that ${status} in the read of a report is tracked as without a listener (${pending ? "with" : "without"} its host call)`, async () => {
    const play = async (answer?: () => Answer) => {
      const f = fixture(engine), cancelled: string[] = []
      f.provider.onToolCallCancelled!(id => { cancelled.push(id) })
      if (answer) f.listen(answer)
      const { prompt, parts, done } = await f.start(), ipc = f.provider.getClient().getIPCServer()!
      if (pending) {
        prompt.request("first")
        await until(() => ipc.hasPendingCall("first"))
      }
      prompt.burst(() => {
        void prompt.pause()
        void prompt.say("one")
        void prompt.load()
        void prompt.announce("T")
        void prompt.settle("T", status)
      })
      await until(() => notices(parts).length > 2 || !!answer && parts.length > 2)
      const known = [correlations(f), [...cancelled]]
      // The retry has the same name and arguments.
      void prompt.announce("U")
      prompt.request("second")
      await until(() => ipc.hasPendingCall("second"))
      const retried = correlations(f)
      await prompt.settle("U", "failed")
      const result = { known, retried, cancelled, left: correlations(f), pending: ["first", "second"].map(id => ipc.hasPendingCall(id)) }
      if (engine === "v2" || pending && status === "completed") await done
      f.provider.cancelTurn({ sessionId: "chat" })
      await done
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      return result
    }
    const without = await play()
    if (engine === "v3" && status === "failed") {
      expect(without.known).toEqual([[[]], pending ? ["first"] : []])
      expect(without.retried).toEqual([[["U", "second"]]])
      expect(without.cancelled).toEqual(pending ? ["first", "second"] : ["second"])
    }
    expect(await play(laterTrue)).toEqual(without)
  })

test("a boundary in the read of several reports hands its tool call over after the text before it", async () => {
  const play = async (answer?: () => Answer) => {
    const f = fixture("v3")
    if (answer) f.listen(answer)
    const { prompt, parts, done } = await f.start()
    prompt.request("held")
    await until(() => f.provider.getClient().getIPCServer()!.hasPendingCall("held"))
    prompt.burst(() => {
      void prompt.announce("T")
      for (const text of ["one", "two", "three"]) {
        void prompt.pause()
        void prompt.say(text)
      }
      void prompt.usage()
    })
    await done
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    return parts.filter(part => !isNotice(part) && !part.type.startsWith("text-") || part.type === "text-delta")
  }
  const without = await play()
  expect(without.map(part => part.type)).toEqual(["stream-start", "text-delta", "text-delta", "text-delta",
    "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "finish"])
  expect(await play(laterTrue)).toEqual(without)
})

test("a waiting call that an announcement in the read of a report releases comes after the held text", async () => {
  const f = fixture("v2")
  f.listen(laterTrue)
  const { prompt, parts, done } = await f.start("one")
  await f.start("two")
  prompt.request("held", false)
  await until(() => f.provider.getClient().getLaneRouter()!.getBufferedCallCount() === 1)
  prompt.burst(() => {
    void prompt.pause()
    void prompt.say("text")
    void prompt.load()
    void prompt.announce("T")
  })
  await done
  expect(notices(parts)).toEqual([])
  expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end",
    "tool-input-start", "tool-input-delta", "tool-input-end", "tool-call", "finish"])
  f.provider.cancelTurn({ sessionId: "one" })
})

for (const engine of engines) for (const where of ["announcement", "output"]) test(`${engine}: an update that fails in the read of a report warns once, and the next ones go on (${where})`, async () => {
  const play = async (answer?: () => Answer) => {
    const f = fixture(engine), warned = spyOn(console, "warn").mockImplementation(() => {})
    if (answer) f.listen(answer)
    const { prompt, parts, done } = await f.start(), adapter = engine === "v2" ? v2Engine : v3Engine
    let reads = 0
    const log = spyOn(adapter, "stallLog").mockImplementation(() => {
      if (where === "output" && ++reads > 1 && reads < 4) throw new Error("secret")
      return undefined
    })
    prompt.burst(() => {
      void prompt.pause()
      for (const id of ["a", "b"]) void (where === "output" ? prompt.say(id) : prompt.announce(id, { title: 1 }))
      void prompt.say("text")
    }, "end")
    await done
    const warnings = warned.mock.calls.map(call => call.join(" "))
    log.mockRestore(); warned.mockRestore()
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    return { warnings, text: parts.filter(part => part.type === "text-delta").map(part => part.delta) }
  }
  const without = await play()
  expect(without).toEqual({ warnings: ["Kiro prompt onUpdate callback failed; later failures are not reported."], text: ["text"] })
  expect(await play(laterTrue)).toEqual(without)
})

for (const how of ["end", "fail"] as const) for (const kind of ["meter", "usage"] as const)
  test(`v3: a ${kind} update before a turn without output (${how}) keeps the status of a silence that the host shows`, async () => {
    const play = async (answer?: () => Answer, live?: "off", output = false) => {
      const f = fixture("v3", { afterMs: 50_000, live })
      if (answer) f.listen(answer)
      const { prompt, parts, done } = await f.start()
      f.timers.tick()
      await prompt[kind]()
      if (output) await prompt.settle("internal", "completed")
      prompt[how]()
      await done
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
      return parts
    }
    const without = await play()
    expect(notices(without)).toEqual([silent(50), "\noutput resumed after 50s"])
    expect(metadata(without)).toEqual([undefined])
    const status = { status: { stalledMs: 50_000 } }
    expect(metadata(await play(() => true))).toEqual([{ kiro: how === "end" && kind === "meter" ? { credits: 2, creditsUnit: "credit", ...status } : status }])
    expect(metadata(await play(() => false))).toEqual([undefined])
    expect(metadata(await play(() => new Promise(() => {})))).toEqual([undefined])
    expect(metadata(await play(() => true, undefined, true))).toEqual([])
    expect((await play(() => true, "off")).some(isNotice)).toBe(false)
  })
