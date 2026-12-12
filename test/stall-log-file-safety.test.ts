import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { constants, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { readStallHintDetail } from "../src/kiro-log-hint"

const cleanup: Array<() => void> = []
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn() })
function file() {
  const directory = mkdtempSync(join(tmpdir(), "safe-log-")); cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, "kiro.log")
  writeFileSync(path, `${new Date().toISOString()} ERROR ModelOverloadedError\n`)
  return { path, directory }
}

function withoutOpenFlags(platform: string) {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!
  Object.defineProperty(process, "platform", { value: platform })
  cleanup.push(() => Object.defineProperty(process, "platform", original))
  for (const key of ["O_NOFOLLOW", "O_NONBLOCK"]) {
    const descriptor = Object.getOwnPropertyDescriptor(constants, key)
    Object.defineProperty(constants, key, { value: 0, configurable: true, writable: true })
    cleanup.push(() => { if (descriptor) Object.defineProperty(constants, key, descriptor); else Reflect.deleteProperty(constants, key) })
  }
}

test.skipIf(process.platform === "win32")("v2 regular logs are readable and NOFOLLOW alone rejects a symlink", async () => {
  const { path, directory } = file()
  expect((await readStallHintDetail(0, path))?.reason).toBe("ModelOverloaded")
  const link = join(directory, "linked.log"); symlinkSync(path, link)
  expect(await readStallHintDetail(0, link)).toBeUndefined()
})

test.skipIf(process.platform === "win32")("NONBLOCK prevents a FIFO open from waiting for a writer", async () => {
  const { directory } = file(); const path = join(directory, "fifo")
  execFileSync("mkfifo", [path])
  const reading = readStallHintDetail(0, path)
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([reading.then(() => "settled"), new Promise(resolve => { timer = setTimeout(() => resolve("blocked"), 100) })])
  clearTimeout(timer)
  if (result === "blocked") writeFileSync(path, "")
  await reading
  expect(result).toBe("settled")
})

test("Windows reads regular logs read-only without Unix open flags", async () => {
  const { path } = file()
  withoutOpenFlags("win32")
  const inspect = spyOn(fs, "lstat"), open = spyOn(fs, "open")
  cleanup.push(() => { inspect.mockRestore(); open.mockRestore() })
  expect((await readStallHintDetail(0, path))?.reason).toBe("ModelOverloaded")
  expect(inspect).toHaveBeenCalledWith(path)
  expect(open).toHaveBeenCalledWith(path, constants.O_RDONLY)
})

test.each(["symlink", "directory"])("Windows refuses a %s before opening it", async (kind) => {
  withoutOpenFlags("win32")
  const inspect = spyOn(fs, "lstat").mockResolvedValue({ isFile: () => false, isSymbolicLink: () => kind === "symlink" } as any)
  const open = spyOn(fs, "open")
  cleanup.push(() => { inspect.mockRestore(); open.mockRestore() })
  expect(await readStallHintDetail(0, `/not-a-log-${kind}`)).toBeUndefined()
  expect(inspect).toHaveBeenCalledTimes(1)
  expect(open).not.toHaveBeenCalled()
})

test("Windows still refuses a non-regular descriptor after a regular lstat", async () => {
  withoutOpenFlags("win32")
  const inspect = spyOn(fs, "lstat").mockResolvedValue({ isFile: () => true } as any)
  const read = spyOn({ read: async () => ({ bytesRead: 0 }) }, "read")
  const close = spyOn({ close: async () => {} }, "close")
  const open = spyOn(fs, "open").mockResolvedValue({ stat: async () => ({ isFile: () => false }), read, close } as any)
  cleanup.push(() => { inspect.mockRestore(); open.mockRestore(); read.mockRestore(); close.mockRestore() })
  expect(await readStallHintDetail(0, "/changed-log")).toBeUndefined()
  expect(open).toHaveBeenCalledTimes(1)
  expect(read).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledTimes(1)
})

test("non-Windows platforms still refuse missing no-follow/nonblocking support", async () => {
  withoutOpenFlags("linux")
  const open = spyOn(fs, "open"); cleanup.push(() => open.mockRestore())
  expect(await readStallHintDetail(0, "/unsupported-log")).toBeUndefined()
  expect(open).not.toHaveBeenCalled()
})

test("fstat rejects a non-regular descriptor even when reads would return valid log text", async () => {
  const text = `${new Date().toISOString()} ERROR ModelOverloadedError\n`
  const read = async (buffer: Buffer) => { buffer.write(text); return { bytesRead: text.length, buffer } }
  const open = spyOn(fs, "open").mockResolvedValue({ stat: async () => ({ size: text.length, isFile: () => false }), read, close: async () => {} } as any)
  cleanup.push(() => open.mockRestore())
  expect(await readStallHintDetail(0, "/non-regular-log")).toBeUndefined()
})

test("v2 callers share an in-flight read but apply their own timestamp bounds", async () => {
  const { path } = file(); const open = spyOn(fs, "open")
  cleanup.push(() => open.mockRestore())
  const results = await Promise.all([readStallHintDetail(0, path), readStallHintDetail(0, path), readStallHintDetail(Date.now() + 10000, path)])
  expect(results.map(result => result?.reason)).toEqual(["ModelOverloaded", "ModelOverloaded", undefined])
  expect(open).toHaveBeenCalledTimes(1)
  await readStallHintDetail(0, path)
  expect(open).toHaveBeenCalledTimes(2)
})

test("distinct in-flight log paths are bounded and capacity is released on settle", async () => {
  const release: Array<() => void> = []
  const open = spyOn(fs, "open").mockImplementation(() => new Promise(resolve => release.push(() => resolve({ stat: async () => ({ size: 0, isFile: () => true }), close: async () => {} } as any))))
  cleanup.push(() => open.mockRestore())
  const reads = Array.from({ length: 17 }, (_, i) => readStallHintDetail(0, `/bounded-log-${i}`))
  try { expect(open).toHaveBeenCalledTimes(16) }
  finally { for (const finish of release) finish(); await Promise.all(reads) }
  const next = readStallHintDetail(0, "/after-settle")
  release.at(-1)!(); await next
  expect(open).toHaveBeenCalledTimes(17)
})
