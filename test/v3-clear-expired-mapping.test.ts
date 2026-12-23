import { expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { dirname } from "node:path"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { getSessionFilePath, loadPersistedSession, persistSession, replacePersistedSessions } from "../src/session-storage"
import { rememberSessionMapping, sessionMappingKeys } from "../src/v3-turn-recovery"
import { v3Harness } from "./v3-fixtures"

const tools = [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }]
const headers = { "x-session-affinity": "conversation" }
const old: any[] = [{ role: "user", content: [{ type: "text", text: "OLD HISTORY" }] }, { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }] }]

function failWrites(target: string) {
  const rename = fs.renameSync
  return spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === target) throw new Error("disk full")
    rename(from, to)
  })
}

for (const restarted of [false, true]) test(`clearing an idle conversation after its mapping expired excludes the old history, restarted=${restarted}`, async () => {
  const h = v3Harness()
  let clone: ReturnType<typeof h.client.clone> | undefined
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const path = getSessionFilePath(h.cwd, "conversation"), previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    for (const file of [path, path.replace(/\.json$/, ".prompt.json")]) if (fs.existsSync(file))
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
    expect((await h.client.executeCommand(previous, "clear")).success).toBe(true)
    if (restarted) { await h.client.stop(); clone = h.client.clone() }
    const next = new KiroACPLanguageModel("model", { client: clone ?? h.client, stall: { afterMs: 0 } })
    const result = await next.doStream({ tools, headers, prompt: [...old, { role: "user", content: [{ type: "text", text: "NEW QUESTION" }] }] })
    for await (const part of result.stream) expect(part.type).not.toBe("error")
    expect(result.request?.body).toContain("NEW QUESTION")
    expect(result.request?.body).not.toContain("OLD HISTORY")
    expect(result.request?.body).not.toContain("OLD ANSWER")
  } finally { await clone?.stop(); await h.dispose() }
})

test("a clear that cannot be saved fails and keeps the old session in use", async () => {
  const replaced: unknown[] = [], h = v3Harness({ onSessionReplaced: (...args) => { replaced.push(args) } })
  let writes: ReturnType<typeof failWrites> | undefined
  try {
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    for await (const _ of (await model.doStream({ tools, headers, prompt: [old[0]] })).stream) {}
    const previous = loadPersistedSession(h.cwd, "conversation")!.kiroSessionId
    const directory = dirname(h.client.createSessionToolsFilePath("directory")), files = fs.readdirSync(directory)
    writes = failWrites(getSessionFilePath(h.cwd, "conversation"))
    const result = await h.client.executeCommand(previous, "clear")
    writes.mockRestore()
    expect(result.success).toBe(false)
    expect(result.message).toContain("conversation")
    expect(replaced).toEqual([])
    expect(h.client.getSessionReplacement(previous)).toBe(previous)
    expect(sessionMappingKeys(h.client, previous)).toEqual(["conversation"])
    const messages = h.processes[0]!.messages, replacement = messages.filter(m => m.method === "session/new").length
    const closed = messages.filter(m => m.method === "session/close").map(m => m.params.sessionId)
    expect(closed).not.toContain(previous)
    expect(closed).toContain(`session-${replacement}`)
    expect(fs.readdirSync(directory)).toEqual(files)
    expect(await h.client.prompt({ sessionId: previous, prompt: [], onUpdate() {} })).toEqual({ stopReason: "end_turn" })
    expect((await h.client.executeCommand(previous, "clear")).success).toBe(true)
    expect(loadPersistedSession(h.cwd, "conversation")?.kiroSessionId).not.toBe(previous)
  } finally { writes?.mockRestore(); await h.dispose() }
})

test("a partly saved clear names the rebound conversations and keeps both sessions usable", async () => {
  const replaced: unknown[][] = [], h = v3Harness({ onSessionReplaced: (...args) => { replaced.push(args) } })
  let writes: ReturnType<typeof failWrites> | undefined
  try {
    await h.client.start()
    const { sessionId: previous } = await h.client.createSession()
    for (const key of ["saved", "stuck"]) {
      persistSession(h.cwd, previous, key, undefined, "v3")
      rememberSessionMapping(h.client, previous, key)
    }
    writes = failWrites(getSessionFilePath(h.cwd, "stuck"))
    const result = await h.client.executeCommand(previous, "clear")
    writes.mockRestore()
    const replacement = loadPersistedSession(h.cwd, "saved")!.kiroSessionId
    expect(replacement).not.toBe(previous)
    expect(loadPersistedSession(h.cwd, "stuck")?.kiroSessionId).toBe(previous)
    expect(result.success).toBe(false)
    for (const name of ["stuck", "saved", replacement]) expect(result.message).toContain(name)
    expect(replaced).toEqual([[previous, replacement, ["saved"]]])
    expect(h.client.getSessionReplacement(previous)).toBe(previous)
    expect(sessionMappingKeys(h.client, replacement)).toEqual(["saved"])
    for (const sessionId of [previous, replacement])
      expect(await h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).toEqual({ stopReason: "end_turn" })
  } finally { writes?.mockRestore(); await h.dispose() }
})

for (const kind of ["malformed", "unreadable", ...(process.platform === "win32" ? [] : ["a pipe"])]) test(`a clear fails for a conversation whose saved mapping is ${kind}`, async () => {
  const h = v3Harness()
  let reads: { mockRestore(): void } | undefined
  try {
    await h.client.start()
    const { sessionId: previous } = await h.client.createSession(), path = getSessionFilePath(h.cwd, "broken")
    persistSession(h.cwd, previous, "broken", undefined, "v3")
    rememberSessionMapping(h.client, previous, "broken")
    if (kind === "malformed") fs.writeFileSync(path, "{")
    else if (kind === "a pipe") { fs.unlinkSync(path); expect(spawnSync("mkfifo", [path]).status).toBe(0) }
    else {
      const open = fs.openSync
      reads = spyOn(fs, "openSync").mockImplementation(((file: any, ...args: any[]) => {
        if (file === path) throw new Error("input/output error")
        return Reflect.apply(open, fs, [file, ...args])
      }) as any)
    }
    const result = await h.client.executeCommand(previous, "clear")
    expect(result.success).toBe(false)
    expect(result.message).toContain("broken")
    expect(h.client.getSessionReplacement(previous)).toBe(previous)
  } finally { reads?.mockRestore(); await h.dispose() }
})

for (const kind of ["unreadable", "malformed", "expired", "foreign", "linked"]) test.skipIf(process.platform === "win32")(`a clear ${["unreadable", "malformed"].includes(kind) ? "names" : "ignores"} a saved conversation this process never used that is ${kind}`, async () => {
  const h = v3Harness()
  let spy: { mockRestore(): void } | undefined
  try {
    await h.client.start()
    const { sessionId: previous } = await h.client.createSession(), path = getSessionFilePath(h.cwd, "other")
    persistSession(h.cwd, previous, "other", undefined, "v3")
    const past = new Date(Date.now() - 25 * 60 * 60 * 1000)
    if (kind === "malformed") fs.writeFileSync(path, "{")
    else if (kind === "linked") { fs.renameSync(path, `${path}.saved`); fs.symlinkSync(`${path}.saved`, path) }
    else {
      fs.chmodSync(path, 0)
      if (kind === "expired") fs.utimesSync(path, past, past)
      const uid = fs.lstatSync(path).uid
      if (kind === "foreign") spy = spyOn(process, "getuid").mockReturnValue(uid + 1)
    }
    const failed: string[] = [], clear = () => replacePersistedSessions(h.cwd, previous, "next", undefined, [], failed)
    if (kind === "foreign") { clear(); expect(failed).toEqual([]); return }
    const result = await h.client.executeCommand(previous, "clear")
    const named = kind === "unreadable" || kind === "malformed"
    expect(result.success).toBe(!named)
    if (named) {
      expect(result.message).toContain("other")
      expect(h.client.getSessionReplacement(previous)).toBe(previous)
      if (kind === "malformed") fs.unlinkSync(path)
      else fs.chmodSync(path, 0o600)
      expect((await h.client.executeCommand(previous, "clear")).success).toBe(true)
    }
  } finally { spy?.mockRestore(); await h.dispose() }
})
