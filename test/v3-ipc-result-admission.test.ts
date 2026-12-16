import { expect, spyOn, test } from "bun:test"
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
