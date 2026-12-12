import { expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { cleanupScratch, createScratch } from "../scripts/live/safety"

test("new scratch directories have an owner before another run can clean them", () => {
  const parent = fs.mkdtempSync(join(tmpdir(), "scratch-owners-"))
  try {
    const first = createScratch(parent), second = createScratch(parent)
    for (const path of [first, second]) {
      expect(fs.readFileSync(join(path, "owner.pid"), "utf8")).toBe(String(process.pid))
      if (process.platform !== "win32") {
        expect(fs.statSync(path).mode & 0o777).toBe(0o700)
        expect(fs.statSync(join(path, "owner.pid")).mode & 0o777).toBe(0o600)
      }
    }
    cleanupScratch(parent)
    expect(fs.existsSync(first)).toBe(true)
    expect(fs.existsSync(second)).toBe(true)
  } finally { fs.rmSync(parent, { recursive: true, force: true }) }
})

test("scratch publication is an atomic rename after the owner file is complete", () => {
  const parent = fs.mkdtempSync(join(tmpdir(), "scratch-publication-")), rename = fs.renameSync
  const publish = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    expect(basename(String(from)).startsWith(".kiro-live-")).toBe(true)
    expect(basename(String(to)).startsWith("kiro-live-")).toBe(true)
    expect(fs.readFileSync(join(String(from), "owner.pid"), "utf8")).toBe(String(process.pid))
    cleanupScratch(parent)
    expect(fs.existsSync(from)).toBe(true)
    expect(fs.existsSync(to)).toBe(false)
    rename(from, to)
  })
  try {
    const path = createScratch(parent)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path)).toBe(true)
    expect(fs.readdirSync(parent)).toEqual([basename(path)])
  } finally { publish.mockRestore(); fs.rmSync(parent, { recursive: true, force: true }) }
})

test("failed publication removes only its unpublished staging directory", () => {
  const parent = fs.mkdtempSync(join(tmpdir(), "scratch-failure-"))
  const publish = spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("publication failed") })
  fs.mkdirSync(join(parent, "unrelated"))
  try {
    expect(() => createScratch(parent)).toThrow("publication failed")
    expect(fs.readdirSync(parent)).toEqual(["unrelated"])
  } finally { publish.mockRestore(); fs.rmSync(parent, { recursive: true, force: true }) }
})
