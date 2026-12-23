import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { openRegularFile } from "../src/private-filesystem"

test("regular-file reads retain no-follow and nonblocking open flags", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "owned-open-")), path = join(root, "file")
  fs.writeFileSync(path, "data"); const open = spyOn(fs, "openSync")
  let file: ReturnType<typeof openRegularFile> | undefined
  try {
    file = openRegularFile(path)
    const flags = Number(open.mock.calls[0]![1])
    if (fs.constants.O_NOFOLLOW) expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW)
    if (fs.constants.O_NONBLOCK) expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK)
  } finally { if (file) fs.closeSync(file.fd); open.mockRestore(); fs.rmSync(root, { recursive: true, force: true }) }
})

test("regular-file cap admits one MiB but refuses the next byte", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "owned-cap-")), path = join(root, "file")
  let file: ReturnType<typeof openRegularFile> | undefined
  try {
    fs.writeFileSync(path, Buffer.alloc(1024 * 1024)); file = openRegularFile(path); fs.closeSync(file.fd); file = undefined
    fs.appendFileSync(path, "x")
    expect(() => { file = openRegularFile(path) }).toThrow("oversized")
  } finally { if (file) fs.closeSync(file.fd); fs.rmSync(root, { recursive: true, force: true }) }
})
