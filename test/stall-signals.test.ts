import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { KiroACPLanguageModel, type KiroACPStallSettings } from "../src/kiro-acp-model"
import { v2Engine, v3Engine } from "../src/kiro-engine"
import { kiroChatLogPath, readStallHintDetail } from "../src/kiro-log-hint"
import { affinity, assistant, echo, user, type Engine } from "./session-choice-fixture"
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
  const armed = new Map<unknown, { at: number; delay: number; fire: () => void }>()
  let armings = 0, now = Date.now()
  Date.now = () => now
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay: number, ...args: any[]) => {
    if (fn.name !== "onStallTick") return realSet(fn, delay, ...args)
    const handle = {}
    armings++
    armed.set(handle, { at: now + delay, delay, fire: fn })
    return handle
  }) as any
  globalThis.clearTimeout = ((handle: any) => { if (!armed.delete(handle)) realClear(handle) }) as any
  cleanups.push(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear; Date.now = realNow })
  return {
    armings: () => armings,
    delays: () => [...armed.values()].map(timer => timer.delay),
    advance(ms: number) {
      now += ms
      for (const { at } of armed.values()) expect(now).toBeLessThan(at)
    },
    tick() {
      expect(armed.size).toBe(1)
      const [[handle, timer]] = [...armed]
      armed.delete(handle)
      now = timer!.at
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
  const unanswered = new Set(["session/cancel", "_kiro/session/compact"])
  let updates = 0
  const h = v3Harness({ engine, onUpdate: () => { updates++ }, onExtension: (method, params) => {
    if (method === "_kiro/system/notify") extensions.push(params)
  } })
  process.env.TMPDIR = h.cwd
  delete process.env.XDG_RUNTIME_DIR
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const reads = spyOn(engine === "v2" ? v2Engine : v3Engine, "stallLog")
  cleanups.push(async () => {
    ready.mockRestore()
    reads.mockRestore()
    await h.dispose()
    for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value
  })
  const timers = holdStallTimers()
  h.handle((message, proc: FakeACPProcess) => {
    if (message.method === "initialize" && engine === "v3") {
      proc.reply(message.id, { ...v3Initialize, agentCapabilities: { ...v3Initialize.agentCapabilities,
        _meta: { kiro: { strictSessionLoad: true, logging: { logDir: h.cwd } } } } })
      return true
    }
    if (unanswered.has(message.method)) return true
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
        const file = JSON.parse(readFileSync(path, "utf8")), { name: serverName } = proc.loaded.get(session)![0]
        if (engine === "v3") {
          void update("tool_call", { toolCallId: `kiro-${id}`, toolName: "echo", rawInput: {}, _meta: { kiro: { serverName } } })
          void update("session_info_update", { _meta: { kiro: { kind: "context_usage" } } })
        }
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
    ...h, timers, reads, extensions, prompts, unanswered, send,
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

for (const [afterMs, delays] of [
  [3_000_000_000, [2_147_483_647]], [Number.MAX_VALUE, [2_147_483_647]], [Infinity, []], [NaN, []],
] as const) test(`afterMs ${afterMs} arms ${delays.length ? "the longest possible timer" : "no timer"}`, async () => {
  const f = fixture("v2", { afterMs }), { prompt } = await f.start()
  expect(f.timers.delays()).toEqual([...delays])
  await prompt.update("tool_call_chunk", chunk)
  expect(f.timers.delays()).toEqual([...delays])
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
    expect(f.timers.delays()).toEqual([600_000])
    await prompt.update("session_info_update")
    expect(f.timers.delays()).toEqual([600_000])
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
  expect(f.timers.delays()).toEqual([600_000])
  first.prompt.call("write")
  await until(() => f.timers.delays()[0] === 50)
  await first.done
  const resumed = f.send([user("chat 1"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "write", toolName: "echo", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "write", toolName: "echo", output: { type: "text", value: "ok" } }] }])
  await until(() => f.timers.delays().length === 1)
  f.timers.tick()
  await first.prompt.say("done")
  await f.finish()
  expect(notices(resumed.parts)).toEqual(["Kiro: no output for 0.1s - still waiting for output.\noutput resumed"])
})

for (const [afterMs, limit] of [[50, 600_000], [700_000, 700_000]] as const)
  test(`with afterMs ${afterMs}, silence while Kiro writes a tool call shows after ${limit / 1000} seconds`, async () => {
    const f = fixture("v2", { afterMs }), { prompt, parts } = await f.start()
    await prompt.update("tool_call_chunk", chunk)
    const armings = f.timers.armings()
    f.timers.advance(60_000)
    await prompt.update("stream_stall_notice", { message: "Still working, model is thinking..." })
    f.timers.advance(limit - 60_001)
    expect(f.timers.armings()).toBe(armings)
    f.timers.tick()
    await prompt.say("done")
    expect(f.timers.delays()).toEqual([afterMs])
    await f.finish()
    expect(notices(parts)).toEqual([`Kiro: no output for ${limit / 1000}s - still waiting for output.\noutput resumed`])
    expect(status(parts)).toEqual({ stalledMs: limit })
  })

test("a housekeeping update restarts the long limit of a tool call being written", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  await prompt.update("tool_call_chunk", chunk)
  f.timers.advance(400_000)
  await prompt.update("session_info_update")
  f.timers.advance(599_999)
  f.timers.tick()
  await f.finish()
  expect(notices(parts)).toEqual(["Kiro: no output for 600s - still waiting for output.\nturn ended without further output"])
})

test("a tool call that Kiro starts to write closes an open notice", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  f.timers.tick()
  await prompt.update("tool_call_chunk", chunk)
  await f.finish()
  expect(notices(parts)).toEqual(["Kiro: no output for 0.1s - still waiting for output.\noutput resumed"])
})

const PAUSED = "Kiro: the model's response paused - waiting for it to resume."
const LOADED = "Kiro: the request to the model is delayed - Kiro reports high load."
const FAILED = "Kiro: the request to the model failed - trying again."
const retry = (fields: object = {}) => ({ attempt: 2, maxAttempts: 5, delaySecs: 4, message: "raw text", ...fields })

for (const [name, kind, fields, text] of [
  ["a pause", "stream_stall_notice", { message: "raw text" }, PAUSED],
  ["a retry", "retry_warning", retry(), "Kiro: the request to the model failed - trying again in 4s (attempt 2 of 5)."],
  ["an immediate retry", "retry_warning", retry({ delaySecs: 0, capacity: false, modelId: "m" }), "Kiro: the request to the model failed - trying again (attempt 2 of 5)."],
  ["a retry without a usable count", "retry_warning", retry({ attempt: 0, maxAttempts: 0, delaySecs: 0 }), FAILED],
  ["a retry because of high load", "retry_warning", retry({ capacity: true }), LOADED],
] as const) test(`v2 shows ${name} as soon as Kiro reports it`, async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  await prompt.say("before")
  await prompt.update(kind, fields)
  await until(() => notices(parts).length === 1)
  expect(notices(parts)).toEqual([text])
  await prompt.say("after")
  await f.finish()
  expect(notices(parts)).toEqual([`${text}\noutput resumed`])
  expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end",
    "reasoning-start", "reasoning-delta", "reasoning-delta", "reasoning-end", "text-start", "text-delta", "text-end", "finish"])
  expect(JSON.stringify(parts)).not.toContain("raw text")
  expect(status(parts).stalledMs).toBeGreaterThan(0)
})

test("a report within reasoning, before any output, closes and reopens the blocks", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  await prompt.update("stream_stall_notice", { message: "" })
  await prompt.think("one")
  await prompt.update("retry_warning", retry({ capacity: true }))
  await prompt.think("two")
  await f.finish()
  expect(parts.filter(part => /start$|end$/.test(part.type)).map(part => part.id ?? part.type)).toEqual(["stream-start",
    "stall-0-1", "stall-0-1", "reasoning-0", "reasoning-0", "stall-0-2", "stall-0-2", "reasoning-0", "reasoning-0"])
})

for (const [kind, fields] of [
  ["agent_message_chunk", { content: { text: "text" } }], ["agent_thought_chunk", { content: { text: "thought" } }],
  ["tool_call", { toolCallId: "write", title: "Write" }], ["tool_call_update", { toolCallId: "write" }], ["tool_call_chunk", chunk],
] as const) test(`only output such as ${kind} ends a reported notice`, async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start(), armings = f.timers.armings()
  await prompt.update("stream_stall_notice", { message: "" })
  for (const other of ["session_info_update", "available_commands_update", "unknown"]) await prompt.update(other)
  expect(f.timers.armings()).toBe(armings)
  await prompt.update("retry_warning", retry({ capacity: true }))
  await prompt.update(kind, fields)
  await until(() => notices(parts)[0]!.includes("resumed"))
  await prompt.update("session_info_update")
  await f.finish()
  expect(notices(parts)).toEqual([`${PAUSED}\n${LOADED}\noutput resumed`])
})

test("any update ends a notice of the timer", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  f.timers.tick()
  await prompt.update("session_info_update")
  await f.finish()
  expect(notices(parts)).toEqual(["Kiro: no output for 0.1s - still waiting for output.\noutput resumed"])
})

test("one block takes every new report; repeated, malformed and discard updates change nothing", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  await prompt.update("stream_stall_notice", { message: "a" })
  await prompt.update("stream_stall_notice", { message: "b" })
  for (const [kind, fields] of [
    ["stream_discarded", {}], ["stream_stall_notice", {}], ["stream_stall_notice", { message: 1 }], ["retry_warning", {}],
    ...[{ message: null }, { attempt: "2" }, { attempt: -1 }, { maxAttempts: 1.5 }, { delaySecs: null }, { capacity: "true" }, { modelId: 1 }]
      .map(bad => ["retry_warning", retry(bad)] as const),
  ] as const) await prompt.update(kind, fields)
  await prompt.update("retry_warning", retry({ capacity: true }))
  await prompt.update("stream_stall_notice", { message: "c" })
  await prompt.say("done")
  await f.finish()
  expect(notices(parts)).toEqual([`${PAUSED}\n${LOADED}\n${PAUSED}\noutput resumed`])
  expect(parts.at(-1).finishReason.unified).toBe("stop")
})

test("no report restarts the timer, and malformed and discard updates open no notice", async () => {
  const f = fixture("v2", { afterMs: 50 }), reported = await f.start("other"), armings = f.timers.armings()
  await reported.prompt.update("stream_stall_notice", { message: "" })
  expect(f.timers.armings()).toBe(armings)
  reported.prompt.end()
  await reported.done
  const { prompt, parts } = await f.start()
  for (const kind of ["stream_discarded", "stream_stall_notice", "retry_warning"]) await prompt.update(kind)
  expect(f.timers.armings()).toBe(armings + 1)
  f.processes.at(-1)!.notify("_kiro.dev/session/update", null)
  f.processes.at(-1)!.notify("_kiro.dev/session/update", { sessionId: prompt.session, update: "text" })
  await prompt.say("done")
  expect(f.timers.delays()).toEqual([50])
  await f.finish()
  expect(notices(parts)).toEqual([])
  expect(status(parts)).toBeUndefined()
})

test("a report followed by output in the same millisecond still closes its block and counts", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  await prompt.say("before")
  await prompt.update("stream_stall_notice", { message: "" })
  await prompt.say("after")
  await f.finish()
  expect(notices(parts)).toEqual([`${PAUSED}\noutput resumed`])
  expect(status(parts)).toEqual({ stalledMs: 1 })
})

test("only the status shows a report with live off, and nothing with afterMs 0", async () => {
  for (const stall of [{ live: "off" }, { afterMs: 0 }] as const) {
    const f = fixture("v2", stall), { prompt, parts } = await f.start()
    await prompt.update("stream_stall_notice", { message: "" })
    await prompt.update("tool_call_chunk", chunk)
    expect(f.timers.delays()).toEqual("live" in stall ? [600_000] : [])
    await prompt.say("done")
    await f.finish()
    expect(notices(parts)).toEqual([])
    expect(status(parts)).toEqual("live" in stall ? { stalledMs: expect.any(Number) } : undefined)
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  }
})

for (const how of ["end", "fail"] as const) test(`a turn that ${how}s after a report closes the notice with the status`, async () => {
  const f = fixture("v2"), { prompt, parts, done } = await f.start()
  await prompt.update("retry_warning", retry({ capacity: true }))
  prompt[how]()
  await done
  expect(notices(parts)).toEqual([`${LOADED}\nturn ended without further output`])
  expect(status(parts).stalledMs).toBeGreaterThan(0)
  expect(parts.at(-1).type).toBe(how === "end" ? "finish" : "error")
})

test("while Kiro writes a tool call, a pause or a malformed retry shows nothing", async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  await prompt.update("tool_call_chunk", chunk)
  await prompt.update("stream_stall_notice", { message: "Still working, model is thinking..." })
  await prompt.update("retry_warning", retry({ attempt: "2" }))
  await prompt.update("stream_stall_notice", { message: "" })
  expect(f.timers.delays()).toEqual([600_000])
  await prompt.update("tool_call", { toolCallId: "write", title: "Write" })
  await f.finish()
  expect(notices(parts)).toEqual([])
  expect(status(parts)).toBeUndefined()
})

for (const [kind, fields, shown] of [
  ["retry_warning", retry({ capacity: true }), `${LOADED}\n${PAUSED}`], ["stream_discarded", {}, PAUSED],
] as const) test(`${kind} ends the tool call being written, so silence and pauses count again`, async () => {
  const f = fixture("v2", { afterMs: 50 }), { prompt, parts } = await f.start()
  await prompt.update("tool_call_chunk", chunk)
  await prompt.update(kind, fields)
  expect(f.timers.delays()).toEqual([50])
  const armings = f.timers.armings()
  await prompt.update(kind, fields)
  expect(f.timers.armings()).toBe(armings)
  await prompt.update("stream_stall_notice", { message: "" })
  await prompt.say("done")
  await f.finish()
  expect(notices(parts)).toEqual([`${shown}\noutput resumed`])
})

test("a report after an aborted prompt opens no notice", async () => {
  const f = fixture("v2"), abort = new AbortController(), { prompt, parts, done } = await f.start("chat", abort.signal)
  abort.abort()
  await prompt.update("stream_stall_notice", { message: "" })
  prompt.end("cancelled")
  await done
  expect(notices(parts)).toEqual([])
})

test("the timer opens no notice after an aborted prompt", async () => {
  const f = fixture("v2", { afterMs: 50 }), abort = new AbortController(), { prompt, parts, done } = await f.start("chat", abort.signal)
  abort.abort()
  if (f.timers.delays().length) await f.timers.tick()
  prompt.end("cancelled")
  await done
  expect(notices(parts)).toEqual([])
})

// Write one error line to the log of the engine that runs.
function logError(f: ReturnType<typeof fixture>, engine: Engine) {
  const time = new Date().toISOString(), message = "ServiceError { kind: ModelOverloadedError }"
  const path = engine === "v2" ? kiroChatLogPath() : join(f.cwd, "kiro.log")
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${engine === "v2" ? `${time} ERROR ${message}` : JSON.stringify({ timestamp: time, level: "ERROR", message })}\n`)
}

// Wait for the SDK's log read number `count`: reads of one file share their result, and a later one ends later.
function logRead(f: ReturnType<typeof fixture>, engine: Engine, count: number) {
  expect(f.reads).toHaveBeenCalledTimes(count)
  return engine === "v2" ? readStallHintDetail(0, kiroChatLogPath()) : readStallHintDetail(0, join(f.cwd, "kiro.log"), "jsonl")
}

for (const kind of ["retry_warning", "stream_discarded"] as const) test(`after ${kind} in a tool call the timer names the whole silence`, async () => {
  const f = fixture("v2", { afterMs: 50_000 }), { prompt, parts } = await f.start()
  await prompt.update("tool_call_chunk", chunk)
  f.timers.advance(100_000)
  if (kind === "retry_warning") {
    logError(f, "v2")
    await prompt.update(kind, retry({ capacity: true }))
    await logRead(f, "v2", 1)
  } else await prompt.update(kind)
  expect(f.timers.delays()).toEqual([50_000])
  f.timers.tick()
  await prompt.say("done")
  await f.finish()
  expect(notices(parts)[0]).toContain("Kiro: no output for 150s - ")
  expect(status(parts).stalledMs).toBe(150_000)
})

test("the timer adds only new log evidence to a reported notice", async () => {
  const f = fixture("v2", { afterMs: 50_000 }), { prompt, parts } = await f.start()
  await prompt.update("stream_stall_notice", { message: "" })
  expect(await logRead(f, "v2", 1)).toBeUndefined()
  f.timers.tick()
  expect(await logRead(f, "v2", 2)).toBeUndefined()
  logError(f, "v2")
  f.timers.tick()
  expect((await logRead(f, "v2", 3))?.reason).toBe("ModelOverloaded")
  f.timers.tick()
  await prompt.say("done")
  await f.finish()
  expect(notices(parts)).toEqual([`${PAUSED}\nKiro: no output for 150s - kiro-cli logged ModelOverloaded; ` +
    "the model may be overloaded and kiro-cli is retrying.\noutput resumed (ModelOverloaded)"])
})

for (const engine of ["v2", "v3"] as const) test(`${engine} attaches the log line to a reported stall`, async () => {
  const f = fixture(engine), { prompt, parts } = await f.start()
  logError(f, engine)
  if (engine === "v2") await prompt.update("retry_warning", retry({ capacity: true }))
  else await f.notify({ message: "The selected model is experiencing high load." })
  await logRead(f, engine, 1)
  await prompt.say("done")
  await f.finish()
  expect(status(parts)).toEqual({ stalledMs: expect.any(Number), hint: expect.stringContaining("ModelOverloadedError"), reason: "ModelOverloaded" })
})

test("a log line written after the report is read once when output resumes", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  await prompt.update("retry_warning", retry())
  expect(await logRead(f, "v2", 1)).toBeUndefined()
  logError(f, "v2")
  for (const text of ["one", "two", "three"]) await prompt.say(text)
  await logRead(f, "v2", 2)
  await f.finish()
  expect(status(parts).reason).toBe("ModelOverloaded")
  expect(notices(parts)[0]).toEndWith("\noutput resumed")
})

const INTERRUPTED = "Kiro: the connection to the model was interrupted - trying again."
const DELAYED = "Kiro: the request to the model is delayed."
const V3_PAUSED = { level: "warning", message: "The model response paused unexpectedly. Waiting for it to resume…" }

for (const [message, text] of [
  [V3_PAUSED.message, PAUSED],
  ["The connection to the model was interrupted. Retrying…", INTERRUPTED],
  ["Claude Opus 4.6 is experiencing high load.", LOADED],
  ["The selected model is experiencing high load.", LOADED],
  ["Claude Opus 4.6 is experiencing high load and has been rate limited. Retrying may take longer; consider selecting another model.", LOADED],
  ["The selected model is experiencing high load, rate limiting applied. Consider switching models.", LOADED],
  ["Your organization’s gateway is limiting requests.", DELAYED],
  ["Your organization’s gateway is limiting requests. Retrying in 5 seconds.", DELAYED],
  ["Your organization’s gateway returned an error. Retrying in 1 minute.", DELAYED],
  ["Too many requests, please wait. Retrying in 1 second.", DELAYED],
  ["Any limit.\nSecond line. Retrying in 12 minutes.", DELAYED],
] as const) test(`v3 shows "${message.slice(0, 70)}" in the only running turn`, async () => {
  const f = fixture("v3"), { prompt, parts } = await f.start()
  await prompt.say("before")
  await f.notify({ level: "warning", message })
  await prompt.say("after")
  await f.finish()
  expect(notices(parts)).toEqual([`${text}\noutput resumed`])
  expect(status(parts).stalledMs).toBeGreaterThan(0)
  expect(f.extensions).toEqual([{ level: "warning", message }])
})

test("v3 messages about anything else and malformed ones show nothing and leave the turn alone", async () => {
  const f = fixture("v3", { afterMs: 50 }), { prompt, parts } = await f.start()
  const mcp = (text: string) => `MCP server "x" failed to connect: ${text} Continuing without its tools; check the MCP Servers panel to retry.`
  const messages: unknown[] = [
    mcp("The connection to the model was interrupted. Retrying…"), mcp("Retrying in 5 seconds."), mcp(`\n${V3_PAUSED.message}\n`),
    'MCP server "x" failed to connect: limit. Retrying in 5 seconds.', 'MCP server "x" failed to connect: x is experiencing high load.',
    "MCP server x is still connecting. Continuing without its tools; check the MCP Servers panel.", "Model changed to Claude Opus 4.6.",
    `${V3_PAUSED.message} `, `Note: ${V3_PAUSED.message}`, "Retrying in soon.", "", 1, null, undefined, { text: V3_PAUSED.message },
    `${"x".repeat(1_000_000)} Retrying in 5 seconds.`,
  ]
  const armings = f.timers.armings()
  for (const message of messages) await f.notify({ level: "warning", message })
  for (const bad of [{ level: 1 }, { sessionId: 1 }, { sessionId: "unknown" }])
    f.processes.at(-1)!.notify("_kiro/system/notify", { ...V3_PAUSED, ...bad })
  for (const params of [null, [V3_PAUSED], V3_PAUSED.message]) f.processes.at(-1)!.notify("_kiro/system/notify", params)
  f.processes.at(-1)!.notify("_kiro/other/notify", V3_PAUSED)
  await f.notify({ message: "the last one" })
  expect(f.timers.armings()).toBe(armings)
  await f.finish()
  expect(notices(parts)).toEqual([])
  expect(status(parts)).toBeUndefined()
  expect(parts.at(-1).finishReason.unified).toBe("stop")
})

type Fixture = ReturnType<typeof fixture>
const calling = async (f: Fixture, name = "parent") => {
  const turn = await f.start(name)
  turn.prompt.call("held")
  await turn.done
  return turn
}
const compacting = async (f: Fixture) => {
  const turn = await f.start("compacted")
  turn.prompt.end()
  await turn.done
  void f.client.executeCommand(turn.prompt.session, "compact").catch(() => {})
  await until(() => f.processes.at(-1)!.messages.some(message => message.method === "_kiro/session/compact"))
  return turn
}

// Each case starts turns on one client; `shown` are those that get a message without a session id.
const cases: Record<string, (f: Fixture) => Promise<{ turns: Array<{ parts: any[] }>; shown: number[] }>> = {
  "two turns that wait for the model": async f => ({ turns: [await f.start("one"), await f.start("two")], shown: [] }),
  "a turn that waits for a host tool beside a running one": async f => ({ turns: [await calling(f), await f.start("child")], shown: [1] }),
  "a turn whose tool result was sent beside a running one": async f => {
    const parent = await calling(f), child = await f.start("child")
    const resumed = f.send([user("parent 1"), { role: "assistant", content: [{ type: "tool-call", toolCallId: "held", toolName: "echo", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "held", toolName: "echo", output: { type: "text", value: "ok" } }] }], "parent")
    await until(() => !f.client.getIPCServer()!.hasPendingCall("held"))
    return { turns: [parent, child, resumed], shown: [] }
  },
  "a side question beside a running turn": async f => {
    const running = await f.start(), side = f.send([user("chat 1"), assistant("so far"), user("side question")])
    await until(() => f.prompts.length === 2)
    return { turns: [running, side], shown: [] }
  },
  "a cancelled prompt without an answer beside a running one": async f => {
    const abort = new AbortController(), cancelled = await f.start("one", abort.signal), running = await f.start("two")
    abort.abort()
    await until(() => f.processes.at(-1)!.messages.some(message => message.method === "session/cancel"))
    return { turns: [cancelled, running], shown: [] }
  },
  "a cancelled prompt with an answer beside a running one": async f => {
    const abort = new AbortController(), cancelled = await f.start("one", abort.signal), running = await f.start("two")
    abort.abort()
    cancelled.prompt.end("cancelled")
    await cancelled.done
    return { turns: [cancelled, running], shown: [1] }
  },
  "a compaction beside a running turn": async f => ({ turns: [await compacting(f), await f.start()], shown: [] }),
  "a compaction alone": async f => ({ turns: [await compacting(f)], shown: [] }),
  "a turn that waits for a host tool alone": async f => ({ turns: [await calling(f)], shown: [] }),
  "a session that still closes beside a running turn": async f => {
    const closed = await f.start("one"), running = await f.start("two")
    await closed.prompt.say("partial")
    f.unanswered.add("session/close")
    void f.client.closeSession(closed.prompt.session).catch(() => {})
    await until(() => f.processes.at(-1)!.messages.at(-1).method === "session/close")
    f.unanswered.delete("session/close")
    return { turns: [closed, running], shown: [] }
  },
  "a direct prompt beside a running turn": async f => {
    const idle = await f.start("idle")
    idle.prompt.end()
    await idle.done
    const running = await f.start()
    void f.client.prompt({ sessionId: idle.prompt.session, prompt: [], onUpdate: () => {} }).catch(() => {})
    await until(() => f.prompts.length === 3)
    return { turns: [idle, running], shown: [] }
  },
}
for (const [name, run] of Object.entries(cases)) test(`v3 attributes a message without a session id: ${name}`, async () => {
  const f = fixture("v3"), { turns, shown } = await run(f)
  await f.notify(V3_PAUSED)
  await f.finish()
  expect(turns.flatMap((turn, index) => notices(turn.parts).length ? [index] : [])).toEqual(shown)
  expect(f.extensions).toEqual([V3_PAUSED])
})

for (const kind of ["say", "think", undefined] as const)
  test(`a crash after a v3 report ${kind ? `and partial output (${kind}) ends the turn` : "without any output repeats the prompt"}`, async () => {
    const f = fixture("v3"), { prompt, parts } = await f.start()
    if (kind) await prompt[kind]("partial")
    await f.notify(V3_PAUSED)
    prompt.end = () => {}
    f.processes.at(-1)!.exit(1)
    if (!kind) await until(() => f.prompts.length === 2)
    await f.finish()
    expect(f.prompts).toHaveLength(kind ? 1 : 2)
    expect(parts.some(part => part.type === "error")).toBe(!!kind)
  })

test("a v3 message with a session id goes to that turn only", async () => {
  const f = fixture("v3"), one = await f.start("one"), two = await f.start("two")
  await f.notify({ ...V3_PAUSED, sessionId: two.prompt.session })
  await f.finish()
  expect([one, two].map(turn => notices(turn.parts).length)).toEqual([0, 1])
})

test("v3 messages without any turn break nothing", async () => {
  const f = fixture("v3"), first = await f.start()
  await f.finish()
  await f.notify(V3_PAUSED)
  await f.notify({ ...V3_PAUSED, sessionId: first.prompt.session })
  const { prompt, parts } = await f.start("next")
  await prompt.say("answer")
  await f.finish()
  expect(parts.map(part => part.type)).toEqual(["stream-start", "text-start", "text-delta", "text-end", "finish"])
})

test("v2 does not read v3's messages", async () => {
  const f = fixture("v2"), { parts } = await f.start()
  await f.notify(V3_PAUSED)
  await f.finish()
  expect(notices(parts)).toEqual([])
})
