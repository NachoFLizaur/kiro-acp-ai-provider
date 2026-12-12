import { afterEach, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs/promises"
import { readStallHintDetail } from "../src/kiro-log-hint"

const cleanup: Array<() => void> = []
afterEach(() => { for (const restore of cleanup.splice(0).reverse()) restore() })

for (const [name, before, after, readable] of [
  ["same", [1, 2], [1, 2], true],
  ["inode changed", [1, 2], [1, 3], false],
  ["device changed", [1, 2], [4, 2], false],
  ["identity unavailable", [0, 0], [1, 3], false],
  ["descriptor identity unavailable", [1, 2], [0, 0], false],
  ["path inode unavailable", [1, 0], [1, 2], false],
  ["descriptor inode unavailable", [1, 2], [1, 0], false],
] as const) test(`Windows log descriptor identity: ${name}`, async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: "win32" })
  cleanup.push(() => Object.defineProperty(process, "platform", platform))
  const text = `${new Date().toISOString()} ERROR ModelOverloadedError\n`
  const read = mock(async (buffer: Buffer) => { buffer.write(text); return { bytesRead: Buffer.byteLength(text) } })
  const close = mock(async () => {})
  const inspect = spyOn(fs, "lstat").mockResolvedValue({ dev: before[0], ino: before[1], isFile: () => true } as any)
  const open = spyOn(fs, "open").mockResolvedValue({ stat: async () => ({ dev: after[0], ino: after[1], size: Buffer.byteLength(text), isFile: () => true }), read, close } as any)
  cleanup.push(() => { inspect.mockRestore(); open.mockRestore() })
  const result = await readStallHintDetail(0, `/log-identity-${name}`)
  expect(result?.reason).toBe(readable ? "ModelOverloaded" : undefined)
  expect(read.mock.calls.length).toBe(readable ? 1 : 0)
  expect(close).toHaveBeenCalledTimes(1)
})
