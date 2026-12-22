import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function harness(options: Parameters<typeof v3Harness>[0] = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}

const chunk = (sessionId: string, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const update = (sessionId: string, value: object) => ({ method: "session/update", params: { sessionId, update: value } })
const backlog = (sessionId: string) => Array.from({ length: 100 }, () => chunk(sessionId, "."))

// One write keeps the later frames queued in the reader when the exit arrives.
function writeAndExit(p: any, frames: object[]) {
  p.stdout.write(frames.map(frame => JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n").join(""))
  p.exit(1)
}

test("frames written before the process exits still reach the prompt and settle it", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    writeAndExit(p, [...Array.from({ length: 200 }, (_, i) => chunk(m.params.sessionId, `${i},`)),
      { id: m.id, result: { stopReason: "end_turn" } }])
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  let text = ""
  const result = await deadline(h.client.prompt({ sessionId, prompt: [], onUpdate: (update: any) => { text += update.content.text } }))
  expect(result.stopReason).toBe("end_turn")
  expect(text).toBe(Array.from({ length: 200 }, (_, i) => `${i},`).join(""))
  expect(h.client.isRunning()).toBe(false)
  await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("not running")
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
})

test("a completed answer is delivered once although the process exited behind it", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    writeAndExit(p, [...backlog(m.params.sessionId), chunk(m.params.sessionId, "end"), { id: m.id, result: { stopReason: "end_turn" } }])
    return true
  })
  const model = new KiroACPLanguageModel("model", { client: h.client, contextWindow: 10000, stall: { afterMs: 0 } })
  const parts: any[] = []
  const { stream } = await model.doStream({ prompt: [{ role: "user", content: [{ type: "text", text: "Hello" }] }] })
  for await (const part of stream) parts.push(part)
  expect(parts.filter(part => part.type === "error")).toEqual([])
  expect(parts.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe(".".repeat(100) + "end")
  expect(h.processes.flatMap(p => p.messages).filter(m => m.method === "session/prompt")).toHaveLength(1)
})

test("a permission request read after the exit is never approved", async () => {
  const onPermission = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "allow_once" } }))
  const h = harness({ onPermission })
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("drain")
  await Bun.write(path, JSON.stringify({ tools: [], cwd: h.cwd }))
  const { sessionId } = await h.client.createSessionWithToolsPath(path)
  const serverName = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
  const child = h.processes[0]!, request = (id: number) => ({ id, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "call" }, _meta: { kiro: { mcpTool: { identity: { serverName } } } },
    options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
  } })
  child.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...request(900) }) + "\n")
  expect(child.messages.at(-1).result.outcome).toEqual({ outcome: "selected", optionId: "allow_once" })
  const sent = child.messages.length
  const drained = new Promise<void>(resolve => Reflect.get(h.client, "readline").once("close", () => resolve()))
  writeAndExit(child, [...backlog(sessionId), request(901)])
  await deadline(drained)
  expect(onPermission).toHaveBeenCalledTimes(1)
  expect(child.messages.slice(sent)).toEqual([])
  expect(h.client.sessionUsable(sessionId, "tool")).toBe(false)
  expect(h.client.sessionUsable(sessionId, "approve")).toBe(false)
})

test("a closed session stays closed for frames read after the exit", async () => {
  const h = harness()
  await h.client.start()
  const { sessionId } = await h.client.createSession(), updates: any[] = []
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    writeAndExit(p, [...backlog(sessionId), update(sessionId, { sessionUpdate: "current_mode_update", currentModeId: "vibe" }),
      chunk(sessionId, "foreign"), { id: m.id, result: { stopReason: "end_turn" } }])
    return true
  })
  await expect(deadline(h.client.prompt({ sessionId, prompt: [], onUpdate: update => { updates.push(update) } }))).rejects.toThrow("agent mode changed")
  expect(updates.map(update => update.content.text).join("")).toBe(".".repeat(100))
})

/** Collects the waits of one second; the test decides when each of them ends. */
function heldSeconds() {
  const original = globalThis.setTimeout, waits: Array<() => void> = []
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: any, ms = 0, ...rest: any[]) =>
    ms === 1_000 ? (waits.push(run), original(() => {}, 0)) : original(run, ms, ...rest)) as any)
  cleanups.push(() => spy.mockRestore())
  return waits
}
const tick = () => new Promise<void>(resolve => { setImmediate(resolve) })

test("an open pipe after the exit is read to its end before it is closed", async () => {
  const h = harness({ engine: "v2" })
  let id = -1
  h.handle(m => m.method === "session/prompt" && (id = m.id, true))
  await h.client.start()
  const { sessionId } = await h.client.createSession(), p = h.processes[0]!, waits = heldSeconds()
  let count = 0
  const prompt = h.client.prompt({ sessionId, prompt: [], onUpdate() { count++ } })
  // The first write makes the reader pause; the others and the reply wait in the pipe behind it.
  p.stdout.write(Array.from({ length: 500 }, () => JSON.stringify({ jsonrpc: "2.0", ...chunk(sessionId, ".") }) + "\n").join(""))
  for (let i = 0; i < 500; i++) p.notify("session/update", chunk(sessionId, ".").params)
  p.reply(id, { stopReason: "end_turn" })
  p.emit("exit", 1, null)
  while (!count) await tick()
  expect(count).toBeLessThan(500)
  waits.shift()!()
  expect((await deadline(prompt)).stopReason).toBe("end_turn")
  expect(count).toBe(1_000)
  while (!p.stdout.destroyed) { waits.shift()?.(); await tick() }
  p.emit("close", 1, null)
})

test("a child that keeps writing to the pipe delays the end of the open requests by ten rounds at most", async () => {
  const h = harness({ engine: "v2" })
  h.handle(m => m.method === "session/prompt")
  await h.client.start()
  const { sessionId } = await h.client.createSession(), p = h.processes[0]!, waits = heldSeconds()
  const failure = h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  p.emit("exit", 1, null)
  let rounds = 0
  while (!p.stdout.destroyed) {
    p.stdout.write("noise\n")
    await tick()
    if (waits.length) { rounds++; waits.shift()!() }
    await tick()
  }
  expect(rounds).toBe(10)
  expect((await deadline(failure)).message).toContain("Process exited")
  p.emit("close", 1, null)
})
