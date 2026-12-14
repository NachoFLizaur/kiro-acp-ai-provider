import { expect } from "bun:test"
import { existsSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { toolsFilesFor } from "../src/client-tools"
import { isolatedTests } from "./v3-contract-process"
import { deadline } from "./v3-call-fixture"
import { v3Harness, type FakeACPProcess } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

async function recoveredRequest() {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let original = "", replacement: { sessionId: string; id: number; process: FakeACPProcess } | undefined
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve }), cancellations: string[] = []
  h.handle((message, process) => {
    if (message.method === "session/cancel") { cancellations.push(message.params.sessionId); return true }
    if (message.method !== "session/prompt") return
    if (!original) {
      original = message.params.sessionId
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Session lost", data: { errorType: "SessionNotFoundError" } } }) + "\n")
    } else {
      replacement = { sessionId: message.params.sessionId, id: message.id, process }
      enter()
    }
    return true
  })
  try {
    const result = await model.doStream({ tools, prompt })
    await deadline(entered)
    await tick()
    const current = replacement!, path = Reflect.get(h.client, "sessionBridgePaths").get(current.sessionId) as string
    expect(current.sessionId).not.toBe(original)
    expect(h.client.sessionUsable(current.sessionId, "prompt")).toBe(true)
    expect(existsSync(path)).toBe(true)
    expect([...Reflect.get(h.client, "pending").values()].some((request: any) => request.method === "session/prompt" && request.sessionId === current.sessionId)).toBe(true)
    return { h, model, result, current, path, cancellations }
  } catch (error) { await h.dispose(); throw error }
}

async function acknowledge(f: Awaited<ReturnType<typeof recoveredRequest>>) {
  f.current.process.reply(f.current.id, { stopReason: "cancelled" })
  await tick()
  await tick()
  expect(Reflect.get(Reflect.get(f.h.client, "v3Sessions"), "sessions").size).toBe(0)
  expect(Reflect.get(f.h.client, "sessionMcpEntries").size).toBe(0)
  expect(Reflect.get(f.h.client, "pending").size).toBe(0)
  expect(f.h.client.getIPCServer()!.getLaneRouter().getLaneCount()).toBe(0)
  expect(existsSync(f.path)).toBe(false)
  expect(toolsFilesFor(f.h.client).size).toBe(0)
  expect(f.current.process.messages.some(message => message.method === "session/close" && message.params.sessionId === f.current.sessionId)).toBe(true)
}

test("cancelling the original recovered readable cancels and releases its pending replacement", async () => {
  const f = await recoveredRequest()
  try {
    await f.result.stream.cancel("reader left")
    await tick()
    expect(f.cancellations).toContain(f.current.sessionId)
    await acknowledge(f)
  } finally { await f.h.dispose() }
})

test("an unread original stream's byte overflow cancels and releases the gradually streamed replacement", async () => {
  const f = await recoveredRequest()
  try {
    for (let i = 0; i < 40 && !f.cancellations.includes(f.current.sessionId); i++) {
      f.current.process.notify("session/update", { sessionId: f.current.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "x".repeat(1024 * 1024) } } })
      await tick()
    }
    expect(f.cancellations).toContain(f.current.sessionId)
    const budget = Reflect.get(f.model, "outputBudgets").get(f.result.stream)
    expect(budget.peakBytes).toBeGreaterThan(15 * 1024 * 1024)
    expect(budget.peakBytes).toBeLessThanOrEqual(16 * 1024 * 1024)
    expect(budget.peakParts).toBeLessThan(256)
    await acknowledge(f)
    await expect(f.result.stream.getReader().read()).rejects.toThrow("output budget")
  } finally { await f.h.dispose() }
})

test("v2 reports the same session-loss reply without forwarding a replacement stream", async () => {
  const h = v3Harness({ engine: "v2" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  h.handle((message, process) => {
    if (message.method !== "session/prompt") return
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Session lost", data: { errorType: "SessionNotFoundError" } } }) + "\n")
    return true
  })
  try {
    const parts: any[] = []
    for await (const part of (await model.doStream({ prompt })).stream) parts.push(part)
    expect(parts.filter(part => part.type === "error")).toHaveLength(1)
    expect(h.processes.flatMap(process => process.messages).filter(message => message.method === "session/prompt")).toHaveLength(1)
    expect(Reflect.get(h.client, "pending").size).toBe(0)
  } finally { await h.dispose() }
})

test("v2 reader abandonment still cancels its own pending prompt", async () => {
  const h = v3Harness({ engine: "v2" }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let pending: { sessionId: string; id: number } | undefined
  const cancellations: string[] = []
  h.handle((message, process) => {
    if (message.method === "session/prompt") { pending = { sessionId: message.params.sessionId, id: message.id }; return true }
    if (message.method === "session/cancel") { cancellations.push(message.params.sessionId); process.reply(pending!.id, { stopReason: "cancelled" }); return true }
  })
  try {
    const result = await model.doStream({ prompt })
    await result.stream.cancel("reader left")
    await tick()
    expect(cancellations).toEqual([pending!.sessionId])
    expect(Reflect.get(h.client, "pending").size).toBe(0)
  } finally { await h.dispose() }
})
