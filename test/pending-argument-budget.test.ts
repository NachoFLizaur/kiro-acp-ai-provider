import { expect, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"
import { isolatedTests } from "./v3-contract-process"
import { deadline } from "./v3-call-fixture"
import { LaneRouter } from "../src/lane-router"

const test = isolatedTests(import.meta.url, 30_000)
const within = <T>(work: Promise<T>, what: string) => {
  let timer: ReturnType<typeof setTimeout>
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Waited too long for ${what}`)), 10_000) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}
const prompt = [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]
const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]

test("pending arguments are bounded before unannounced IPC calls reach a paused v3 reader", async () => {
  const h = v3Harness(), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let session = "", reader: ReadableStreamDefaultReader<any> | undefined
  const requests: Promise<Response>[] = []
  h.handle(message => { if (message.method === "session/prompt") { session = message.params.sessionId; return true } })
  try {
    reader = (await model.doStream({ prompt, tools })).stream.getReader()
    const server = h.client.getIPCServer()!, router = server.getLaneRouter()
    const entry = Reflect.get(h.client, "sessionMcpEntries").get(session)[0]
    const laneId = entry.args[entry.args.indexOf("--tools") + 1], laneGeneration = JSON.parse(readFileSync(laneId, "utf8")).laneGeneration
    const post = (id: string, bytes: number) => fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: id, toolName: "echo", args: { text: "x".repeat(bytes) }, laneId, laneGeneration }),
    })
    requests.push(post("small", 10))
    while ((await deadline(reader.read(), 4000)).value?.type !== "tool-call") {}
    for (let i = 0; i < 7; i++) {
      requests.push(post(`large-${i}`, 8 * 1024 * 1024))
      for (let attempt = 0; !server.hasPendingCall(`large-${i}`) && attempt < 100; attempt++) await Bun.sleep(5)
      expect(server.hasPendingCall(`large-${i}`)).toBe(true)
    }
    let response: Response | undefined
    const excess = post("excess", 8 * 1024 * 1024).then(value => { response = value; return value })
    requests.push(excess)
    for (let i = 0; !response && !server.hasPendingCall("excess") && i < 100; i++) await Bun.sleep(5)
    expect(server.hasPendingCall("excess")).toBe(false)
    const refused = await deadline(excess, 2000)
    expect(refused.status).toBe(503)
    expect((await refused.json() as any).code).toBe("PENDING_ARGUMENT_LIMIT")
    expect(server.getPendingCount()).toBe(8)
    const lane = Reflect.get(router, "lanes").get(session)
    expect(lane.calls.size).toBe(8)
    server.cancelLane(laneId, laneGeneration)
    await Promise.all(requests)
    expect(server.getPendingCount()).toBe(0)
    expect(lane.calls.size).toBe(0)
    expect(Reflect.get(router, "admittedCalls").size).toBe(0)
    expect(router.getLaneCount()).toBe(0)
    expect(Reflect.get(router, "argumentBytes").size).toBe(0)
    expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  } finally { await reader?.cancel().catch(() => {}); await h.dispose(); await Promise.allSettled(requests) }
})

for (const engine of ["v2", "v3"] as const) test(`${engine} accepts several bridge-sized arguments in one pending lane`, async () => {
  const h = v3Harness({ engine }), model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let ready: ReturnType<typeof spyOn> | undefined, session = ""
  const requests: Promise<Response>[] = []
  h.handle(message => { if (message.method === "session/prompt") { session = message.params.sessionId; return true } })
  try {
    await h.client.start()
    if (engine === "v2") ready = spyOn(h.client, "waitForSessionTools").mockResolvedValue(true)
    const result = await model.doStream({ prompt, tools }), server = h.client.getIPCServer()!
    const entry = Reflect.get(h.client, "sessionMcpEntries").get(session)[0]
    const laneId = entry.args[entry.args.indexOf("--tools") + 1], laneGeneration = JSON.parse(readFileSync(laneId, "utf8")).laneGeneration
    const sizes = [10 * 1024 * 1024 - 1024, 10 * 1024 * 1024 - 1024, 10 * 1024 * 1024 - 1024, 5_000_000, 600_000]
    const emitted: string[] = []
    const router = server.getLaneRouter(), route = router.route.bind(router), admitted: Parameters<typeof route>[0][] = []
    // A step ends when no further call arrives for a moment, so route the calls together once all of them are admitted.
    spyOn(router, "route").mockImplementation(call => { if (admitted.push(call) === sizes.length) for (const held of admitted) route(held) })
    const read = (async () => { for await (const part of result.stream) if (part.type === "tool-call") emitted.push(part.toolCallId) })()
    for (const [index, size] of sizes.entries()) requests.push(fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: `call-${index}`, toolName: "echo", args: { text: "x".repeat(size) }, laneId, ...(laneGeneration ? { laneGeneration } : {}) }),
    }))
    const unrouted = requests.map(async (request, index) => {
      const response = await request
      if (admitted.length < sizes.length) throw new Error(`call-${index} got ${response.status} before all calls were admitted: ${await response.text()}`)
      await read
    })
    await within(Promise.race([read, ...unrouted]), "the step with every call")
    expect(server.getPendingCount()).toBe(sizes.length)
    expect(emitted.toSorted()).toEqual(sizes.map((_, index) => `call-${index}`).toSorted())
    for (const index of sizes.keys()) server.resolveToolResult({ callId: `call-${index}`, result: "ok" })
    expect((await within(Promise.all(requests), "the results")).map(response => response.status)).toEqual(sizes.map(() => 200))
    expect(server.getPendingCount()).toBe(0)
    expect(Reflect.get(server.getLaneRouter(), "pendingArgumentBytes")).toBe(0)
  } finally {
    ready?.mockRestore()
    await within(h.dispose(), "the client to stop")
    await within(Promise.allSettled(requests), "the requests to end")
  }
})

test("buffered admission is charged once and withdrawal restores exactly its argument capacity", () => {
  const cancelled: string[] = [], router = new LaneRouter(call => { cancelled.push(call.callId) })
  const args = { text: "x".repeat(10 * 1024 * 1024 - 1024) }
  const calls = Array.from({ length: 7 }, (_, i) => ({ callId: `call-${i}`, toolName: "echo", args, laneId: "lane", laneGeneration: "turn" }))
  for (const call of calls.slice(0, 6)) router.route(call)
  expect(router.getBufferedCallCount()).toBe(6)
  const charged = 6 * Buffer.byteLength(JSON.stringify(args))
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charged)
  router.register("session", () => {}, "lane", "turn")
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charged)
  router.route(calls[6]!)
  expect(cancelled).toEqual(["call-6"])
  router.withdraw("call-0")
  expect(calls[0]!.args).toBe(args)
  router.route({ ...calls[6]!, callId: "replacement" })
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charged)
  router.unregister("session")
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charged)
  router.cancel("lane", "turn")
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  expect(Reflect.get(router, "admittedCalls").size).toBe(0)
})

test("generations cannot split the lane budget and independent lanes share a finite server allowance", () => {
  const router = new LaneRouter(), args = { text: "x".repeat(8 * 1024 * 1024) }
  for (let lane = 0; lane < 4; lane++) for (let i = 0; i < 7; i++) {
    expect(router.admit({ callId: `${lane}-${i}`, toolName: "echo", args, laneId: `lane-${lane}`, laneGeneration: `${i}` })).toBe(true)
  }
  expect(router.admit({ callId: "split", toolName: "echo", args, laneId: "lane-0", laneGeneration: "new" })).toBe(false)
  for (let i = 0; i < 3; i++) expect(router.admit({ callId: `extra-${i}`, toolName: "echo", args, laneId: "extra" })).toBe(true)
  expect(router.admit({ callId: "global-overflow", toolName: "echo", args, laneId: "extra" })).toBe(false)
  router.clear()
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
})

test("pending identity fields cannot hide oversized bodies outside the argument budget", () => {
  for (const [field, limit] of [["callId", 1024], ["toolName", 1024], ["laneId", 4096], ["laneGeneration", 1024]] as const) {
    const router = new LaneRouter()
    const call = { callId: "edge", toolName: "echo", args: {}, laneId: "lane", laneGeneration: "turn", [field]: "x".repeat(limit) }
    expect(router.admit(call)).toBe(true)
    expect(router.admit({ ...call, callId: "over", [field]: "x".repeat(limit + 1) })).toBe(false)
    router.clear()
  }
})

test("non-string identity fields and reused call ids are refused without a charge", () => {
  const router = new LaneRouter(), base = { callId: "id", toolName: "echo", args: { a: 1 }, laneId: "lane", laneGeneration: "turn" }
  for (const [field, value] of [["callId", 42], ["toolName", { name: "echo" }], ["laneId", ["lane"]], ["laneGeneration", 7]] as const) {
    expect(router.admit({ ...base, [field]: value } as any)).toBe(false)
    expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  }
  const first = { ...base }
  expect(router.admit(first)).toBe(true)
  expect(router.admit(first)).toBe(true)
  const charged = Reflect.get(router, "pendingArgumentBytes")
  expect(router.admit({ ...base, args: { b: "x".repeat(1024) } })).toBe(false)
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charged)
  router.clear()
})

test("an unattributed call with no lane left after buffering is refused and releases its charge", async () => {
  const cancelled: string[] = [], router = new LaneRouter(call => { cancelled.push(call.callId) })
  router.route({ callId: "orphan", toolName: "echo", args: { text: "x".repeat(4096) } })
  expect(Reflect.get(router, "pendingArgumentBytes")).toBeGreaterThan(0)
  await Bun.sleep(2_200)
  expect(cancelled).toEqual(["orphan"])
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  router.clear()
}, 10_000)

test("settlement releases admission without requiring a transport-side withdrawal", () => {
  const router = new LaneRouter(), call = { callId: "call", toolName: "echo", args: { text: "x".repeat(600_000) }, laneId: "lane" }
  router.register("session", () => {}, "lane")
  router.route(call)
  router.settle("call", () => {})
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  expect(call.args.text).toHaveLength(600_000)
  router.clear()
})

test("failed settlement preserves its charge and successful settlement preserves a replacement admission", () => {
  const router = new LaneRouter(), call = { callId: "call", toolName: "echo", args: { text: "first" }, laneId: "lane" }
  router.register("session", () => {}, "lane")
  router.route(call)
  const charge = Reflect.get(router, "pendingArgumentBytes")
  expect(() => router.settle("call", () => { throw new Error("transport failed") })).toThrow("transport failed")
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(charge)
  const replacement = { ...call, args: { text: "replacement" } }
  router.settle("call", () => { router.withdraw("call"); router.route(replacement) })
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(Buffer.byteLength(JSON.stringify(replacement.args)))
  expect(replacement.args.text).toBe("replacement")
  router.clear()
})

test("retirement releases dispatched calls internally without reporting them as buffered rejections", () => {
  const reported: string[] = [], retired: string[] = [], router = new LaneRouter(call => { reported.push(call.callId) }, undefined, undefined, call => { retired.push(call.callId) })
  const dispatched = { callId: "dispatched", toolName: "echo", args: { text: "x" }, laneId: "lane" }
  router.register("session", () => {}, "lane")
  router.route(dispatched)
  router.unregister("session")
  router.route({ callId: "buffered", toolName: "echo", args: {}, laneId: "lane" })
  router.cancel("lane")
  expect(reported).toEqual(["buffered"])
  expect(retired).toEqual(["dispatched"])
  expect(dispatched.args).toEqual({ text: "x" })
  expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
  router.clear()
})
