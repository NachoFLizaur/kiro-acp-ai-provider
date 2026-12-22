import { expect, spyOn, test } from "bun:test"
import { connect, type Socket } from "node:net"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const outputs = {
  good: { type: "text", value: "GOOD OUTPUT" },
  bad: { type: "error-text", value: "BAD OUTPUT" },
  image: { type: "content", value: [{ type: "text", text: "IMAGE TEXT" }, PNG] },
}
const history = [user("task"), calls("good", "bad", "image"), results(outputs)]

for (const engine of ["v2", "v3"] as const) test(`${engine} siblings of an image result reach the bridge with their own status`, async () => {
  const h = await heldCallsFixture(engine, ["good", "bad", "image"])
  try {
    const first = await h.send([user("task")])
    expect(first.parts.filter(part => part.type === "tool-call")).toHaveLength(3)
    const { parts } = await h.send(history)
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(await h.responses.get("good")).toEqual({ status: "success", result: "GOOD OUTPUT" })
    expect(await h.responses.get("bad")).toEqual({ status: "error", error: "BAD OUTPUT" })
    expect(await h.responses.get("image")).toEqual({ status: "success", result: "IMAGE TEXT" })
    expect(h.cancelled).toEqual([])
    const replay = await h.send([...history, { role: "assistant", content: [{ type: "text", text: "done" }] }, user("again")], {
      headers: { "x-session-reset": "true" }
    })
    expect(replay.body).toContain("GOOD OUTPUT")
    expect(replay.body).toContain("BAD OUTPUT")
    expect(replay.body).not.toContain("Tool execution was cancelled")
  } finally { await h.dispose() }
})

for (const engine of ["v2", "v3"] as const) for (const source of ["request", "host"]) {
  test(`${engine} a ${source} cancellation while image results are being written stops the wait and sends no follow-up`, async () => {
    const h = await heldCallsFixture(engine, ["good", "image"]), abort = new AbortController()
    let written: ReturnType<typeof spyOn> | undefined
    try {
      await h.send([user("task")])
      let waiting!: () => void
      const started = new Promise<void>(resolve => { waiting = resolve })
      written = spyOn(h.client.getIPCServer()!, "resultWritten" as any)
        .mockImplementation(() => { waiting(); return new Promise(() => {}) })
      const pending = h.send([user("task"), calls("good", "image"), results({ good: outputs.good, image: outputs.image })], {
        abortSignal: abort.signal
      })
      await started
      if (source === "request") abort.abort()
      else expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
      expect((await deadline(pending)).parts.map(part => part.type)).toEqual(["error"])
      expect(h.prompts).toHaveLength(1)
      expect(Reflect.get(h.model, "pendingTurns").size).toBe(0)
    } finally { written?.mockRestore(); await h.dispose() }
  })
}

test("results submitted by an already cancelled request never reach the bridge", async () => {
  const h = await heldCallsFixture("v2", ["good", "image"]), abort = new AbortController()
  try {
    await h.send([user("task")])
    abort.abort()
    const { parts } = await h.send([user("task"), calls("good", "image"), results({ good: outputs.good, image: outputs.image })], {
      abortSignal: abort.signal
    })
    expect(parts.map(part => part.type)).toEqual(["error"])
    expect((await h.responses.get("good")).code).toBe("TOOL_CANCELLED")
    expect(h.cancelled.sort()).toEqual(["good", "image"])
  } finally { await h.dispose() }
})

const rawCall = (h: Awaited<ReturnType<typeof heldCallsFixture>>, callId: string) => {
  const ipc = h.client.getIPCServer()!, body = h.body(callId), socket = connect(ipc.getPort()!, "127.0.0.1")
  socket.on("error", () => {})
  socket.pause()
  socket.write(`POST /tool/pending HTTP/1.1\r\nHost: bridge\r\nAuthorization: Bearer ${ipc.getSecret()}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
  return socket
}

for (const ending of ["closes", "stalls"]) test(`an image follow-up is still sent when a bridge connection ${ending} during delivery`, async () => {
  const h = await heldCallsFixture("v3", ["good", "image"], { requests: false })
  let socket: Socket | undefined
  try {
    const first = h.send([user("task")])
    while (!h.prompts.length) await Bun.sleep(1)
    void h.hold("image")
    socket = rawCall(h, "good")
    expect((await first).parts.filter(part => part.type === "tool-call")).toHaveLength(2)
    const second = h.send([user("task"), calls("good", "image"),
      results({ good: { type: "text", value: `GOOD OUTPUT ${"\u0001".repeat(1024 * 1024)}` }, image: outputs.image })])
    while (h.client.getIPCServer()!.hasPendingCall("good")) await Bun.sleep(1)
    if (ending === "closes") socket.destroy()
    expect((await deadline(second, 4000)).parts.some(part => part.type === "error")).toBe(false)
    const text = h.prompts[1].prompt[0].text
    expect(text.includes("GOOD OUTPUT")).toBe(ending === "stalls")
    expect(text.includes("Tool execution was cancelled")).toBe(ending === "closes")
    expect(text.includes("IMAGE TEXT")).toBe(true)
  } finally { socket?.destroy(); await h.dispose() }
})

test("a result delivered earlier in the turn is not repeated as cancelled", async () => {
  const h = await heldCallsFixture("v3", ["good", "image"])
  try {
    await h.send([user("task")])
    h.client.getIPCServer()!.resolveToolResult({ callId: "good", result: "GOOD OUTPUT" })
    await h.send([user("task"), calls("good", "image"), results({ good: outputs.good, image: outputs.image })])
    expect(h.prompts[1].prompt[0].text).toContain("GOOD OUTPUT")
    expect(h.prompts[1].prompt[0].text).not.toContain("Tool execution was cancelled")
  } finally { await h.dispose() }
})

test("a session lost during delivery is replaced with the results and their images", async () => {
  const h = await heldCallsFixture("v3", ["image"])
  let resolving: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    const ipc = h.client.getIPCServer()!, resolve = ipc.resolveToolResult.bind(ipc)
    resolving = spyOn(ipc, "resolveToolResult").mockImplementation(request => {
      resolve(request)
      Reflect.get(h.client, "invalidateSession").call(h.client, h.prompts[0].sessionId, "foreign-permission")
    })
    const { parts } = await h.send([user("task"), calls("image"), results({ image: outputs.image })])
    expect(parts.some(part => part.type === "error")).toBe(false)
    expect(h.prompts[1].sessionId).not.toBe(h.prompts[0].sessionId)
    expect(h.prompts[1].prompt[0].text).toContain("IMAGE TEXT")
    expect(h.prompts[1].prompt).toContainEqual({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" })
  } finally { resolving?.mockRestore(); await h.dispose() }
})
