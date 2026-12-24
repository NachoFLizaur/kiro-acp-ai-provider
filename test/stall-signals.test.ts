import { afterEach, expect, spyOn, test } from "bun:test"
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { KiroACPLanguageModel, type KiroACPStallSettings } from "../src/kiro-acp-model"
import { v2Engine } from "../src/kiro-engine"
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
  let armings = 0
  globalThis.setTimeout = ((fn: (...args: any[]) => void, delay: number, ...args: any[]) => {
    if (fn.name !== "onStallTick") return realSet(fn, delay, ...args)
    const handle = {}
    armings++
    armed.set(handle, { delay, fire: fn })
    return handle
  }) as any
  globalThis.clearTimeout = ((handle: any) => { if (!armed.delete(handle)) realClear(handle) }) as any
  cleanups.push(() => { globalThis.setTimeout = realSet; globalThis.clearTimeout = realClear })
  return {
    armings: () => armings,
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
  await f.timers.tick()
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
  const f = fixture("v2"), { prompt, parts } = await f.start(), now = spyOn(Date, "now").mockReturnValue(Date.now())
  try {
    await prompt.say("before")
    await prompt.update("stream_stall_notice", { message: "" })
    await prompt.say("after")
    await f.finish()
  } finally { now.mockRestore() }
  expect(notices(parts)).toEqual([`${PAUSED}\noutput resumed`])
  expect(status(parts)).toEqual({ stalledMs: 1 })
})

test("only the status shows a report with live off, and nothing with afterMs 0", async () => {
  for (const stall of [{ live: "off" }, { afterMs: 0 }] as const) {
    const f = fixture("v2", stall), { prompt, parts } = await f.start()
    await prompt.update("stream_stall_notice", { message: "" })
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
  expect(f.timers.delays()).toEqual([])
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
  await Bun.sleep(5)
  expect(notices(parts)).toEqual(kind === "retry_warning" ? [LOADED] : [])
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

// Write one error line to the log of the engine that runs.
function logError(f: ReturnType<typeof fixture>, engine: Engine) {
  const time = new Date().toISOString(), message = "ServiceError { kind: ModelOverloadedError }"
  const path = engine === "v2" ? kiroChatLogPath() : join(f.cwd, "kiro.log")
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${engine === "v2" ? `${time} ERROR ${message}` : JSON.stringify({ timestamp: time, level: "ERROR", message })}\n`)
}

test("the timer adds only new log evidence to a reported notice", async () => {
  const f = fixture("v2", { afterMs: 50_000 }), { prompt, parts } = await f.start()
  await prompt.update("stream_stall_notice", { message: "" })
  await Bun.sleep(20)
  await f.timers.tick()
  await Bun.sleep(20)
  logError(f, "v2")
  await f.timers.tick()
  await Bun.sleep(50)
  await f.timers.tick()
  await prompt.say("done")
  await f.finish()
  expect(notices(parts)).toEqual([`${PAUSED}\nKiro: no output for 150s - kiro-cli logged ModelOverloaded; ` +
    "the model may be overloaded and kiro-cli is retrying.\noutput resumed (ModelOverloaded)"])
})

test("v2 attaches the log line to a reported stall", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start()
  logError(f, "v2")
  await prompt.update("retry_warning", retry({ capacity: true }))
  await Bun.sleep(50)
  await prompt.say("done")
  await f.finish()
  expect(status(parts)).toEqual({ stalledMs: expect.any(Number), hint: expect.stringContaining("ModelOverloadedError"), reason: "ModelOverloaded" })
})

test("a log line written after the report is read once when output resumes", async () => {
  const f = fixture("v2"), { prompt, parts } = await f.start(), reads = spyOn(v2Engine, "stallLog")
  try {
    await prompt.update("retry_warning", retry())
    await Bun.sleep(20)
    logError(f, "v2")
    for (const text of ["one", "two", "three"]) await prompt.say(text)
    expect(reads).toHaveBeenCalledTimes(2)
  } finally { reads.mockRestore() }
  await Bun.sleep(50)
  await f.finish()
  expect(status(parts).reason).toBe("ModelOverloaded")
  expect(notices(parts)[0]).toEndWith("\noutput resumed")
})
