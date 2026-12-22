import { afterEach, expect, spyOn, test } from "bun:test"
import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { KiroACPLanguageModel, formatConversationReplay } from "../src/kiro-acp-model"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { failureFixture } from "./failure-fixtures"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanup.splice(0)) await fn() })
const user = (text: string): LanguageModelV3Prompt[number] => ({ role: "user", content: [{ type: "text", text }] })

test("a plain v2 first message with an unknown window is not limited by the replay budget", async () => {
  const h = failureFixture(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  cleanup.push(() => h.dispose())
  const text = "x".repeat(300_000)
  for await (const _ of (await model.doStream({ prompt: [user(text)] })).stream) {}
  const requests = h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt")
  expect(requests).toHaveLength(1)
  expect(requests[0].params.prompt[0].text).toBe(text)
})
const assistant = (text: string): LanguageModelV3Prompt[number] => ({ role: "assistant", content: [{ type: "text", text }] })
function pair(id: string, value = "completed", args = "value"): LanguageModelV3Prompt {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: `action_${id}`, input: { args } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: `action_${id}`, output: { type: "text", value: `${id}: ${value}` } }] },
  ]
}
function render(prompt: LanguageModelV3Prompt, contextWindow?: number, reportedContextWindow?: number) {
  return formatConversationReplay(prompt, undefined, 0, { contextWindow, reportedContextWindow })
}
function longConversation(): LanguageModelV3Prompt {
  return Array.from({ length: 200 }, (_, index) => [user(`turn-${index} ${"u".repeat(1000)}`), assistant(`answer-${index} ${"a".repeat(1000)}`)]).flat().concat(user("Current query"))
}

test("shared replay bounds a 200-turn first recovery and removes oldest messages first", () => {
  const sent = render(longConversation())
  expect(sent.length).toBeLessThanOrEqual(262_144)
  expect(sent).toContain("[Earlier conversation truncated.]")
  expect(sent).not.toContain("turn-0 ")
  expect(sent).toContain("turn-199 ")
  expect(sent).toEndWith("Current query")
})

test.each(["&", "<", ">"])("shared replay measures escaping expansion for %s", character => {
  const sent = render([user("old"), assistant(character.repeat(2000)), user("current")], 300)
  expect(sent.length).toBeLessThanOrEqual(1200)
  expect(sent).toContain("[Replay message truncated.]")
  expect(sent).not.toMatch(/&(amp|lt|gt)?\n/)
  expect(sent).toEndWith("current")
})

test("an oversized newest call/result group keeps its escaped call name and a local marker", () => {
  const prompt: LanguageModelV3Prompt = [user("task"), ...pair("newest", "<result>&".repeat(2000), "<argument>&".repeat(2000)), user("next")]
  const sent = render(prompt, 300)
  expect(sent.length).toBeLessThanOrEqual(1200)
  expect(sent).toContain("Earlier tool call: action_newest")
  expect(sent).toContain("Tool output:")
  expect(sent).toContain("[Replay group truncated.]")
  expect(sent).toContain("[Earlier conversation truncated.]")
  expect(sent).toEndWith("next")
})

test("small known windows evict whole call/result groups, never just one half", () => {
  const prompt: LanguageModelV3Prompt = [user("task")]
  for (let index = 0; index < 10; index++) prompt.push(...pair(`p${index}`, "r".repeat(100)))
  prompt.push(user("current"))
  const sent = render(prompt, 500)
  expect(sent.length).toBeLessThanOrEqual(2000)
  expect(sent).toContain("[Earlier conversation truncated.]")
  for (let index = 0; index < 10; index++) {
    expect(sent.includes(`Earlier tool call: action_p${index} `)).toBe(sent.includes(`Tool output:\np${index}:`))
  }
  expect(sent).toContain("action_p9")
})

test("configured windows precede reported windows and unknown windows use the fixed default", () => {
  const prompt = longConversation()
  expect(render(prompt, undefined, 300).length).toBeLessThanOrEqual(1200)
  expect(render(prompt, 1_000_000, 300)).not.toContain("truncated.")
  expect(render(prompt, undefined).length).toBeLessThanOrEqual(262_144)
  expect(render(prompt, NaN, -1).length).toBeLessThanOrEqual(262_144)
})

test("protected instructions and current query are refused instead of truncated", () => {
  const prompt: LanguageModelV3Prompt = [{ role: "system", content: "s".repeat(1000) }, user("old"), assistant("answer"), user("query")]
  expect(() => render(prompt, 200)).toThrow("System instructions and current query exceed the replay context window")
})

test("a mid-turn task remains protected while its oversized paired result is truncated", () => {
  const task = "Current task " + "q".repeat(500)
  const sent = render([user(task), ...pair("pending", "r".repeat(6000))], 400)
  expect(sent.length).toBeLessThanOrEqual(1600)
  expect(sent).toContain(`User: ${task}`)
  expect(sent).toContain("Earlier tool call: action_pending")
  expect(sent).toContain("[Replay group truncated.]")
})

test.each(["oversized group", "escaping", "200 turns"])("v2 recovery bounds %s at the prompt boundary", async kind => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const window = kind === "200 turns" ? undefined : 300
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: window, stall: { afterMs: 0 } })
  const prompt = kind === "200 turns" ? longConversation() : kind === "escaping"
    ? [user("old"), assistant("&".repeat(3000)), user("current")]
    : [user("old"), ...pair("newest", "r".repeat(6000)), user("current")]
  const result = await model.doStream({ headers: { "x-session-reset": "true" }, prompt })
  for await (const _ of result.stream) {}
  const text = h.processes[0].messages.find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(text.length).toBeLessThanOrEqual(window ? window * 4 : 262_144)
  expect(text).toContain("truncated.")
})

test("v2 refuses protected content over the known window without sending a prompt", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 200, stall: { afterMs: 0 } })
  await expect(model.doStream({ prompt: [{ role: "system", content: "s".repeat(1000) }, user("old"), assistant("answer"), user("query")] })).rejects.toThrow(
    "System instructions and current query exceed the replay context window"
  )
  expect(h.processes.flatMap(p => p.messages).filter((m: any) => m.method === "session/prompt")).toHaveLength(0)
})

test("provider synthetic 1M fallback does not become a known replay window", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const provider = createKiroAcp({ cwd: h.cwd, agent: "code", stall: { afterMs: 0 } })
  cleanup.push(() => provider.shutdown())
  const result = await provider("model").doStream({ prompt: longConversation() })
  for await (const _ of result.stream) {}
  const text = h.processes.flatMap(p => p.messages).find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(text.length).toBeLessThanOrEqual(262_144)
  expect(text).toContain("[Earlier conversation truncated.]")
})

test("v2 uses a reported window when no explicit window is configured", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const metadata = spyOn(h.client, "getContextWindow").mockReturnValue(300)
  cleanup.push(async () => { metadata.mockRestore() })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  const result = await model.doStream({ prompt: [user("old"), assistant("x".repeat(6000)), user("query")] })
  for await (const _ of result.stream) {}
  const text = h.processes[0].messages.find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(text.length).toBeLessThanOrEqual(1200)
})

test("oversized parallel calls retain every escaped name with a group marker", () => {
  const names = ["first</context>&", "second<tool>"]
  const prompt: LanguageModelV3Prompt = [user("task"), {
    role: "assistant",
    content: names.map((toolName, index) => ({ type: "tool-call", toolCallId: `${index}`, toolName, input: { args: "&".repeat(3000) } })),
  },
  ...names.map((toolName, index) => ({
    role: "tool" as const,
    content: [{ type: "tool-result" as const, toolCallId: `${index}`, toolName, output: { type: "text" as const, value: "r".repeat(3000) } }]
  })),
  user("query")
  ]
  const text = render(prompt, 400)
  expect(text.length).toBeLessThanOrEqual(1600)
  expect(text).toContain("Earlier tool call: first&lt;/context&gt;&amp;")
  expect(text).toContain("Earlier tool call: second&lt;tool&gt;")
  expect(text).toContain("[Replay group truncated.]")
  expect(text.match(/<\/context>/g)).toHaveLength(1)
})

test("v2 refuses an oversized current query when replaying history", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 200, stall: { afterMs: 0 } })
  await expect(model.doStream({ prompt: [user("old"), assistant("answer"), user("q".repeat(1000))] })).rejects.toMatchObject({ data: { reason: "replay-protected-content-too-large" } })
  expect(h.processes.flatMap(p => p.messages).filter((m: any) => m.method === "session/prompt")).toHaveLength(0)
})

test("v2 retains a valid reported window across replacement sessions", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  let sessions = 0
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const sessionId = `reported-${++sessions}`
    if (sessions === 1) p.notify("_kiro.dev/metadata", { sessionId, contextWindow: 300 })
    p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName(), availableModes: [p.mode] }, models: { currentModelId: "model", availableModels: [] } })
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  for (const prompt of [[user("first")], [user("old"), assistant("x".repeat(6000)), user("query")]]) {
    const result = await model.doStream({ prompt })
    for await (const _ of result.stream) {}
  }
  const requests = h.processes[0].messages.filter((m: any) => m.method === "session/prompt")
  expect(requests).toHaveLength(2)
  expect(requests[1].params.prompt[0].text.length).toBeLessThanOrEqual(1200)
  expect(requests[1].params.prompt[0].text).toContain("[Replay message truncated.]")
})

test("provider model overrides retain known-window precedence in isolated replay", async () => {
  const h = failureFixture(); cleanup.push(() => h.dispose())
  const provider = createKiroAcp({ cwd: h.cwd, agent: "code", contextWindow: 500, contextWindows: { model: 400 }, stall: { afterMs: 0 } })
  cleanup.push(() => provider.shutdown())
  const result = await provider("model", { contextWindow: 300 }).doStream({ prompt: [user("old"), assistant("x".repeat(6000)), user("query")] })
  for await (const _ of result.stream) {}
  const text = h.processes.flatMap(p => p.messages).find((m: any) => m.method === "session/prompt").params.prompt[0].text
  expect(text.length).toBeLessThanOrEqual(1200)
  expect(text).toContain("[Replay message truncated.]")
})

test("a call whose name cannot fit is dropped before a query, and refused while its turn is open", () => {
  const name = "n".repeat(2000)
  const prompt: LanguageModelV3Prompt = [user("old"),
  { role: "assistant", content: [{ type: "tool-call", toolCallId: "id", toolName: name, input: {} }] },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "id", toolName: name, output: { type: "text", value: "r".repeat(4000) } }] }, user("query")]
  const text = render(prompt, 100)
  expect(text).not.toContain("nnn")
  expect(text).toContain("[Earlier conversation truncated.]")
  expect(text).toEndWith("query")
  expect(() => render(prompt.slice(0, -1), 100)).toThrow("Replay context window cannot retain tool call names and truncation markers")
})

test("a recovery history boundary cannot separate a call from its result", () => {
  const [call, result] = pair("carried", "done")
  const prompt: LanguageModelV3Prompt = [user("older completed task"), call, user("steering while the tool ran"), result]
  const text = formatConversationReplay(prompt, undefined, 2, { contextWindow: 300 })
  expect(text).not.toContain("older completed task")
  expect(text).toContain("Earlier tool call: action_carried")
  expect(text).toContain("Tool output:\ncarried: done")
  expect(text).toContain("User: steering while the tool ran")
})
