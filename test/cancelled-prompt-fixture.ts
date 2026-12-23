import { spyOn } from "bun:test"
import { KiroACPLanguageModel, type KiroACPModelConfig } from "../src/kiro-acp-model"
import { TurnRegistry } from "../src/turn-registry"
import { v3Harness, type FakeACPProcess } from "./v3-fixtures"
import { echo, turn, user, type Engine } from "./session-choice-fixture"
import { until } from "./unread-calls-fixture"

export const chat: Record<string, string> = { "x-session-affinity": "chat", "x-opencode-session-id": "host" }
export const hostOnly: Record<string, string> = { "x-opencode-session-id": "host" }

interface Prompt { id: number; sessionId: string; text: string; process: FakeACPProcess }

/** The first prompt stays open; a cancel is answered after `delay` ms, or never without one. */
export function cancelledPromptFixture(engine: Engine, delay?: number, config: Partial<KiroACPModelConfig> = {}) {
  const h = v3Harness({ engine }), turns = new TurnRegistry(), prompts: Prompt[] = [], order: string[] = []
  const ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
  const update = (prompt: Prompt, value: unknown) =>
    prompt.process.notify("session/update", { sessionId: prompt.sessionId, update: value })
  const say = (prompt: Prompt, text: string) =>
    update(prompt, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
  let answer = (prompt: Prompt): void => { say(prompt, "new"); prompt.process.reply(prompt.id, { stopReason: "end_turn" }) }
  let ended = false, held: Promise<any> | undefined
  const end = () => {
    if (ended || !prompts.length || prompts[0]!.process.stdout.writableEnded) return
    ended = true
    order.push("ended")
    say(prompts[0]!, "late")
    prompts[0]!.process.reply(prompts[0]!.id, { stopReason: "cancelled" })
  }
  h.handle((message, process) => {
    if (message.method === "_kiro/session/compact") {
      order.push("compact"); process.reply(message.id, { success: true })
      return true
    }
    if (message.method === "session/close" && delay === undefined && message.params.sessionId === prompts[0]?.sessionId) return true
    if (message.method === "session/cancel") {
      order.push("cancel")
      if (delay === 0) end()
      else if (delay !== undefined) setTimeout(end, delay)
      return true
    }
    if (message.method !== "session/prompt") return
    const text = message.params.prompt.map((block: any) => block.text).join("\n")
    prompts.push({ id: message.id, sessionId: message.params.sessionId, text, process })
    order.push("prompt")
    if (prompts.length > 1) answer(prompts.at(-1)!)
    return true
  })
  const model = () => new KiroACPLanguageModel("model", { client: h.client, turns, stall: { afterMs: 0 }, ...config })
  /** Hold a real bridge call for a session, as its current tools file names it. */
  const call = (owner: KiroACPLanguageModel, callId: string, sessionId: string) => {
    const lane = Reflect.get(owner, "sessionToolsFiles").get(sessionId), ipc = h.client.getIPCServer()!
    return held = fetch(`http://127.0.0.1:${ipc.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId, toolName: "echo", args: {}, laneId: lane.filePath, laneGeneration: lane.generation })
    }).then(response => response.json())
  }
  return {
    ...h, turns, prompts, order, model, say, call, end,
    answer(next: typeof answer) { answer = next },
    /** Start the first message and interrupt it once its prompt is open. */
    async interrupted(owner: KiroACPLanguageModel, headers: Record<string, string>, how: "signal" | "cancelTurn" | "held" = "cancelTurn") {
      const abort = new AbortController()
      const running = turn(owner, { headers, prompt: [user("first")], abortSignal: abort.signal })
      await until(() => prompts.length === 1)
      if (how === "held") {
        const { sessionId } = prompts[0]!, server = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
        update(prompts[0]!, {
          sessionUpdate: "tool_call", toolCallId: "native", toolName: "echo", rawInput: {}, _meta: { kiro: { serverName: server } }
        })
        update(prompts[0]!, { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage" } } })
        void call(owner, "held", sessionId)
        await running
      }
      if (how === "signal") abort.abort()
      else turns.cancel({ sessionId: "host" })
      return running
    },
    async dispose() {
      end()
      ready.mockRestore(); await h.dispose(); await held?.catch(() => {})
    },
  }
}

export async function answered(model: KiroACPLanguageModel, headers: Record<string, string>, prompt: any[], abortSignal?: AbortSignal) {
  let text = ""
  const { stream } = await model.doStream({ tools: echo, headers, prompt, abortSignal })
  for await (const part of stream) {
    if (part.type === "text-delta") text += part.delta
    if (part.type === "error") throw part.error
  }
  return text
}
