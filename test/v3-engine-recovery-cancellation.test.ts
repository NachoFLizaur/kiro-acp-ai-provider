import { afterEach, expect, spyOn, test } from "bun:test"
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

test.each(["registry", "signal"])("held-session recovery remains cancellable during acquisition (%s)", async (method) => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", sessionId: "held", stall: { afterMs: 0 } })
  cleanups.push(() => provider.shutdown())
  const client = provider.getClient()
  const ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
  cleanups.push(() => ready.mockRestore())
  let pending: { id: number; proc: any } | undefined
  let announce!: () => void
  const replacementStarted = new Promise<void>((resolve) => { announce = resolve })
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/new") {
      pending = { id: m.id, proc: p }
      announce()
      return true
    }
    if (m.method === "session/prompt" && m.params.sessionId === "held") {
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "Held elsewhere",
        data: { errorType: "SessionHeldElsewhereError" },
      } }) + "\n")
      return true
    }
  })
  const abort = new AbortController()
  const model = provider.languageModel("claude-haiku-5.5")
  const result = await model.doStream({ headers: { "x-session-affinity": "recovery", "x-opencode-session-id": "host" },
    abortSignal: abort.signal,
    tools: [{ type: "function", name: "echo", inputSchema: { type: "object", properties: {} } }],
    prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
  })
  const collected = collect(result.stream)
  await replacementStarted
  const acknowledged = method === "registry" ? provider.cancelTurn({ sessionId: "host" }) : (abort.abort(), abort.signal.aborted)
  pending!.proc.reply(pending!.id, { sessionId: "replacement", modes: { currentModeId: client.getAgentName() }, configOptions: v3ConfigOptions() })
  const parts = await collected
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(acknowledged).toBe(true)
  const prompts = h.processes[0]!.messages.filter((m) => m.method === "session/prompt")
  expect(prompts.map((m) => m.params.sessionId)).toEqual(["held"])
  expect(parts.filter((part) => part.type === "tool-call")).toHaveLength(0)
  expect(parts.some((part) => part.type === "error" && String((part.error as Error).message).toLowerCase().includes("cancel"))).toBe(true)
  expect(provider.cancelTurn({ sessionId: "host" })).toBe(false)
})

test("a caller signal aborted before stream creation cannot start a prompt", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const abort = new AbortController()
  abort.abort()
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 } })
  const result = await model.doStream({ abortSignal: abort.signal, prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] })
  const parts = await collect(result.stream)
  expect(h.spawn).not.toHaveBeenCalled()
  expect(parts.some((part) => part.type === "error")).toBe(true)
})
