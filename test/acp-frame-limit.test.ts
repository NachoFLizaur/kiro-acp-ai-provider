import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { ACPFrameReader, ACP_MAX_FRAME_BYTES } from "../src/acp-frame-reader"
import { KiroACPFrameError } from "../src/acp-errors"
import { v3Harness } from "./v3-fixtures"

for (const engine of ["v2", "v3"] as const) test(`an oversized unterminated frame closes ${engine} and settles its prompt`, async () => {
  const h = v3Harness({ engine, agent: undefined })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    h.handle(m => m.method === "session/prompt")
    const pending = h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch(error => error)
    h.processes[0]!.stdout.write(Buffer.alloc(ACP_MAX_FRAME_BYTES + 1, 120))
    expect(h.client.isRunning()).toBe(false)
    expect((await pending).message).toContain("ACP message exceeds")
    expect(Reflect.get(h.client, "pending").size).toBe(0)
  } finally { await h.dispose() }
})

test("the exact byte boundary is accepted and one excess byte fails once", () => {
  const input = new PassThrough(), lines: string[] = [], failures: KiroACPFrameError[] = []
  const reader = new ACPFrameReader(input, line => lines.push(line), error => failures.push(error), 16)
  let closed = 0
  reader.on("close", () => closed++)
  input.write("a".repeat(16) + "\n")
  expect(lines).toEqual(["a".repeat(16)])
  expect(failures).toEqual([])
  expect(reader.capacity).toBeLessThanOrEqual(16)
  input.write("b".repeat(17))
  expect(failures).toHaveLength(1)
  expect(failures[0]?.reason).toBe("acp-frame-too-large")
  expect(failures[0]?.limit).toBe(16)
  expect(reader.bufferedBytes).toBe(0)
  expect(reader.capacity).toBe(0)
  expect(closed).toBe(1)
  reader.close()
  expect(closed).toBe(1)
  input.destroy()
})

test("fragmented unterminated input never retains more than the frame budget", () => {
  const input = new PassThrough(), failures: Error[] = [], lines: string[] = []
  const reader = new ACPFrameReader(input, line => lines.push(line), error => failures.push(error), 1024)
  for (let i = 0; i < 1024; i++) {
    input.write("x")
    expect(reader.bufferedBytes).toBe(i + 1)
    expect(reader.capacity).toBeLessThanOrEqual(1024)
  }
  input.write("x")
  expect(failures).toHaveLength(1)
  expect(lines).toEqual([])
  expect(reader.bufferedBytes).toBe(0)
  expect(reader.capacity).toBe(0)
  input.destroy()
})

test("UTF-8 bytes are counted before decoding across chunk boundaries", () => {
  const input = new PassThrough(), lines: string[] = [], failures: Error[] = []
  const reader = new ACPFrameReader(input, line => lines.push(line), error => failures.push(error), 6)
  const bytes = Buffer.from("€€\n")
  for (const byte of bytes) input.write(Buffer.from([byte]))
  expect(lines).toEqual(["€€"])
  expect(failures).toEqual([])
  reader.close()
  input.destroy()
  const tooLarge = new PassThrough()
  const limited = new ACPFrameReader(tooLarge, line => lines.push(line), error => failures.push(error), 5)
  tooLarge.write(Buffer.from("€€"))
  expect(failures).toHaveLength(1)
  expect(limited.capacity).toBe(0)
  tooLarge.destroy()
})

test("multiple frames, CRLF and a final unterminated frame preserve order", async () => {
  const input = new PassThrough(), lines: string[] = []
  const reader = new ACPFrameReader(input, line => lines.push(line), error => { throw error }, 32)
  const closed = new Promise(resolve => reader.once("close", resolve))
  input.end("one\r\ntwo\nlast")
  await closed
  expect(lines).toEqual(["one", "two", "last"])
  expect(reader.bufferedBytes).toBe(0)
  expect(reader.capacity).toBe(0)
})

for (const engine of ["v2", "v3"] as const) test(`frame failure settles every pending ${engine} request with the distinct error`, async () => {
  const h = v3Harness({ engine, agent: undefined })
  try {
    await h.client.start()
    const requests = ["first", "second"].map(method => Reflect.get(h.client, "sendRequest").call(h.client, method, {}).catch((error: Error) => error))
    h.processes[0]!.stdout.write(Buffer.alloc(ACP_MAX_FRAME_BYTES + 1, 32))
    const errors = await Promise.all(requests)
    for (const error of errors) expect(error).toBeInstanceOf(KiroACPFrameError)
    expect(Reflect.get(h.client, "pending").size).toBe(0)
    expect(h.client.isRunning()).toBe(false)
    expect(Reflect.get(h.client, "readline").capacity).toBe(0)
  } finally { await h.dispose() }
})
