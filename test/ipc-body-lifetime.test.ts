import { expect } from "bun:test"
import { IncomingMessage } from "node:http"
import { connect, type Socket } from "node:net"
import { createIPCServer } from "../src/ipc-server"
import { isolatedTests } from "./v3-contract-process"

const test = isolatedTests(import.meta.url)

for (const shape of ["whitespace", "unused envelope"] as const) test(`completed ${shape} bodies are collectable while their IPC calls remain held`, async () => {
  const server = createIPCServer(), chunks: WeakRef<Buffer>[] = [], requests: IncomingMessage[] = [], responses: Promise<Response>[] = []
  const count = 40
  const envelopes: WeakRef<object>[] = [], backings: WeakRef<ArrayBufferLike>[] = [], emit = IncomingMessage.prototype.emit, parse = JSON.parse
  JSON.parse = function (text: string, reviver?: any) {
    const value = parse(text, reviver)
    if (value && typeof value === "object" && "discarded" in value) envelopes.push(new WeakRef(value))
    return value
  }
  IncomingMessage.prototype.emit = function (event: string | symbol, ...args: any[]) {
    if (event === "data" && this.url === "/tool/pending" && Buffer.isBuffer(args[0])) {
      chunks.push(new WeakRef(args[0]))
      if (args[0].buffer.byteLength > 8192) backings.push(new WeakRef(args[0].buffer))
    }
    if (event === "end" && this.url === "/tool/pending") requests.push(this)
    return emit.call(this, event, ...args)
  }
  try {
    const port = await server.start()
    server.getLaneRouter().register("session", () => {}, "lane")
    for (let i = 0; i < count; i++) {
      const body =
        JSON.stringify({ callId: `call-${i}`, toolName: "echo", args: {}, laneId: "lane", ...(shape === "unused envelope" ? { discarded: { text: "x".repeat(9 * 1024 * 1024) } } : {}) }) +
        (shape === "whitespace" ? " ".repeat(9 * 1024 * 1024) : "")
      responses.push(fetch(`http://127.0.0.1:${port}/tool/pending`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body }))
      for (let n = 0; !server.hasPendingCall(`call-${i}`) && n < 200; n++) await Bun.sleep(2)
      expect(server.hasPendingCall(`call-${i}`)).toBe(true)
    }
    IncomingMessage.prototype.emit = emit
    expect(requests).toHaveLength(count)
    expect(chunks.length).toBeGreaterThan(0)
    await fetch(`http://127.0.0.1:${port}/tool/cancel`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify({ callId: "absent" }) })
    JSON.parse = parse
    for (let n = 0; n < 8; n++) { await Bun.sleep(0); Bun.gc(true) }
    expect(chunks.filter(reference => reference.deref() !== undefined)).toHaveLength(0)
    expect(backings.length).toBeGreaterThan(0)
    expect(backings.every(reference => reference.deref() === undefined)).toBe(true)
    expect(envelopes).toHaveLength(shape === "unused envelope" ? count : 0)
    expect(envelopes.every(reference => reference.deref() === undefined)).toBe(true)
    expect(requests.every(request => request.listenerCount("data") === 0 && request.listenerCount("end") === 0)).toBe(true)
    expect(requests.every(request => request.complete && request.readableLength === 0)).toBe(true)
    expect(server.getPendingCount()).toBe(count)
    expect(Reflect.get(server.getLaneRouter(), "pendingArgumentBytes")).toBe(count * 2)
    expect(Reflect.get(server, "bodyIntake").bytes).toBe(0)
  } finally { IncomingMessage.prototype.emit = emit; JSON.parse = parse; await server.stop(); await Promise.allSettled(responses) }
})

test("concurrent incomplete uploads cannot retain more than the shared intake allowance", async () => {
  const server = createIPCServer(), sockets: Socket[] = [], intake = Reflect.get(server, "bodyIntake")
  const chunks: WeakRef<Buffer>[] = [], requests = new Set<IncomingMessage>(), emit = IncomingMessage.prototype.emit
  IncomingMessage.prototype.emit = function (event: string | symbol, ...args: any[]) {
    if (event === "data" && this.url === "/tool/pending" && Buffer.isBuffer(args[0])) { requests.add(this); chunks.push(new WeakRef(args[0])) }
    return emit.call(this, event, ...args)
  }
  const wait = async (predicate: () => boolean) => {
    for (let n = 0; !predicate() && n < 300; n++) await Bun.sleep(2)
    expect(predicate()).toBe(true)
  }
  try {
    const port = await server.start()
    for (let i = 0; i < 8; i++) {
      const socket = connect(port, "127.0.0.1")
      sockets.push(socket)
      socket.on("error", () => {})
      await new Promise<void>(resolve => socket.once("connect", resolve))
      socket.write(`POST /tool/pending HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${server.getSecret()}\r\nContent-Length: ${10 * 1024 * 1024}\r\n\r\n`)
      socket.write(Buffer.alloc((i === 7 ? 2 : 9) * 1024 * 1024, 32))
      if (i < 7) await wait(() => intake.bytes === (i + 1) * 9 * 1024 * 1024)
      else await wait(() => socket.destroyed)
      expect(intake.bytes).toBeLessThanOrEqual(64 * 1024 * 1024)
    }
    expect(intake.bytes).toBe(63 * 1024 * 1024)
    expect(server.getPendingCount()).toBe(0)
    for (const socket of sockets) socket.destroy()
    await wait(() => intake.bytes === 0)
    IncomingMessage.prototype.emit = emit
    expect((await fetch(`http://127.0.0.1:${port}/tool/cancel`, { method: "POST", headers: { authorization: `Bearer ${server.getSecret()}` }, body: '{"callId":"absent"}' })).status).toBe(200)
    expect(intake.bytes).toBe(0)
    for (let n = 0; n < 8; n++) { await Bun.sleep(0); Bun.gc(true) }
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every(reference => reference.deref() === undefined)).toBe(true)
    expect([...requests].every(request => request.listenerCount("data") === 0 && request.listenerCount("end") === 0)).toBe(true)
  } finally { IncomingMessage.prototype.emit = emit; for (const socket of sockets) socket.destroy(); await server.stop() }
})
