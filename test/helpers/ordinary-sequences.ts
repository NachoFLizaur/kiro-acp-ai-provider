import type { ReplayStep } from "./request-replay"

const schema = { type: "object", properties: {} }
export const tools = ["read", "bash", "task"].map(name => ({ type: "function", name, description: name, inputSchema: schema }))
export const headers = { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_main" }
export const system = (content = "You are a coding agent."): any => ({ role: "system", content })
export const user = (...texts: string[]): any => ({ role: "user", content: texts.map(text => ({ type: "text", text })) })
export const assistant = (...content: any[]): any => ({
  role: "assistant", content: content.map(part => typeof part === "string" ? { type: "text", text: part } : part)
})
export const reasoning = (text: string) => ({ type: "reasoning", text })
export const call = (toolCallId: string, toolName = "read", input: any = { path: toolCallId }) =>
  ({ type: "tool-call", toolCallId, toolName, input })
export const result = (toolCallId: string, value = `output of ${toolCallId}`, toolName = "read", type = "text"): any =>
  ({ role: "tool", content: [{ type: "tool-result", toolCallId, toolName, output: { type, value } }] })
const image = { type: "file", mediaType: "image/png", data: "aW1hZ2U=" }
const kiroCall = (id: string, name = "read") => ({ calls: [{ id, name, input: { path: id } }] })
const say = (text: string) => [{ text }]
const step = (prompt: any[], kiro: ReplayStep["kiro"], extra: Partial<ReplayStep> = {}): ReplayStep =>
  ({ headers, tools, prompt: [system(), ...prompt], kiro, ...extra })
const title = (text: string): ReplayStep => ({ headers, tools: [], kiro: say("A title"),
  prompt: [system("You write titles."), user("Generate a title for this conversation:"), user(text)] })
const reminder = (text: string) =>
  `<system-reminder>\nThe user sent the following message:\n${text}\n\nPlease address this message and continue with your tasks.\n</system-reminder>`

const one = [user("one")]
const two = [...one, assistant("answer one"), user("two")]
const three = [...two, assistant("answer two"), user("three")]
const loop = [user("task"), assistant("I will look.", call("a1"))]
const looped = [...loop, result("a1"), assistant(call("a2"), call("a3")),
  { role: "tool", content: [...result("a2").content, ...result("a3").content] }]

/** Requests an ordinary host sends when no other model takes part in the conversation. */
export const sequences: Record<string, ReplayStep[]> = {
  "three plain messages": [step(one, say("answer one")), step(two, say("answer two")), step(three, say("answer three"))],
  "a title request beside the first message": [
    title("one"), step(one, say("answer one")), title("one"), step(two, say("answer two")), step(three, say("answer three"))],
  "a tool loop of several steps": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1")], [{ calls: [{ id: "a2", name: "read", input: { path: "a2" } }, { id: "a3", name: "read", input: { path: "a3" } }] }]),
    step(looped, say("done")),
    step([...looped, assistant("done"), user("thanks")], say("welcome")),
    step([...looped, assistant("done"), user("thanks"), assistant("welcome"), user("again")], [kiroCall("a4")]),
    step([...looped, assistant("done"), user("thanks"), assistant("welcome"), user("again"), assistant(call("a4")), result("a4")], say("ok"))],
  "a message sent while tools run": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1"), user(reminder("also this"))], [kiroCall("a2")]),
    step([...loop, result("a1"), user("also this"), assistant(call("a2")), result("a2")], say("done")),
    step([...loop, result("a1"), user("also this"), assistant(call("a2")), result("a2"), assistant("done"), user("next")], say("ok"))],
  "an image sent while tools run": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1"), { role: "user", content: [{ type: "text", text: "see this" }, image] }], say("done")),
    step([...loop, result("a1"), { role: "user", content: [{ type: "text", text: "see this" }, image] }, assistant("done"), user("next")], say("ok")),
    step([...loop, result("a1"), { role: "user", content: [{ type: "text", text: "see this" }, image] }, assistant("done"), user("next"), assistant("ok"), user("last")], say("ok"))],
  "an image returned by a tool": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1", "Media attached in the following user message."),
      { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, image] }], say("I see it")),
    step([...loop, result("a1", "Media attached in the following user message."),
      { role: "user", content: [{ type: "text", text: "Attached media from tool result:" }, image] }, assistant("I see it"), user("next")], say("ok"))],
  "the same request sent again after an error": [
    step(one, say("answer one")), step(two, [{ error: "the model is overloaded" }]), step(two, say("answer two")), step(three, say("answer three"))],
  "the same request sent again after an answer": [
    step(one, say("answer one")), step(two, say("answer two")), step(two, say("answer two")), step(three, say("answer three"))],
  "an error without an answer in the history": [
    step(one, say("answer one")), step(two, [{ error: "the model is overloaded" }]), step([...two, user("three")], say("answer"))],
  "an interrupt with a partial answer in the history": [
    step(one, say("answer one")), step(two, say("partial"), { interrupt: "signal" }),
    step([...two, assistant("partial"), user("three")], say("ok")),
    step([...two, assistant("partial"), user("three"), assistant("ok"), user("four")], say("ok"))],
  "an interrupt without a partial answer in the history": [
    step(one, say("answer one")), step(two, [], { interrupt: "signal" }),
    step([...two, user("three")], say("ok")), step([...two, user("three"), assistant("ok"), user("four")], say("ok"))],
  "an interrupt with an empty answer in the history": [
    step(one, say("answer one")), step(two, [], { interrupt: "signal" }), step([...two, assistant(), user("three")], say("ok"))],
  "an interrupted tool call": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")], { interrupt: "turn" }),
    step([...loop, result("a1", "Tool execution aborted", "read", "error-text"), user("go on")], say("ok")),
    step([...loop, result("a1", "Tool execution aborted", "read", "error-text"), user("go on"), assistant("ok"), user("next")], say("ok"))],
  "cleared and shortened tool output": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1", "a very long output")], say("done")),
    step([...loop, result("a1", "a very"), assistant("done"), user("next")], say("ok")),
    step([...loop, result("a1", "[Old tool result content cleared]"), assistant("done"), user("next"), assistant("ok"), user("last")], say("ok"))],
  "a changed system prompt": [
    step(one, say("answer one")),
    { ...step(two, say("answer two")), prompt: [system("You are in plan mode."), ...two] },
    { ...step(three, say("answer three")), prompt: [system("You are in plan mode."), system("Today is Monday."), ...three] }],
  "reasoning kept and then left out": [
    step(one, [{ reasoning: "hm" }, { text: "answer one" }]),
    step([...one, assistant(reasoning("hm"), "answer one"), user("two")], [{ reasoning: "ha" }, { text: "answer two" }]),
    step([...one, assistant("answer one"), user("two"), assistant("answer two"), user("three")], say("answer three")),
    step([...one, assistant("answer one"), user("two"), assistant("answer two"), user("three"), assistant("answer three"), user("four")], say("ok"))],
  "a subagent beside its parent": [
    step([user("task")], [kiroCall("t1", "task")]),
    { headers: { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" },
      tools, prompt: [system(), user("child task")], kiro: [kiroCall("c1")] },
    { headers: { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" },
      tools, prompt: [system(), user("child task"), assistant(call("c1")), result("c1")], kiro: say("child done") },
    step([user("task"), assistant(call("t1", "task")), result("t1", "child done", "task")], say("done")),
    { headers: { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" },
      tools, prompt: [system(), user("child task"), assistant(call("c1")), result("c1"), assistant("child done"), user("more")], kiro: say("ok") },
    step([user("task"), assistant(call("t1", "task")), result("t1", "child done", "task"), assistant("done"), user("next")], say("ok"))],
  "a restart between two messages": [
    step(one, say("answer one")), { restart: true }, step(two, say("answer two")), step(three, say("answer three")),
    { restart: true }, step([...three, assistant("answer three"), user("four")], say("ok"))],
  "a restart after a tool loop": [
    step([user("task")], [{ text: "I will look." }, kiroCall("a1")]),
    step([...loop, result("a1")], say("done")), { restart: true },
    step([...loop, result("a1"), assistant("done"), user("next")], say("ok"))],
  "a history the host compacted": [
    step(one, say("answer one")), step(two, say("answer two")),
    { headers, tools: [], prompt: [system("You summarize."), ...two, assistant("answer two"), user("Summarize the conversation.")], kiro: say("summary") },
    step([user("What did we do so far?"), assistant("summary"), user("three")], say("ok")),
    step([user("What did we do so far?"), assistant("summary"), user("three"), assistant("ok"), user("four")], say("ok"))],
  "a reverted message": [
    step(one, say("answer one")), step(two, say("answer two")), step([...one, assistant("answer one"), user("two, edited")], say("ok")),
    step([...one, assistant("answer one"), user("two, edited"), assistant("ok"), user("three")], say("ok"))],
  "a model switch inside Kiro": [
    step(one, say("answer one")), step(two, say("answer two"), { model: "other" }), step(three, say("answer three"))],
  "several messages at once": [
    step(one, say("answer one")), step([...one, assistant("answer one"), user("two"), user("and three")], say("ok")),
    step([...one, assistant("answer one"), user("two"), user("and three"), assistant("ok"), user("four")], say("ok"))],
  "context given by the host": [
    step(one, say("answer one")), { injectContext: "We talked about one." }, step(two, say("answer two")), step(three, say("answer three"))],
  "requests without any id": [
    step(one, say("answer one"), { headers: {} }), step(two, [kiroCall("a1")], { headers: {} }),
    step([...two, assistant(call("a1")), result("a1")], say("ok"), { headers: {} })],
  "toolless messages": [
    step(one, say("answer one"), { tools: [] }), step(two, say("answer two"), { tools: [] }), step(three, say("ok"), { tools: [] })],
}
