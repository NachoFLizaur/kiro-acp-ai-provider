import { expect, spyOn, test } from "bun:test"
import { connect } from "node:net"
import { createIPCServer } from "../src/ipc-server"

test("an error result from an unusable owner returns fixed text without host output", async () => {
  let allowed = true
  const server = createIPCServer({ canDeliverResult: () => allowed } as any)
  await server.start()
  server.getLaneRouter().register("session", call => {
    allowed = false
    server.resolveToolResult({ callId: call.callId, result: "HOST_SECRET", isError: true,
      content: [{ type: "text", text: "HOST_SECRET" }, { type: "image", data: "SECRET_IMAGE", mimeType: "image/png" }],
    })
  }, "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", args: {}, laneId: "lane", laneGeneration: "turn" }),
    })
    expect(await response.json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(server.hasRetiredCall("call")).toBe(true)
  } finally { await server.stop() }
})

for (const endpoint of ["public", "http"]) for (const isError of [false, true]) for (const timing of ["before", "after-resolution"]) {
  test(`one IPC hook protects ${endpoint} ${isError ? "error" : "success"} results ${timing}`, async () => {
    let allowed = true, admitted!: () => void
    const admission = new Promise<void>(resolve => { admitted = resolve })
    const cancelled: string[] = []
    const server = createIPCServer({ canDeliverResult: () => allowed, onToolCallCancelled: id => cancelled.push(id) })
    await server.start()
    server.getLaneRouter().register("session", () => admitted(), "lane", "turn")
    const post = (route: string, body: unknown) =>
      fetch(`http://127.0.0.1:${server.getPort()}${route}`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify(body) })
    const held = post("/tool/pending", { callId: "call", toolName: "echo", laneId: "lane", laneGeneration: "turn" })
    let settling: ReturnType<typeof spyOn> | undefined
    try {
      await admission
      if (timing === "before") allowed = false
      else {
        const original = server.resolveToolResult.bind(server)
        settling = spyOn(server, "resolveToolResult").mockImplementation(result => { original(result); allowed = false })
      }
      const result = { callId: "call", result: "HOST_SECRET", isError, content: [{ type: "text" as const, text: "HOST_SECRET" }] }
      if (endpoint === "public") server.resolveToolResult(result)
      else expect((await post("/tool/result", result)).status).toBe(200)
      expect(await (await held).json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
      expect(server.hasRetiredCall("call")).toBe(true)
      expect(cancelled).toEqual(["call"])
    } finally { settling?.mockRestore(); await server.stop(); await held.catch(() => {}) }
  })
}

test("admission refusal never invokes a host handler and signals cancellation before execution", async () => {
  const seen: string[] = []
  let calls = 0
  const server = createIPCServer({ canDeliverResult: () => false, onToolCallCancelled: id => seen.push(id) })
  await server.start()
  server.getLaneRouter().register("session", () => { calls++ }, "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "refused", toolName: "echo", laneId: "lane", laneGeneration: "turn" }),
    })
    expect(await response.json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(calls).toBe(0)
    expect(seen).toEqual(["refused"])
    expect(server.getPendingCount()).toBe(0)
  } finally { await server.stop() }
})

for (const failAt of [1, 2, 3]) test(`an admission-hook exception refuses at boundary ${failAt}`, async () => {
  let checks = 0
  const server = createIPCServer({ canDeliverResult: () => { if (++checks === failAt) throw new Error("HOOK_SECRET"); return true } })
  await server.start()
  server.getLaneRouter().register("session", call => server.resolveToolResult({ callId: call.callId, result: "HOST_SECRET", isError: true }), "lane", "turn")
  try {
    const response = await fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "guarded", toolName: "echo", laneId: "lane", laneGeneration: "turn" }),
    })
    expect(await response.json()).toEqual({ status: "error", code: "TOOL_CANCELLED", error: "Tool execution was cancelled" })
    expect(server.hasRetiredCall("guarded")).toBe(true)
  } finally { await server.stop() }
})

for (const reason of ["mcp-cancelled", "bridge-closed"]) test(`a ${reason} marker reports a call that has not arrived yet, but not one whose result was delivered`, async () => {
  const cancelled: string[] = [], server = createIPCServer({ canDeliverResult: () => true, onToolCallCancelled: id => { cancelled.push(id) } })
  await server.start()
  server.getLaneRouter().register("session", call => server.resolveToolResult({ callId: call.callId, result: "done" }), "lane", "turn")
  const post = async (route: string, callId: string) => (await fetch(`http://127.0.0.1:${server.getPort()}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` },
    body: JSON.stringify({ callId, toolName: "echo", args: {}, reason, laneId: "lane", laneGeneration: "turn" })
  })).json()
  try {
    expect(await post("/tool/pending", "finished")).toEqual({ status: "success", result: "done" })
    await post("/tool/cancel", "finished")
    expect(cancelled).toEqual([])
    await post("/tool/cancel", "early")
    expect(cancelled).toEqual(["early"])
    expect(await post("/tool/pending", "early")).toMatchObject({ code: "TOOL_CANCELLED" })
    for (let i = 0; i < 1000; i++) await post("/tool/pending", `later-${i}`)
    expect(Reflect.get(server, "completedCallIds").size).toBe(1000)
  } finally { await server.stop() }
})

test("a marker still reports a call whose connection died while its result was written", async () => {
  const cancelled: string[] = [], server = createIPCServer({ canDeliverResult: () => true, onToolCallCancelled: id => { cancelled.push(id) } })
  await server.start()
  const body = JSON.stringify({ callId: "cut", toolName: "echo", args: {}, laneId: "lane", laneGeneration: "turn" })
  const socket = connect(server.getPort()!, "127.0.0.1"), authorization = `Bearer ${server.getSecret()}`
  let written: Promise<boolean> | undefined
  const arrived = new Promise<void>(resolve => server.getLaneRouter().register("session", () => resolve(), "lane", "turn"))
  try {
    // Nobody reads the answer, so most of it stays unsent until the connection dies.
    socket.pause()
    socket.write(`POST /tool/pending HTTP/1.1\r\nHost: localhost\r\nAuthorization: ${authorization}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    await arrived
    written = server.resultWritten!("cut")
    server.resolveToolResult({ callId: "cut", result: "", content: [{ type: "image", mimeType: "image/png", data: "A".repeat(4_000_000) }] })
    await new Promise<void>(resolve => setImmediate(resolve))
    socket.destroy()
    expect(await written).toBe(false)
    await fetch(`http://127.0.0.1:${server.getPort()}/tool/cancel`, { method: "POST", headers: { authorization },
      body: JSON.stringify({ callId: "cut", reason: "bridge-closed", laneId: "lane", laneGeneration: "turn" }) })
    expect(cancelled).toEqual(["cut"])
  } finally { socket.destroy(); await server.stop() }
})

test("a large result counts as written only once its slow reader takes it, and the connection stays usable", async () => {
  const server = createIPCServer({ canDeliverResult: () => true })
  await server.start()
  server.getLaneRouter().register("session", () => {}, "lane", "turn")
  const socket = connect(server.getPort()!, "127.0.0.1"), written: Record<string, boolean> = {}
  let received = 0
  const answer = async (callId: string, data: string) => {
    const body = JSON.stringify({ callId, toolName: "echo", args: {}, laneId: "lane", laneGeneration: "turn" })
    socket.write(`POST /tool/pending HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${server.getSecret()}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    while (!server.hasPendingCall(callId)) await Bun.sleep(1)
    void server.resultWritten!(callId).then(ok => { written[callId] = ok })
    server.resolveToolResult({ callId, result: "", content: [{ type: "image", mimeType: "image/png", data }] })
  }
  try {
    socket.pause()
    await answer("large", "A".repeat(16_000_000))
    await Bun.sleep(50)
    expect(written).toEqual({})
    socket.on("data", chunk => { received += chunk.length })
    socket.resume()
    while (received < 16_000_000 || !("large" in written)) await Bun.sleep(1)
    await answer("small", "A")
    while (!("small" in written)) await Bun.sleep(1)
    expect(written).toEqual({ large: true, small: true })
  } finally { socket.destroy(); await server.stop() }
})
