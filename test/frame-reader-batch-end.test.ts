import { expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { ACPFrameReader } from "../src/acp-frame-reader"

test("input ending during a yielded batch still delivers every frame before close", async () => {
  const input = new PassThrough(), lines: string[] = []
  const reader = new ACPFrameReader(input, line => { lines.push(line) }, error => { throw error }, undefined, 64)
  const closed = new Promise<void>(resolve => reader.once("close", () => resolve()))
  const frames = Array.from({ length: 300 }, (_, i) => `{"n":${i}}`)
  input.end(frames.join("\n") + "\n" + '{"n":"tail"}')
  await closed
  expect(lines).toEqual([...frames, '{"n":"tail"}'])
})
