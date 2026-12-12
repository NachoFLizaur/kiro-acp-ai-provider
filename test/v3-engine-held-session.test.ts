import { afterEach, expect, test } from "bun:test"
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError } from "../src/kiro-engine"
import { v3ConfigOptions, v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}
const held = { code: -32000,
  message: "This session is loaded in another program, Kiro ACP AI Provider (pid 123), which owns its execution. Close the session there to drive it from here.",
  data: { errorType: "SessionHeldElsewhereError", retryErrorType: "CLIENT_ERROR" },
}
const history: LanguageModelV3Prompt = [
  { role: "user", content: [{ type: "text", text: "Remember zebra42" }] },
  { role: "assistant", content: [{ type: "text", text: "Remembered" }] },
  { role: "user", content: [{ type: "text", text: "What did I say?" }] },
]

test.each(["held", "other-code", "other-type", "new-session"])("v3 ownership recovery is limited to the first loaded prompt (%s)", async (kind) => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  let rejected = false
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions(),
        _meta: { executionTarget: { kind: "local" }, kiro: { loadTiming: { schema: 1 } } },
      })
      return true
    }
    if (m.method !== "session/prompt") return
    if (!rejected) {
      rejected = true
      const error = kind === "other-code" ? { ...held, code: -32001 }
        : kind === "other-type" ? { ...held, data: { errorType: "OtherError" } } : held
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error }) + "\n")
    } else {
      p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "zebra42" } } })
      p.reply(m.id, { stopReason: "end_turn" })
    }
    return true
  })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, stall: { afterMs: 0 },
    ...(kind !== "new-session" ? { sessionId: "saved" } : {}),
  })
  const parts = await collect((await model.doStream({ headers: { "x-session-affinity": "held" }, prompt: history })).stream)
  const requests = h.processes[0]!.messages
  if (kind === "held") {
    expect(parts.filter((part) => part.type === "error")).toHaveLength(0)
    expect(parts.filter((part) => part.type === "finish")).toHaveLength(1)
    const prompts = requests.filter((m) => m.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[0].params.sessionId).toBe("saved")
    expect(prompts[1].params.sessionId).not.toBe("saved")
    expect(prompts[1].params.prompt[0].text).toContain("User: Remember zebra42")
    expect(prompts[1].params.prompt[0].text).toContain("Assistant: Remembered")
  } else {
    expect(parts.filter((part) => part.type === "error")).toHaveLength(1)
    expect(requests.filter((m) => m.method === "session/prompt")).toHaveLength(1)
  }
})

test("a holder blocks subsequent prompts after another client changes its mode", async () => {
  const h = v3Harness()
  cleanups.push(() => h.dispose())
  const borrower = h.client.clone()
  cleanups.push(() => borrower.stop())
  h.handle((m, p) => {
    if (m.method === "session/new") {
      p.reply(m.id, { sessionId: p === h.processes[0] ? "shared" : "fresh", modes: { currentModeId: m.params._meta.kiro.modeId }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() }, configOptions: v3ConfigOptions() })
      return true
    }
    if (m.method === "session/set_mode") {
      h.processes[0]!.notify("session/update", { sessionId: "shared", update: { sessionUpdate: "config_option_update",
        configOptions: [{ id: "mode", currentValue: borrower.getAgentName(), options: [] }],
      } })
      p.reply(m.id, { modes: { currentModeId: borrower.getAgentName() } })
      return true
    }
    if (m.method === "session/prompt") {
      if (p !== h.processes[0] && m.params.sessionId === "shared") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: held }) + "\n")
      else p.reply(m.id, { stopReason: "end_turn" })
      return true
    }
  })
  await h.client.start()
  await h.client.createSession()
  await h.client.prompt({ sessionId: "shared", prompt: [], onUpdate() {} })
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: borrower, sessionId: "shared", stall: { afterMs: 0 } })
  const parts = await collect((await model.doStream({ headers: { "x-session-affinity": "borrower" }, prompt: history })).stream)
  expect(parts.some((part) => part.type === "error")).toBe(false)
  await expect(h.client.prompt({ sessionId: "shared", prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.filter((m) => m.method === "session/prompt")).toHaveLength(1)
})
