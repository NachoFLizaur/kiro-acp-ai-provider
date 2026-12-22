import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { tmpdir } from "node:os"
import {
  clearPersistedSession, getSessionFilePath, loadClearBoundary, loadPersistedSession, loadPromptCancellation, loadPromptHashes,
  persistClearPrefix, persistPromptHashes, persistSession, replacePersistedSessions
} from "../src/session-storage"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { rememberSessionMapping, sessionMappingKeys } from "../src/v3-turn-recovery"
import { isolateSessionStorage } from "./session-test-storage"
import { v3Harness } from "./v3-fixtures"

let cwd = "", restore = () => {}
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "kiro-owner-")); restore = isolateSessionStorage(cwd) })
afterEach(() => { restore(); rmSync(cwd, { recursive: true, force: true }) })

const hostId = "ses_07FaKeMixedCaseIdentifier01"
const directory = () => dirname(getSessionFilePath(cwd))
const name = (id?: string) => basename(getSessionFilePath(cwd, id))
const boundary = { prefix: ["a".repeat(40)], start: "b".repeat(40) }
function saveOld(file: string, session = "old") {
  mkdirSync(directory(), { recursive: true })
  writeFileSync(join(directory(), `${file}.json`), JSON.stringify({ kiroSessionId: session, lastUsed: Date.now(), agentName: "agent", engine: "v3" }))
  writeFileSync(join(directory(), `${file}.prompt.json`), JSON.stringify({ hashes: [session], lastUsed: Date.now(), cleared: true, clearPrefix: boundary.prefix }))
}
const nothingFor = (id?: string) => {
  expect(loadPersistedSession(cwd, id)).toBeNull()
  if (id === undefined) return
  expect(loadPromptHashes(cwd, id)).toBeNull()
  expect(loadClearBoundary(cwd, id)).toBeUndefined()
}

for (const [label, ids] of Object.entries({
  "ids that sanitize alike": ["team/a", "team?a", "team_a"],
  "ids that differ only in case": ["Main", "main", "MAIN"],
  "an id shaped like another id's file": ["team/a", ""],
  "an id named like the record without an id": ["_default", "_DEFAULT", undefined]
})) test(`${label} keep separate sessions, fingerprints and clear boundaries`, () => {
  const owners = ids.map(id => id === "" ? name("team/a").replace(/\.json$/, "") : id)
  for (const [index, id] of owners.entries()) {
    persistSession(cwd, `session-${index}`, id, "agent", "v3")
    if (id === undefined) continue
    persistPromptHashes(cwd, id, [`hash-${index}`], `session-${index}`)
    if (index === 0) persistClearPrefix(cwd, id, `session-${index}`, boundary)
  }
  for (const [index, id] of owners.entries()) {
    if (id === undefined) { expect(loadPersistedSession(cwd)?.kiroSessionId).toBe(`session-${index}`); continue }
    expect(loadPersistedSession(cwd, id)?.kiroSessionId).toBe(`session-${index}`)
    expect(loadPromptHashes(cwd, id)).toEqual([`hash-${index}`])
    expect(loadPromptCancellation(cwd, id, [`hash-${index}`])).toBe(true)
    expect(loadClearBoundary(cwd, id)).toEqual(index === 0 ? boundary : undefined)
  }
  clearPersistedSession(cwd, owners[0])
  expect(loadPersistedSession(cwd, owners[0])).toBeNull()
  expect(loadPersistedSession(cwd, owners[1])?.kiroSessionId).toBe("session-1")
  persistSession(cwd, "again", owners[1], "agent", "v3")
  expect(loadPromptHashes(cwd, owners[1]!)).toEqual(["hash-1"])
})

test("plain ids keep their file and their session saved by an older version", () => {
  for (const id of [hostId, "0b1f7c52-6d0c-4a7e-9d55-3f1f3a1f8c11", "conversation"]) {
    saveOld(id, `old-${id}`)
    expect(name(id)).toBe(`${id}.json`)
    expect(loadPersistedSession(cwd, id)?.kiroSessionId).toBe(`old-${id}`)
    expect(loadPromptHashes(cwd, id)).toEqual([`old-${id}`])
    expect(loadClearBoundary(cwd, id)?.prefix).toEqual(boundary.prefix)
  }
})

test("an older record that could belong to another id is used by none of them", () => {
  saveOld("team_a"); saveOld("_default"); saveOld(`${hostId}_ephemeral`)
  for (const id of ["team_a", "team/a", "team?a", "_default", undefined, `${hostId}:ephemeral`, `${hostId}_ephemeral`]) nothingFor(id)
  saveOld(hostId)
  nothingFor(hostId.toLowerCase())
  expect(loadPersistedSession(cwd, hostId)?.kiroSessionId).toBe("old")
  expect(replacePersistedSessions(cwd, "old", "next", "agent")).toEqual([hostId])
  expect(JSON.parse(readFileSync(join(directory(), "team_a.json"), "utf8")).kiroSessionId).toBe("old")
})

test("a record copied to another id's file is not that id's session", () => {
  persistSession(cwd, "mine", "first", "agent", "v3")
  persistPromptHashes(cwd, "first", ["hash"])
  for (const suffix of [".json", ".prompt.json"])
    writeFileSync(join(directory(), `second${suffix}`), readFileSync(join(directory(), `first${suffix}`)))
  nothingFor("second")
  expect(replacePersistedSessions(cwd, "mine", "next", "agent")).toEqual(["first"])
})

test("clear rebinds every saved id under its exact name", () => {
  const ids = ["team/a", "team?a", "Main", "main", hostId, "_default"]
  for (const id of ids) persistSession(cwd, "previous", id, "agent", "v3")
  persistSession(cwd, "previous", undefined, "agent", "v3")
  const before = readdirSync(directory()).filter(file => !file.endsWith(".prompt.json")).sort()
  expect(replacePersistedSessions(cwd, "previous", "next", "agent").sort()).toEqual([...ids].sort())
  for (const id of ids) expect(loadPersistedSession(cwd, id)?.kiroSessionId).toBe("next")
  expect(readdirSync(directory()).filter(file => !file.endsWith(".prompt.json")).sort()).toEqual(before)
  expect(readdirSync(directory()).some(file => file.endsWith(".tmp"))).toBe(false)
})

test("a cleared conversation keeps the lock keys of its exact affinity", async () => {
  const h = v3Harness()
  try {
    const headers = { "x-session-affinity": "team/a" }, tools = [{ type: "function" as const, name: "echo", inputSchema: {} }]
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "team/a")!.kiroSessionId
    const next = (await h.client.executeCommand(previous, "clear")).data!.sessionId as string
    expect(sessionMappingKeys(h.client, next)).toEqual(["team/a"])
    rememberSessionMapping(h.client, next, "team/a")
    expect(sessionMappingKeys(h.client, next)).toEqual(["team/a"])
    expect(existsSync(getSessionFilePath(h.cwd, "team/a"))).toBe(true)
  } finally { await h.dispose() }
})
