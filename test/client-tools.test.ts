import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { removeTrackedToolsFile, toolsFilesFor, writeTrackedToolsFile } from "../src/client-tools"

test("failed atomic writes clean temporary files but keep ownership until removal succeeds", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "tracked-tools-")), path = join(root, "tools.json"), client = {}
  fs.writeFileSync(path, "original")
  const rename = spyOn(fs, "renameSync").mockImplementation(() => { throw Object.assign(new Error("blocked"), { code: "EACCES" }) })
  try { expect(() => writeTrackedToolsFile(client, path, "replacement")).toThrow("blocked") }
  finally { rename.mockRestore() }
  try {
    expect(fs.readFileSync(path, "utf8")).toBe("original")
    expect(fs.readdirSync(root)).toEqual(["tools.json"])
    expect([...toolsFilesFor(client)]).toEqual([path])
    const unlink = spyOn(fs, "unlinkSync").mockImplementation(() => { throw Object.assign(new Error("blocked"), { code: "EACCES" }) })
    try { removeTrackedToolsFile(client, path); expect(toolsFilesFor(client).has(path)).toBe(true) }
    finally { unlink.mockRestore() }
    removeTrackedToolsFile(client, path)
    expect(toolsFilesFor(client).size).toBe(0); expect(fs.existsSync(path)).toBe(false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
