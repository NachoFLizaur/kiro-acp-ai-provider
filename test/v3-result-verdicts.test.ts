import { expect, spyOn, test } from "bun:test"
import { connect, type Socket } from "node:net"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"
import { tick } from "./unread-calls-fixture"

type Fixture = Awaited<ReturnType<typeof heldCallsFixture>>
const picture = (text: string, data = PNG.data) => ({ type: "content", value: [{ type: "text", text }, { ...PNG, data }] })
const sent = (h: Fixture) => JSON.stringify(h.prompts.slice(1))
const images = (h: Fixture) => h.prompts.at(-1).prompt.filter((block: any) => block.type === "image").map((block: any) => block.data)
const media = (data: string) => ({ role: "user", content: [
  { type: "text", text: "Attached media from tool result:" }, { type: "file", data, mediaType: "image/png" }
] })

/** Run `act` for one call in the moment its host result is handed to the bridge. */
function onResolve(h: Fixture, act: (callId: string, resolve: () => void) => void) {
  const ipc = h.client.getIPCServer()!, resolve = ipc.resolveToolResult.bind(ipc)
  return spyOn(ipc, "resolveToolResult").mockImplementation(request => act(request.callId, () => resolve(request)))
}

test("a late result still reaches the model when its bridge connection closes during the write", async () => {
  const h = await heldCallsFixture("v3", ["one"], { requests: false })
  let socket: Socket | undefined
  try {
    const opening = h.send([user("task")])
    while (!h.prompts.length) await Bun.sleep(1)
    const ipc = h.client.getIPCServer()!, body = h.body("one")
    socket = connect(ipc.getPort()!, "127.0.0.1")
    socket.on("error", () => {}); socket.pause()
    socket.write(`POST /tool/pending HTTP/1.1\r\nHost: bridge\r\nAuthorization: Bearer ${ipc.getSecret()}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
    await deadline(opening, 4000)
    h.settle(); await tick()
    const written = ipc.resultWritten!("one")
    const second = h.send([user("task"), calls("one"), results({ one: { type: "text", value: `HOST OUTPUT ${"x".repeat(32 * 1024 * 1024)}` } })])
    while (ipc.hasPendingCall("one")) await Bun.sleep(1)
    socket.destroy()
    expect(await deadline(written)).toBe(false)
    expect((await deadline(second, 4000)).body).toContain("HOST OUTPUT")
    expect(h.cancelled).toEqual([])
  } finally { socket?.destroy(); await h.dispose() }
})

for (const sibling of [false, true]) test(`a late result refused by the bridge never reaches the model, with a good sibling=${sibling}`, async () => {
  const ids = sibling ? ["refused", "good"] : ["refused"], h = await heldCallsFixture("v3", ids)
  let resolving: ReturnType<typeof spyOn> | undefined
  try {
    await h.send([user("task")])
    h.settle(); await tick()
    resolving = onResolve(h, (id, resolve) => { resolve(); if (id === "refused") h.client.getIPCServer()!.retireCall(id) })
    await h.send([user("task"), calls(...ids), results({ refused: picture("REFUSED TEXT", "cmVmdXNlZA=="), ...(sibling ? { good: picture("GOOD TEXT") } : {}) })])
    expect((await h.responses.get("refused")).code).toBe("TOOL_CANCELLED")
    expect(sent(h)).not.toContain("REFUSED TEXT")
    expect(images(h)).toEqual(sibling ? [PNG.data] : [])
    expect(sent(h).includes("GOOD TEXT")).toBe(sibling)
  } finally { resolving?.mockRestore(); await h.dispose() }
})

test("results of a turn the host cancelled never reach the model", async () => {
  const h = await heldCallsFixture("v3", ["one"])
  try {
    await h.send([user("task")])
    h.settle(); await tick()
    expect(h.turns.cancel({ sessionId: "host" })).toBe(true)
    await h.send([user("task"), calls("one"), results({ one: picture("LATE TEXT") })])
    await h.send([user("task"), calls("one"), results({ one: picture("LATE TEXT") }), user("next")])
    expect(sent(h)).toContain("next")
    expect(sent(h)).not.toContain("LATE TEXT")
    expect(sent(h)).not.toContain(PNG.data)
  } finally { await h.dispose() }
})

for (const lost of [false, true]) for (const shared of [false, true])
  test(`an image hand-over leaves out a call cancelled during delivery, session lost afterwards=${lost}, shared media=${shared}`, async () => {
    const h = await heldCallsFixture("v3", ["refused", "good"])
    let resolving: ReturnType<typeof spyOn> | undefined
    try {
      await h.send([user("task")])
      const previous = h.prompts[0].sessionId, cancelReply = (process: any) => process.reply(
        h.processes[0]!.messages.findLast(message => message.method === "session/prompt").id, { stopReason: "cancelled" })
      h.onCancel(process => lost
        ? process.notify("session/update", { sessionId: previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
        : cancelReply(process))
      resolving = onResolve(h, (id, resolve) => { if (id === "refused") h.client.getIPCServer()!.cancelToolCall(id); resolve() })
      const attached = { type: "text", value: "Media attached in the following user message." }
      const output = shared
        ? [results({ refused: { type: "text", value: "REFUSED TEXT" }, good: attached }), media("c2hhcmVk")]
        : [results({ refused: picture("REFUSED TEXT", "cmVmdXNlZA=="), good: picture("GOOD TEXT") })]
      const { parts } = await deadline(h.send([user("task"), calls("refused", "good"), ...output]), 4000)
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(h.prompts[1].sessionId === previous).toBe(!lost)
      expect(sent(h)).not.toContain("REFUSED TEXT")
      expect(sent(h)).toContain("Tool execution was cancelled")
      expect(images(h)).toEqual(shared ? [] : [PNG.data])
    } finally { resolving?.mockRestore(); await h.dispose() }
  })

test("media attached to a result is sent once when its session is lost during the hand-over", async () => {
  const h = await heldCallsFixture("v3", ["good"])
  try {
    await h.send([user("task")])
    const previous = h.prompts[0].sessionId
    h.onCancel(process => process.notify("session/update", { sessionId: previous, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } }))
    await deadline(h.send([user("task"), calls("good"), results({ good: { type: "text", value: "Media attached in the following user message." } }), media("bWVkaWE=")]), 4000)
    expect(h.prompts[1].sessionId).not.toBe(previous)
    expect(images(h)).toEqual(["bWVkaWE="])
  } finally { await h.dispose() }
})
