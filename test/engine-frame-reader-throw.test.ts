import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { Readable } from "node:stream"
import { ACPFrameReader } from "../src/acp-frame-reader"

class Input extends EventEmitter { pause() { return this } resume() { return this } }

function reader(batchSize?: number) {
  const input = new Input(), lines: string[] = []
  let closes = 0
  const target = new ACPFrameReader(input as unknown as Readable, line => {
    lines.push(line)
    if (line.startsWith("bad")) throw new Error(line)
  }, error => { throw error }, undefined, batchSize)
  target.on("close", () => { closes++ })
  return { input, lines, target, closes: () => closes }
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }

for (const batchSize of [undefined, 64]) {
  test(`later frames and the close arrive after a line callback throws (batch ${batchSize ?? "none"})`, async () => {
    const h = reader(batchSize)
    expect(() => h.input.emit("data", Buffer.from("one\nbad\nthree\n"))).toThrow("bad")
    await settle()
    h.input.emit("data", Buffer.from("four\n"))
    h.input.emit("end")
    await settle()
    expect(h.lines).toEqual(["one", "bad", "three", "four"])
    expect(h.closes()).toBe(1)
  })

  test(`queued frames are delivered when input ends after the throw (batch ${batchSize ?? "none"})`, async () => {
    const h = reader(batchSize)
    expect(() => h.input.emit("data", Buffer.from("bad\ntwo\ntail"))).toThrow("bad")
    h.input.emit("end")
    await settle()
    expect(h.lines).toEqual(["bad", "two", "tail"])
    expect(h.closes()).toBe(1)
  })
}

test("a throw on the unterminated last line still closes the reader", async () => {
  const h = reader()
  h.input.emit("data", Buffer.from("one\nbad tail"))
  expect(() => h.input.emit("end")).toThrow("bad tail")
  await settle()
  expect(h.lines).toEqual(["one", "bad tail"])
  expect(h.closes()).toBe(1)
})

test("a callback that closes the reader and throws delivers nothing more", async () => {
  const input = new Input(), lines: string[] = []
  const target = new ACPFrameReader(input as unknown as Readable, line => {
    lines.push(line); target.close(); throw new Error(line)
  }, error => { throw error })
  expect(() => input.emit("data", Buffer.from("one\ntwo\n"))).toThrow("one")
  await settle()
  expect(lines).toEqual(["one"])
})
