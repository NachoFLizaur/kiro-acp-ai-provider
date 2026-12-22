import { expect, spyOn } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { deadline } from "./v3-call-fixture"

const test = isolatedTests(import.meta.url)
const tools = [{ type: "function" as const, name: "echo", inputSchema: {} }]
const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
const call = (id: string): any => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "echo", input: {} }] })
const result = (id: string, value: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value } }] })
const history = [
  user("first task"), call("one"), result("one", "line 1\nline 2\nline 3"), answer("first answer"),
  user("second task"), call("two"), result("two", "a long listing"), answer("second answer"), user("query")
]
const pair = [call("pending"), result("pending", "fresh output")]
const withOutputs = (one: string, two = "a long listing") => [
  ...history.slice(0, 2), result("one", one), ...history.slice(3, 6), result("two", two), ...history.slice(7)
]

async function continued(engine: "v2" | "v3", prefix: any[]) {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let previous = "", promptId = 0, request: Promise<Response> | undefined, ready: ReturnType<typeof spyOn> | undefined
  h.handle((message) => {
    if (message.method !== "session/prompt" || previous) return
    previous = message.params.sessionId; promptId = message.id
    const lane = Reflect.get(model, "sessionToolsFiles").get(previous), server = h.client.getIPCServer()!
    request = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "pending", toolName: "echo", args: {}, laneId: lane.filePath, ...(engine === "v3" ? { laneGeneration: lane.generation } : {}) })
    })
    return true
  })
  try {
    await h.client.start()
    if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
    for await (const _ of (await model.doStream({ tools, prompt: history })).stream) {}
    const owner = Reflect.get(model, "pendingTurns").get(previous), server = h.client.getIPCServer()!, original = server.resolveToolResult.bind(server)
    spyOn(server, "resolveToolResult").mockImplementation(value => { original(value); h.processes[0]!.reply(promptId, { stopReason: "end_turn" }) })
    const next = await model.doStream({ tools, prompt: [...prefix, ...pair] })
    for await (const _ of next.stream) {}
    return {
      previous, body: next.request?.body as string, aborted: owner.promptAbort.signal.aborted as boolean,
      answer: await (await deadline(request!)).json() as { status: string },
      sessions: h.processes.flatMap(proc => proc.messages).filter(message => message.method === "session/prompt").map(message => message.params.sessionId as string)
    }
  } finally { ready?.mockRestore(); await h.dispose(); await request?.catch(() => {}) }
}

for (const engine of ["v2", "v3"] as const) {
  for (const [name, prefix] of Object.entries({
    "an older result cleared to a placeholder": withOutputs("[Old tool result content cleared]"),
    "an older result shortened": withOutputs("line 1"),
    "an older result cut with a notice": withOutputs("line 1\n[output truncated, 2 lines omitted]"),
    "several older results cleared at once": withOutputs("[Old tool result content cleared]", "")
  })) test(`${engine} resumes the waiting turn after ${name}`, async () => {
    const run = await continued(engine, prefix)
    expect(run.body).toBe("[tool result resumption]")
    expect(run.sessions).toEqual([run.previous])
    expect(run.aborted).toBe(false)
    expect(run.answer.status).toBe("success")
  })

  for (const [name, prefix] of Object.entries({
    "an edited first message in a shortened history": [user("first task, edited"), ...history.slice(4)],
    "a leading summary that matches nothing": [user("summary of the work so far"), user("query")]
  })) test(`${engine} replays beside a cancelled turn after ${name}`, async () => {
    const run = await continued(engine, prefix)
    expect(run.body).toContain("Earlier tool call: echo")
    expect(run.body).toContain(prefix[0].content[0].text)
    expect(run.sessions).toHaveLength(2)
    expect(run.sessions[1]).not.toBe(run.previous)
    expect(run.aborted).toBe(true)
    expect(run.answer.status).toBe("error")
  })
}
