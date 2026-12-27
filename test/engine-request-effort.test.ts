import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { affinity, engines, sessionFixture, turn, user, type Engine } from "./session-choice-fixture"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const catalogue: Record<string, { levels: string[]; fallback?: string; late?: boolean }> = {
  model: { levels: ["low", "medium", "high"], fallback: "medium" },
  deep: { levels: ["low", "medium", "high", "xhigh"], fallback: "high" },
  plain: { levels: [] },
  unlisted: { levels: ["low", "medium", "high"] },
  late: { levels: ["low", "medium", "high"], fallback: "medium", late: true },
}
const LIMIT = 10_000, REQUEST_TIMEOUT = 300_000, OPTION_WAIT = 2000

interface Session { model: string; effort: string }
type Hook = (message: any, proc: any, session: Session) => boolean | void

/** A Kiro that keeps each session's level across loads: v3 also across model changes, v2 only until a model is selected. */
function fixture(engine: Engine, start = "medium") {
  const h = sessionFixture(engine), sessions = new Map<string, Session>()
  let log: string[] = [], hook: Hook | undefined
  const real = globalThis.setTimeout, limits: Array<{ ms: number; run: () => void }> = []
  const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: any, ms?: number, ...rest: any[]) => {
    if (ms !== LIMIT && ms !== REQUEST_TIMEOUT && ms !== OPTION_WAIT) return real(run, ms, ...rest)
    limits.push({ ms, run })
    return real(() => {}, 0)
  }) as any)
  cleanups.push(() => timers.mockRestore())
  const options = ({ model, effort }: Session) => [
    { id: "model", currentValue: model, options: Object.entries(catalogue).map(([value, { levels, fallback }]) => ({
      value, name: value, _meta: { kiro: levels.length
        ? { hasEffort: true, effortLevels: levels, ...(fallback ? { defaultEffortLevel: fallback } : {}) }
        : { hasEffort: false } },
    })) },
    ...(catalogue[model]!.levels.length && !catalogue[model]!.late
      ? [{ id: "effortLevel", currentValue: effort, options: catalogue[model]!.levels.map(value => ({ value })) }] : []),
  ]
  const select = (session: Session, model: string) => {
    const { levels, fallback } = catalogue[model]!
    session.model = model
    if (engine === "v2" || levels.length && !levels.includes(session.effort)) session.effort = fallback ?? "medium"
  }
  h.handle((m, p) => {
    if (m.method === "session/new" || m.method === "session/load") {
      const sessionId = m.params.sessionId ?? `kiro-${sessions.size + 1}`
      if (!sessions.has(sessionId)) sessions.set(sessionId, { model: "model", effort: start })
      const session = sessions.get(sessionId)!, mode = engine === "v3" ? m.params._meta.kiro.modeId : "code"
      if (engine === "v3") p.notify("_kiro/tools/didChange", { sessionId, tags: m.params.mcpServers.map((s: any) => ({ tag: `@${s.name}/echo`, source: "mcp" })) })
      p.reply(m.id, { sessionId, modes: { currentModeId: mode, availableModes: engine === "v3" ? [] : [p.mode] },
        ...(engine === "v3" ? { configOptions: [{ id: "mode", currentValue: mode, options: [] }, ...options(session)] }
          : { models: { currentModelId: session.model, availableModels: [] } }) })
      return true
    }
    const session = sessions.get(m.params?.sessionId)
    if (!session) return
    if (m.method === "session/prompt") log.push(`prompt ${session.model}@${catalogue[session.model]!.levels.length ? session.effort : "none"}`)
    const command = m.method === "_kiro.dev/commands/execute" ? m.params.command
      : m.method === "session/set_config_option"
        ? { command: m.params.configId === "effortLevel" ? "effort" : "model", args: { value: m.params.value } } : undefined
    if (!command) return
    const { value } = command.args
    log.push(`${command.command}:${value ?? "?"}`)
    if (hook?.(m, p, session)) return true
    const success = value === undefined || command.command === "model" || catalogue[session.model]!.levels.includes(value)
    if (success && value !== undefined) {
      if (command.command === "model") select(session, value)
      else session.effort = value
    }
    if (m.method === "session/set_config_option") p.reply(m.id, { configOptions: options(session) })
    else {
      if (engine === "v3") p.notify("session/update", { sessionId: m.params.sessionId,
        update: { sessionUpdate: "config_option_update", configOptions: options(session) } })
      p.reply(m.id, { success, message: success ? "" : "refused" })
    }
    return true
  })
  cleanups.push(() => h.dispose())
  return {
    ...h, limits,
    /** What takes an effort back on this engine. */
    back: (model: string) => engine === "v3" ? `effort:${catalogue[model]!.fallback}` : `model:${model}`,
    hook(fn: Hook | undefined) { hook = fn },
    /** Let the newest timer of this length run out once Kiro has the request it belongs to. */
    expire(ms: number) { setImmediate(() => limits.filter(limit => limit.ms === ms).at(-1)!.run()) },
    session: () => h.prompts().at(-1).params.sessionId as string,
    async send(modelId: string, effort?: string, extra: { client?: ACPClient; config?: object; tools?: any; signal?: AbortSignal } = {}) {
      log = []
      const model = new KiroACPLanguageModel(modelId, { client: extra.client ?? h.client, stall: { afterMs: 0 }, ...extra.config })
      return turn(model, {
        headers: affinity("chat"), prompt: [user("hi")], abortSignal: extra.signal,
        ...("tools" in extra ? { tools: extra.tools } : {}),
        ...(effort ? { providerOptions: { kiro: { reasoningEffort: effort } } } : {}),
      })
    },
    /** Run one request of the conversation and return what Kiro got for it. */
    async ask(...args: Parameters<typeof this.send>): Promise<string[]> {
      expect((await this.send(...args)).error).toBeUndefined()
      return log
    },
    log: () => log,
  }
}

function debugLog(cwd: string) {
  const file = join(cwd, "debug.jsonl"), previous = process.env.KIRO_ACP_DEBUG_FILE
  process.env.KIRO_ACP_DEBUG_FILE = file
  cleanups.push(() => {
    if (previous === undefined) delete process.env.KIRO_ACP_DEBUG_FILE
    else process.env.KIRO_ACP_DEBUG_FILE = previous
  })
  return () => existsSync(file) ? readFileSync(file, "utf8") : ""
}

/** Another client for the same sessions, as after a restart of the app. */
function connect(cwd: string, engine: Engine, Client = ACPClient): ACPClient {
  const client = new Client({ cwd, engine, agent: "code" })
  const ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
  cleanups.push(async () => { ready.mockRestore(); await client.stop() })
  return client
}

const methods = {
  setEffort: (client: ACPClient, id: string, value: string) => client.setEffort(id, value),
  executeCommand: (client: ACPClient, id: string, value: string) => client.executeCommand(id, "effort", { value }),
}

for (const engine of engines) describe(engine, () => {
  test("an effort of one request is taken back once for a later one without", async () => {
    const h = fixture(engine)
    expect(await h.ask("model", "high")).toEqual(["effort:high", "prompt model@high"])
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
    expect(await h.ask("model")).toEqual(["prompt model@medium"])
  })

  test("an effort of one request does not follow into another model", async () => {
    const h = fixture(engine)
    await h.ask("model", "low")
    expect(await h.ask("deep")).toEqual(["model:deep", ...(engine === "v3" ? ["effort:high"] : []), "prompt deep@high"])
    expect(await h.ask("deep")).toEqual(["prompt deep@high"])
  })

  for (const between of ["plain", "unlisted"]) test(`an effort does not come back through a model in between: ${between}`, async () => {
    const h = fixture(engine), logged = debugLog(h.cwd)
    await h.ask("model", "low")
    const level = between === "plain" ? "none" : engine === "v3" ? "low" : "medium"
    expect(await h.ask(between)).toEqual([`model:${between}`, `prompt ${between}@${level}`])
    expect(await h.ask("model")).toEqual(["model:model", ...(engine === "v3" ? ["effort:medium"] : []), "prompt model@medium"])
    expect(logged()).toBe("")
  })

  test("a session that got no effort from a request keeps Kiro's own level", async () => {
    const h = fixture(engine, "low")
    expect(await h.ask("model")).toEqual(["prompt model@low"])
    expect(await h.ask("model")).toEqual(["prompt model@low"])
    expect(await h.ask("deep")).toEqual(["model:deep", `prompt deep@${engine === "v3" ? "low" : "high"}`])
  })

  for (const [method, set] of Object.entries(methods)) {
    test(`an effort set by hand stays: ${method}`, async () => {
      const h = fixture(engine)
      await h.ask("model")
      expect((await set(h.client, h.session(), "high")).success).toBe(true)
      expect(await h.ask("model")).toEqual(["prompt model@high"])
    })

    for (const level of ["low", "high"]) test(`an effort set by hand after one of a request stays: ${method} ${level}`, async () => {
      const h = fixture(engine)
      await h.ask("model", "high")
      expect((await set(h.client, h.session(), level)).success).toBe(true)
      expect(await h.ask("model")).toEqual([`prompt model@${level}`])
    })
  }

  test("asking for the efforts by command changes nothing", async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    await h.client.executeCommand(h.session(), "effort")
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
  })

  test("a new client leaves the level of a session as it is", async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    await h.client.stop()
    const client = connect(h.cwd, engine), session = h.session()
    expect(await h.ask("model", undefined, { client })).toEqual(["prompt model@high"])
    expect(h.session()).toBe(session)
  })

  test("a new client takes back a level that one of its requests repeated", async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    await h.client.stop()
    const client = connect(h.cwd, engine), session = h.session()
    expect(await h.ask("model", "high", { client })).toEqual([...(engine === "v3" ? [] : ["effort:high"]), "prompt model@high"])
    expect(await h.ask("model", undefined, { client })).toEqual([h.back("model"), "prompt model@medium"])
    expect(h.session()).toBe(session)
  })

  test("an effort is taken back on a client whose class overrides setEffort", async () => {
    const levels: string[] = []
    class HostClient extends ACPClient {
      override setEffort(sessionId: string, level: string) { levels.push(level); return super.setEffort(sessionId, level) }
    }
    const h = fixture(engine), client = connect(h.cwd, engine, HostClient)
    expect(await h.ask("model", "high", { client })).toEqual(["effort:high", "prompt model@high"])
    expect(await h.ask("model", undefined, { client })).toEqual([h.back("model"), "prompt model@medium"])
    expect(levels).toEqual(["high"])
  })

  for (const end of ["stop", "crash"]) test(`the same client still takes an effort back after a ${end}`, async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    const session = h.session()
    if (end === "stop") await h.client.stop()
    else { h.processes.at(-1)!.exit(1); await new Promise<void>(resolve => setImmediate(resolve)) }
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
    expect(await h.ask("model")).toEqual(["prompt model@medium"])
    expect(h.session()).toBe(session)
  })

  test("a chosen effort needs no other message", async () => {
    const h = fixture(engine), config = { effort: "xhigh" }
    expect(await h.ask("deep", "low", { config })).toEqual(["model:deep", "effort:low", "prompt deep@low"])
    expect(await h.ask("deep", undefined, { config })).toEqual(["effort:xhigh", "prompt deep@xhigh"])
    expect(await h.ask("deep", undefined, { config })).toEqual([...(engine === "v3" ? [] : ["effort:xhigh"]), "prompt deep@xhigh"])
  })

  for (const reply of ["false", "error"]) for (const own of [true, false])
    test(`a refused effort (${reply}) ${own ? "takes the earlier one back" : "leaves a level set by hand"}`, async () => {
      const h = fixture(engine), logged = debugLog(h.cwd)
      await h.ask("model", own ? "low" : undefined)
      if (!own) await h.client.setEffort(h.session(), "low")
      const level = reply === "false" ? "xhigh" : "high"
      if (reply === "error") h.hook((m, p) => {
        if ((m.params.value ?? m.params.command.args.value) !== "high") return
        p.error(m.id, -32603, "no such effort")
        return true
      })
      // v3 lists the levels, so an unknown one is refused without a message.
      const sent = engine === "v3" && reply === "false" ? [] : [`effort:${level}`]
      expect(await h.ask("model", level)).toEqual([...sent, ...(own ? [h.back("model")] : []), `prompt model@${own ? "medium" : "low"}`])
      expect(logged().includes(`"effortRequested":"${level}"`)).toBe(engine === "v3" || reply === "error")
      expect(await h.ask("model")).toEqual([`prompt model@${own ? "medium" : "low"}`])
    })

  for (const answer of ["none", "malformed"]) test(`an effort with an unknown outcome is taken back later: ${answer}`, async () => {
    const h = fixture(engine)
    h.hook((m, p, session) => {
      session.effort = "high"
      if (answer === "none") h.expire(REQUEST_TIMEOUT)
      else p.reply(m.id, {})
      return true
    })
    expect(await h.ask("model", "high")).toEqual(["effort:high", "prompt model@high"])
    h.hook(undefined)
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
    expect(await h.ask("model")).toEqual(["prompt model@medium"])
  })

  for (const next of ["high", undefined]) test(`a cancel ends a request whose take-back has no answer, next effort: ${next}`, async () => {
    const h = fixture(engine), abort = new AbortController()
    await h.ask("model", "high")
    let late!: () => void
    h.hook((m, p, session) => {
      session.effort = "medium"
      late = () => p.reply(m.id, engine === "v3"
        ? { configOptions: [{ id: "effortLevel", currentValue: "medium", options: [{ value: "medium" }] }] } : { success: true, message: "" })
      setImmediate(() => abort.abort())
      return true
    })
    expect((await h.send("model", undefined, { signal: abort.signal })).error?.message).toBe("Request was cancelled by user")
    expect(h.log()).toEqual([h.back("model")])
    h.hook(undefined)
    late()
    expect(await h.ask("model", next)).toEqual(next ? ["effort:high", "prompt model@high"] : [h.back("model"), "prompt model@medium"])
    expect(await h.ask("model")).toEqual([...(next ? [h.back("model")] : []), "prompt model@medium"])
  })

  test("a take-back without an answer lets the turn go on after its limit and is tried again", async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    let late!: () => void
    h.hook((m, p) => {
      late = () => p.reply(m.id, engine === "v3" ? { configOptions: [] } : { success: true, message: "" })
      h.expire(LIMIT)
      return true
    })
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@high"])
    h.hook(undefined)
    late()
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
  })

  for (const reply of ["false", "error"]) test(`a refused take-back does not break the turn and is tried again: ${reply}`, async () => {
    const h = fixture(engine)
    await h.ask("model", "high")
    h.hook((m, p) => {
      if (reply === "error") p.error(m.id, -32603, "failed")
      else p.reply(m.id, engine === "v3" ? { configOptions: [{ id: "effortLevel", currentValue: "high" }] } : { success: false, message: "failed" })
      return true
    })
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@high"])
    h.hook(undefined)
    expect(await h.ask("model")).toEqual([h.back("model"), "prompt model@medium"])
  })
})

test("v3 still takes an effort back after the session was closed and loaded for new tools", async () => {
  const h = fixture("v3")
  await h.ask("model", "high", { tools: undefined })
  const session = h.session()
  expect(await h.ask("model")).toEqual(["effort:medium", "prompt model@medium"])
  expect(h.session()).toBe(session)
  expect(h.messages().filter(m => ["session/close", "session/load"].includes(m.method) && m.params.sessionId === session).map(m => m.method))
    .toEqual(["session/close", "session/load"])
})

for (const chosen of ["low", "medium"]) test(`v3 follows the default of each model after a request effort: ${chosen}`, async () => {
  const h = fixture("v3", "high")
  await h.ask("model", chosen)
  expect(await h.ask("model")).toEqual([...(chosen === "low" ? ["effort:medium"] : []), "prompt model@medium"])
  expect(await h.ask("model")).toEqual(["prompt model@medium"])
  expect(await h.ask("deep")).toEqual(["model:deep", "effort:high", "prompt deep@high"])
  expect(await h.ask("deep")).toEqual(["prompt deep@high"])
  expect(await h.ask("model")).toEqual(["model:model", "effort:medium", "prompt model@medium"])
})

for (const [method, set] of Object.entries(methods)) test(`v3 keeps an effort set by hand after a take-back: ${method}`, async () => {
  const h = fixture("v3")
  await h.ask("model", "high")
  expect(await h.ask("model")).toEqual(["effort:medium", "prompt model@medium"])
  expect((await set(h.client, h.session(), "low")).success).toBe(true)
  expect(await h.ask("model")).toEqual(["prompt model@low"])
  expect(await h.ask("deep")).toEqual(["model:deep", "prompt deep@low"])
})

test("v3 neither waits nor sends while the effort option is missing", async () => {
  const h = fixture("v3"), logged = debugLog(h.cwd)
  await h.ask("model", "high")
  expect(await h.ask("late")).toEqual(["model:late", "prompt late@high"])
  expect(logged().split('"effortError"')).toHaveLength(2)
  expect(await h.ask("late")).toEqual(["prompt late@high"])
  expect(logged().split('"effortError"')).toHaveLength(3)
  expect(h.limits.filter(({ ms }) => ms === OPTION_WAIT || ms === LIMIT)).toEqual([])
  expect(await h.ask("model")).toEqual(["model:model", "effort:medium", "prompt model@medium"])
  expect(logged().split('"effortError"')).toHaveLength(3)
})

for (const kind of ["set by hand", "from the start"]) test(`v3 takes back a level ${kind} once a request repeated it`, async () => {
  const h = fixture("v3", kind === "from the start" ? "high" : "medium")
  await h.ask("model")
  if (kind === "set by hand") await h.client.setEffort(h.session(), "high")
  expect(await h.ask("model", "high")).toEqual(["prompt model@high"])
  expect(await h.ask("model")).toEqual(["effort:medium", "prompt model@medium"])
})

test("v3 sends no prompt to a session that leaves its agent during the take-back", async () => {
  const h = fixture("v3")
  await h.ask("model", "low")
  const session = h.session()
  h.hook((m, p) => {
    if (m.params.sessionId !== session) return
    p.reply(m.id, { configOptions: [{ id: "mode", currentValue: "vibe", options: [] }] })
    return true
  })
  await h.ask("model")
  expect(h.prompts().map(m => m.params.sessionId === session)).toEqual([true, false])
})

test("v2 keeps the reported context window when it takes an effort back, not when the model changes", async () => {
  const h = fixture("v2")
  await h.ask("model", "high")
  const session = h.session()
  h.processes[0]!.notify("_kiro.dev/metadata", { sessionId: session, contextWindow: 300 })
  expect(await h.ask("model")).toEqual(["model:model", "prompt model@medium"])
  expect(h.client.getContextWindow(session)).toBe(300)
  await h.ask("deep")
  expect(h.client.getContextWindow(session)).toBeUndefined()
})
