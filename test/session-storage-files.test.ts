import { expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import {
  getSessionFilePath, loadClearBoundary, loadPersistedSession, loadPromptHashes, persistClearPrefix, persistPromptHashes, persistSession,
  replacePersistedSessions
} from "../src/session-storage"
import { isolateSessionStorage } from "./session-test-storage"

const module = join(import.meta.dir, "../src/session-storage.ts")

test.skipIf(process.platform === "win32")("clearing and loading never wait on a pipe among the saved sessions", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kiro-storage-")), restore = isolateSessionStorage(cwd)
  try {
    persistSession(cwd, "previous", "conversation", "agent", "v3")
    const directory = dirname(getSessionFilePath(cwd, "conversation"))
    for (const name of ["pipe.json", "pipe.prompt.json"]) expect(spawnSync("mkfifo", [join(directory, name)]).status).toBe(0)
    const child = spawnSync(process.execPath, ["-e", `
      const storage = await import(${JSON.stringify(module)}), cwd = ${JSON.stringify(cwd)}
      const changed = storage.replacePersistedSessions(cwd, "previous", "next", "agent")
      console.log(JSON.stringify([changed, storage.loadPersistedSession(cwd, "pipe"), storage.loadPromptHashes(cwd, "pipe"), storage.loadClearBoundary(cwd, "pipe") ?? null]))
    `], { encoding: "utf8", timeout: 5000, env: process.env })
    expect(child.stdout.trim()).toBe(JSON.stringify([["conversation"], null, null, null]))
  } finally { restore(); rmSync(cwd, { recursive: true, force: true }) }
})

test.skipIf(process.platform === "win32")("a linked session record is neither trusted nor followed", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kiro-storage-")), restore = isolateSessionStorage(cwd)
  try {
    persistSession(cwd, "previous", "conversation", "agent", "v3")
    const linked = getSessionFilePath(cwd, "linked"), target = join(cwd, "elsewhere.json")
    const body = JSON.stringify({ kiroSessionId: "previous", lastUsed: Date.now(), engine: "v3", affinityId: "linked", hashes: ["hash"] })
    writeFileSync(target, body)
    symlinkSync(target, linked)
    symlinkSync(target, linked.replace(/\.json$/, ".prompt.json"))
    expect(loadPersistedSession(cwd, "linked")).toBeNull()
    expect(loadPromptHashes(cwd, "linked")).toBeNull()
    expect(replacePersistedSessions(cwd, "previous", "next", "agent")).toEqual(["conversation"])
    expect(readFileSync(target, "utf8")).toBe(body)
    expect(existsSync(linked) && lstatSync(linked).isSymbolicLink()).toBe(true)
  } finally { restore(); rmSync(cwd, { recursive: true, force: true }) }
})

test.skipIf(process.platform === "win32")("records that belong to another local user are not trusted", () => {
  const cwd = mkdtempSync(join(tmpdir(), "kiro-storage-")), restore = isolateSessionStorage(cwd), uid = process.getuid!()
  const read = () => [loadPersistedSession(cwd, "chat")?.kiroSessionId, loadPromptHashes(cwd, "chat"), loadClearBoundary(cwd, "chat")]
  let owner: ReturnType<typeof spyOn> | undefined
  try {
    persistSession(cwd, "saved", "chat", "agent", "v3")
    persistPromptHashes(cwd, "chat", ["hash"])
    persistClearPrefix(cwd, "chat", "saved", { prefix: [] })
    expect(read()).toEqual(["saved", ["hash"], { prefix: [], start: undefined }])
    owner = spyOn(process as any, "getuid").mockReturnValue(uid + 1)
    expect(read()).toEqual([undefined, null, undefined])
    expect(replacePersistedSessions(cwd, "saved", "next", "agent")).toEqual([])
    owner.mockRestore()
    expect(read()[0]).toBe("saved")
  } finally { owner?.mockRestore(); restore(); rmSync(cwd, { recursive: true, force: true }) }
})
