import { spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { ACPClient } from "../../src/acp-client"
import { KiroACPLanguageModel } from "../../src/kiro-acp-model"
import { createKiroAcp, type KiroACPProvider } from "../../src/kiro-acp-provider"
import { TurnRegistry } from "../../src/turn-registry"
import { v3ConfigOptions, v3Harness, type FakeACPProcess } from "../v3-fixtures"

/** What Kiro does while one request is served; a turn that does not end in calls stops with "end_turn". */
export type KiroEvent =
  | { text: string }
  | { reasoning: string }
  /** `collecting` leaves out the usage report with which Kiro 3 closes a group of calls. */
  | { calls: Array<{ id: string; name: string; input?: Record<string, unknown> }>; collecting?: boolean }
  | { pause: number }
  | { stop: string }
  | { error: string }

/** One recorded host request, or something the host did between two requests. */
export interface ReplayStep {
  headers?: Record<string, string>
  tools?: any[]
  prompt?: any[]
  model?: string
  kiro?: KiroEvent[]
  /** Interrupt after Kiro's events: by the request's signal, by the host session id, or by one after the other. */
  interrupt?: "signal" | "turn" | "signal and turn"
  /** Leave the request open under this name after Kiro's events, so that the next steps run beside it. */
  hold?: string
  /** Play the rest of a held request and wait for its end; `kiro` and `interrupt` belong to that request. */
  finish?: string
  /** Stop the provider and create a new one, as a host restart does. */
  restart?: boolean
  injectContext?: string
}

export interface ReplayLog {
  prompts: Array<{ session: string; prompt: any[] }>
  steered: string[]
  results: Array<{ parts: any[]; error?: string }>
}

interface OpenPrompt {
  id: number
  session: string
  process: FakeACPProcess
  tools?: string
  answered: Promise<unknown>
  ready: boolean
  ended?: boolean
}

/** A step of a file: its prompt starts with `keep` messages of the request `from` and ends with `add`. */
interface FileStep extends ReplayStep { session?: string; from?: number; keep?: number; add?: any[] }

/** Read a JSON file with an array of steps, or an object with `steps`, `tools` (names) and the headers of its `sessions`. */
export function readReplayFile(path: string | URL): ReplayStep[] {
  const data = JSON.parse(readFileSync(path, "utf8"))
  if (Array.isArray(data)) return data
  const prompts: any[][] = []
  const tools = data.tools?.map((name: string) =>
    ({ type: "function", name, description: name, inputSchema: { type: "object", properties: {} } }))
  return data.steps.map(({ session, from, keep = 0, add, ...step }: FileStep): ReplayStep => {
    if (!add) return step
    const prompt = [...from === undefined ? [] : prompts[from]!.slice(0, keep), ...add]
    prompts.push(prompt)
    return { tools, headers: data.sessions?.[session!], ...step, prompt }
  })
}

/**
 * Send recorded requests through a real provider and return every prompt that Kiro got.
 * `direct` builds the models without the provider, so nothing compares the histories of a conversation.
 */
export async function replayRequests(
  engine: "v2" | "v3", steps: ReplayStep[], { sessionId, direct = false }: { sessionId?: string; direct?: boolean } = {}
): Promise<ReplayLog> {
  const h = v3Harness({ engine })
  const ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const log: ReplayLog = { prompts: [], steered: [], results: [] }
  const open = new Set<OpenPrompt>(), pending: Promise<unknown>[] = [], modes = new Map<FakeACPProcess, string>()
  let arrived: OpenPrompt | undefined, wake = () => {}
  const end = (turn: OpenPrompt, reply: () => void) => { if (!turn.ended) { turn.ended = true; open.delete(turn); reply() } }
  h.handle((message, process) => {
    const session = message.params?.sessionId
    if (/^session\/(new|load)$/.test(message.method)) modes.set(process, message.params._meta?.kiro?.modeId)
    if (message.method === "session/cancel") {
      for (const turn of open)
        if (turn.session === session) end(turn, () => process.reply(turn.id, { stopReason: "cancelled" }))
      return true
    }
    if (message.method === "_session/steer") {
      log.steered.push(message.params.message)
      process.reply(message.id, { queued: true })
      process.notify("session/update", { sessionId: session, update: { sessionUpdate: "session_info_update",
        _meta: { kiro: { kind: "steering_injected", content: message.params.message } } } })
      return true
    }
    if (message.method === "_session/steer/clear") { process.reply(message.id, {}); return true }
    if (message.method === "session/set_config_option") {
      const { configId, value } = message.params
      process.reply(message.id, { configOptions: [{ id: "mode", currentValue: modes.get(process), options: [] },
        ...(configId === "model" ? v3ConfigOptions(value) : v3ConfigOptions("model", value))] })
      return true
    }
    if (message.method !== "session/prompt") return
    log.prompts.push({ session, prompt: message.params.prompt })
    const args: string[] = process.loaded.get(session)?.[0]?.args ?? []
    arrived = { id: message.id, session, process, answered: Promise.resolve(), ready: true,
      ...(args.includes("--tools") ? { tools: args[args.indexOf("--tools") + 1] } : {}) }
    open.add(arrived)
    wake()
    return true
  })
  const update = (turn: OpenPrompt, value: unknown) =>
    turn.process.notify("session/update", { sessionId: turn.session, update: value })
  const call = (turn: OpenPrompt, { calls, collecting }: Extract<KiroEvent, { calls: unknown }>) => {
    const file = JSON.parse(readFileSync(turn.tools!, "utf8"))
    const serverName = turn.process.loaded.get(turn.session)![0].name
    if (engine === "v3") {
      for (const { id, name, input = {} } of calls)
        update(turn, { sessionUpdate: "tool_call", toolCallId: `kiro-${id}`, toolName: name, rawInput: input, _meta: { kiro: { serverName } } })
      if (!collecting) update(turn, { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
    }
    turn.ready = false
    turn.answered = Promise.all(calls.map(({ id, name, input = {} }) => fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, {
      method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
      body: JSON.stringify({ callId: id, toolName: name, args: input, laneId: turn.tools,
        ...(file.laneGeneration ? { laneGeneration: file.laneGeneration } : {}) }),
    }).then(reply => reply.json(), () => undefined)))
    pending.push(turn.answered)
    void turn.answered.then(() => { turn.ready = true; wake() })
  }
  const play = async (turn: OpenPrompt, events: KiroEvent[], held: boolean) => {
    let last: KiroEvent | undefined
    for (const event of events) {
      last = event
      if ("text" in event) update(turn, { sessionUpdate: "agent_message_chunk", content: { text: event.text } })
      if ("reasoning" in event) update(turn, { sessionUpdate: "agent_thought_chunk", content: { text: event.reasoning } })
      if ("calls" in event) call(turn, event)
      if ("pause" in event) await new Promise(resolve => setTimeout(resolve, event.pause))
      if ("stop" in event) end(turn, () => turn.process.reply(turn.id, { stopReason: event.stop }))
      if ("error" in event) end(turn, () => turn.process.error(turn.id, -32000, event.error))
    }
    if (!held && !(last && "calls" in last)) end(turn, () => turn.process.reply(turn.id, { stopReason: "end_turn" }))
  }
  const create = () => createKiroAcp({ cwd: h.cwd, engine, agent: "code", sessionId, stall: { afterMs: 0 } })
  let provider: KiroACPProvider = create()
  const models = new Map<string, any>(), turns = new TurnRegistry()
  const build = (id: string): any => direct
    ? new KiroACPLanguageModel(id, { client: provider.getClient(), sessionId, turns, stall: { afterMs: 0 } })
    : provider(id)
  const stop = async () => {
    if (direct) await Promise.all([...models.values()].map(model => model.shutdownSubClients()))
    await provider.shutdown()
  }
  try {
    const held = new Map<string, (step: ReplayStep) => Promise<void>>()
    for (const step of steps) {
      if (step.finish !== undefined) { await held.get(step.finish)!(step); continue }
      if (step.restart) { await stop(); models.clear(); open.clear(); provider = create() }
      if (step.injectContext !== undefined) {
        arrived = undefined
        const injected = (direct ? [...models.values()].at(-1) : provider).injectContext(step.injectContext)
        while (!arrived) await new Promise<void>(resolve => { wake = resolve })
        await play(arrived, [], false)
        await injected
      }
      if (!step.prompt) continue
      const id = step.model ?? "model", model = models.get(id) ?? build(id)
      models.set(id, model)
      const abort = new AbortController(), result: ReplayLog["results"][number] = { parts: [] }
      arrived = undefined
      let finished = false
      const run = (async () => {
        try {
          const { stream } = await model.doStream({
            tools: step.tools ?? [], prompt: step.prompt, headers: step.headers, abortSignal: abort.signal
          })
          for await (const part of stream) result.parts.push(part)
        } catch (error) { result.error = (error as Error).message }
        finished = true
        wake()
      })()
      let turn: OpenPrompt | undefined
      const waiting = [...open].filter(item => !item.ready)
      while (!finished && !(turn = arrived ?? waiting.find(item => item.ready && !item.ended)))
        await new Promise<void>(resolve => { wake = resolve })
      const { headers } = step
      const complete = async (step: ReplayStep) => {
        if (turn && !turn.ended) await play(turn, step.kiro ?? [], step.interrupt !== undefined)
        if (step.interrupt) {
          const last = step.kiro?.at(-1), pause = new Promise(resolve => setTimeout(resolve, last && "calls" in last ? 1000 : 20))
          await Promise.race([run, pause])
          if (step.interrupt !== "turn") {
            abort.abort()
            await run
          }
          if (step.interrupt !== "signal") (direct ? turns.cancel.bind(turns) : provider.cancelTurn)({ sessionId: headers!["x-opencode-session-id"]! })
        }
        await run
        // Let the end of the prompt settle before the host sends anything else.
        await new Promise(resolve => setTimeout(resolve, 5))
        log.results.push(result)
      }
      if (step.hold === undefined) await complete(step)
      else {
        if (turn) await play(turn, step.kiro ?? [], true)
        await new Promise(resolve => setTimeout(resolve, 5))
        held.set(step.hold, complete)
      }
    }
    return log
  } finally {
    await stop()
    await h.dispose()
    await Promise.all(pending)
    ready.mockRestore()
  }
}
