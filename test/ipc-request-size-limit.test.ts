import { expect, test } from "bun:test"
import { connect } from "node:net"
import { createIPCServer } from "../src/ipc-server"

test("a valid pending body over 10 MiB is refused before admission and releases intake", async () => {
  const server = createIPCServer(), intake = Reflect.get(server, "bodyIntake")
  const socket = connect(await server.start(), "127.0.0.1")
  socket.on("error", () => {})
  try {
    await new Promise<void>(resolve => socket.once("connect", resolve))
    const body = Buffer.from(JSON.stringify({ callId: "big", toolName: "echo", args: { text: "x".repeat(10 * 1024 * 1024 + 1024) } }))
    socket.write(`POST /tool/pending HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${server.getSecret()}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`)
    socket.write(body)
    for (let n = 0; n < 300 && !socket.destroyed && server.getPendingCount() === 0; n++) await Bun.sleep(5)
    await Bun.sleep(50)
    expect(server.getPendingCount()).toBe(0)
    expect(intake.bytes).toBe(0)
  } finally { socket.destroy(); await server.stop() }
})
