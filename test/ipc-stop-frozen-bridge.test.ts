import { expect, test } from "bun:test"
import { connect } from "node:net"
import { createIPCServer } from "../src/ipc-server"

/** A bridge connection that asked for a result and then stops reading. */
async function frozen(size: number) {
  const server = createIPCServer({ canDeliverResult: () => true })
  await server.start()
  server.getLaneRouter().register("session", () => {}, "lane", "turn")
  const body = JSON.stringify({ callId: "call", toolName: "echo", args: {}, laneId: "lane", laneGeneration: "turn" })
  const socket = connect(server.getPort()!, "127.0.0.1")
  socket.on("error", () => {})
  socket.pause()
  socket.write(`POST /tool/pending HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${server.getSecret()}\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
  while (!server.hasPendingCall("call")) await Bun.sleep(1)
  server.resolveToolResult({ callId: "call", result: "", content: [{ type: "image", mimeType: "image/png", data: "A".repeat(size) }] })
  await Bun.sleep(50)
  return { server, socket }
}

// Some runtimes do not close a connection whose response is still being written.
for (const closes of [true, false]) test(`stop() returns although a bridge no longer reads its result, runtime closes the connection=${closes}`, async () => {
  const { server, socket } = await frozen(9_000_000), http = Reflect.get(server, "server")
  if (!closes) http.closeAllConnections = http.closeIdleConnections = () => {}
  const started = Date.now()
  try {
    await server.stop()
    expect(Date.now() - started).toBeLessThan(1_800)
    expect(server.getPort()).toBeNull()
    expect(await server.start()).toBeGreaterThan(0)
    await server.stop()
    expect(server.getPort()).toBeNull()
  } finally { socket.destroy() }
}, 6_000)

test("a second stop() waits for the first, which then leaves a new server alone", async () => {
  const server = createIPCServer()
  await server.start()
  const http = Reflect.get(server, "server"), close = http.close.bind(http)
  let closes = 0, firstDone = false
  // Only the first close goes unreported, as with a frozen bridge.
  http.close = (done: () => void) => { if (++closes === 1) close(); else done() }
  const first = server.stop().then(() => { firstDone = true })
  await Promise.resolve()
  await server.stop()
  expect(firstDone).toBe(true)
  const port = await server.start()
  try {
    await first
    await Bun.sleep(1_200)
    expect(closes).toBe(1)
    expect(server.getPort()).toBe(port)
  } finally { await server.stop() }
}, 6_000)

test("stop() leaves no timer behind when the server closes in time", async () => {
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout, open = new Set<unknown>()
  const server = createIPCServer()
  await server.start()
  globalThis.setTimeout = ((...args: Parameters<typeof set>) => { const timer = set(...args); open.add(timer); return timer }) as typeof set
  globalThis.clearTimeout = (timer => { open.delete(timer); clear(timer as any) }) as typeof clear
  try { await server.stop() } finally { globalThis.setTimeout = set; globalThis.clearTimeout = clear }
  expect(open.size).toBe(0)
})
