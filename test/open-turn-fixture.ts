import { expect, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { ACPClient } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createKiroAcp, type KiroACPProvider, type KiroACPProviderSettings } from "../src/kiro-acp-provider"
import { headers as main, system, tools } from "./helpers/ordinary-sequences"
import { v3ConfigOptions, v3Harness, type FakeACPProcess } from "./v3-fixtures"

export const engines = ["v2", "v3"] as const
export const child = { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" }
export const people: Record<string, Record<string, string>> = { "the main conversation": main, "a subagent": child }
export const image = { type: "image-data", data: "aW1hZ2U=", mediaType: "image/png" }

/** A prompt that Kiro works on until the test ends it. */
export interface OpenPrompt {
  session: string
  text: string
  images: number
  cancelled: boolean
  say(text: string): void
  end(stopReason?: string): void
  fail(message: string): void
  /** Ask the host for a tool; resolves with what Kiro gets back. With `more`, another call of the same step follows. */
  call(id: string, more?: boolean): Promise<any>
}

type Settings = Pick<KiroACPProviderSettings, "sessionId">
interface Sent { parts: any[]; shown: string; done: Promise<void> }

/** A provider whose prompts the test answers one by one. With `confirm` off, a cancelled prompt ends only when the test says so. */
export async function openTurns(engine: "v2" | "v3", headers: Record<string, string> = main, settings: Settings = {}) {
  const h = v3Harness({ engine }), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const listeners = new Set<(id: string) => void>()
  const prompts: OpenPrompt[] = [], cancelled: string[] = [], pending: Promise<unknown>[] = [], modes = new Map<FakeACPProcess, string>()
  const state: { confirm: boolean; steering?: Promise<unknown> } = { confirm: true }, steered: string[] = [], lost = new Set<string>()
  let releaseSetup = () => {}
  h.handle((message, process) => {
    const session = message.params?.sessionId
    if (message.method === "session/load" && lost.has(session)) { process.error(message.id, -32602, `Session not found: ${session}`); return true }
    if (/^session\/(new|load)$/.test(message.method)) modes.set(process, message.params._meta?.kiro?.modeId)
    if (message.method === "session/cancel") {
      for (const prompt of prompts) if (prompt.session === session && open.has(prompt)) {
        prompt.cancelled = true
        if (state.confirm) prompt.end("cancelled")
      }
      return true
    }
    if (message.method === "_session/steer") {
      const content = message.params.message
      steered.push(content)
      void Promise.resolve(state.steering).then(() => {
        process.reply(message.id, { queued: true })
        process.notify("session/update", { sessionId: session, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "steering_injected", content } } } })
      })
      return true
    }
    if (message.method === "session/set_config_option") {
      const { configId, value } = message.params
      process.reply(message.id, { configOptions: [{ id: "mode", currentValue: modes.get(process), options: [] },
        ...(configId === "model" ? v3ConfigOptions(value) : v3ConfigOptions("model", value))] })
      return true
    }
    if (message.method !== "session/prompt") return
    const args: string[] = process.loaded.get(session)?.[0]?.args ?? [], path = args[args.indexOf("--tools") + 1]!
    const update = (value: unknown) => process.notify("session/update", { sessionId: session, update: value })
    const finish = (reply: () => void) => { if (open.delete(prompt)) reply() }
    const prompt: OpenPrompt = {
      session, cancelled: false,
      text: message.params.prompt.map((block: any) => block.text ?? "").join("|").replace("<system_instructions>\nS\n</system_instructions>\n\n", ""),
      images: message.params.prompt.filter((block: any) => block.type === "image").length,
      say: text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
      end: (stopReason = "end_turn") => finish(() => process.reply(message.id, { stopReason })),
      fail: text => finish(() => process.error(message.id, -32000, text)),
      call(id, more) {
        const file = JSON.parse(readFileSync(path, "utf8")), { name: serverName } = process.loaded.get(session)![0]
        if (engine === "v3") {
          update({ sessionUpdate: "tool_call", toolCallId: `kiro-${id}`, toolName: "read", rawInput: {}, _meta: { kiro: { serverName } } })
          if (!more) update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
        }
        const answer = fetch(`http://127.0.0.1:${file.ipcPort}/tool/pending`, {
          method: "POST", headers: { authorization: `Bearer ${file.ipcSecret}` },
          body: JSON.stringify({ callId: id, toolName: "read", args: {}, laneId: path, ...(file.laneGeneration ? { laneGeneration: file.laneGeneration } : {}) }),
        }).then(reply => reply.json(), () => undefined)
        pending.push(answer)
        return answer
      },
    }
    prompts.push(prompt); open.add(prompt)
    return true
  })
  const open = new Set<OpenPrompt>()
  let provider: KiroACPProvider, model: any
  const create = () => {
    provider = createKiroAcp({ cwd: h.cwd, engine, agent: "code", stall: { afterMs: 0 }, ...settings })
    provider.onToolCallCancelled!(id => { cancelled.push(id); for (const listener of listeners) listener(id) })
    model = provider("model")
  }
  create()
  const send = (prompt: any[], options: { headers?: Record<string, string>; signal?: AbortSignal; toolless?: boolean } = {}): Sent => {
    const sent: Sent = { parts: [], shown: "", done: Promise.resolve() }
    sent.done = (async () => {
      try {
        const { stream } = await model.doStream({ prompt: [system("S"), ...prompt], tools: options.toolless ? [] : tools,
          headers: options.headers ?? headers, abortSignal: options.signal })
        for await (const part of stream) {
          sent.parts.push(part)
          const shown = part.delta && part.type === "text-delta" ? part.delta : part.type === "tool-call" ? part.toolCallId
            : part.type === "error" ? part.error.message : part.type === "finish" ? part.finishReason.unified : undefined
          if (shown) sent.shown = `${sent.shown} ${shown}`.trim()
        }
      } catch (error) { sent.shown = `thrown ${(error as Error).message}` }
    })()
    return sent
  }
  const arrived = async (count: number): Promise<OpenPrompt> => {
    for (let waited = 0; prompts.length < count; waited++) {
      if (waited > 2000) throw new Error(`Kiro got ${prompts.length} of ${count} prompts`)
      await Bun.sleep(2)
    }
    await Bun.sleep(5)
    return prompts[count - 1]!
  }
  /** Send one request that Kiro answers at once. */
  const ask = async (prompt: any[], text: string, options: Parameters<typeof send>[1] = {}) => {
    const count = prompts.length + 1, sent = send(prompt, options), got = await arrived(count)
    got.say(text); got.end(); await sent.done
    return got
  }
  /** Send one request that Kiro answers with a call to a tool of the host. */
  const askForTool = async (prompt: any[], id: string, options: Parameters<typeof send>[1] = {}) => {
    const count = prompts.length + 1, sent = send(prompt, options), got = await arrived(count), answer = got.call(id)
    await sent.done
    expect(sent.shown).toBe(`${id} tool-calls`)
    return { prompt: got, answer }
  }
  return {
    cwd: h.cwd, state, prompts, cancelled, steered, send, arrived, ask, askForTool,
    onCancelled: (listener: (id: string) => void) => { listeners.add(listener) },
    cancelTurn: (sessionId = headers["x-opencode-session-id"]!) => provider.cancelTurn({ sessionId }),
    /** The sessions of all prompts, named in the order of their first use. */
    sessions() {
      const names = [...new Set(prompts.map(({ session }) => session))]
      return prompts.map(({ session }) => "ABCDEFGH"[names.indexOf(session)]).join("")
    },
    /** Hold every request before its model is set, until the returned function is called. */
    holdSetup() {
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve }), prototype = KiroACPLanguageModel.prototype as any
      const original = prototype.ensureModel
      const spy = spyOn(prototype, "ensureModel").mockImplementation(async function (this: any, ...args: any[]) {
        await gate
        return original.apply(this, args)
      })
      releaseSetup = () => { release(); spy.mockRestore() }
      return { entered: async () => { while (!spy.mock.calls.length) await Bun.sleep(1) }, release: releaseSetup }
    },
    /** Make a session of Kiro unusable, as when it was deleted or left the mode it was made with. */
    lose(session: string) {
      lost.add(session)
      if (engine === "v3") for (const process of h.processes) if (process.loaded.has(session))
        process.notify("session/update", { sessionId: session, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
    },
    async restart() { await provider.shutdown(); open.clear(); create() },
    async dispose() {
      state.confirm = true
      releaseSetup()
      await provider.shutdown(); await h.dispose(); await Promise.all(pending); ready.mockRestore()
    },
  }
}
