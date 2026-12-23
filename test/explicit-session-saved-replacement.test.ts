import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  getSessionFilePath, loadPersistedSession, loadReplacement, persistReplacement, persistSession
} from "../src/session-storage"
import { affinity, assistant, engines, sessionFixture, turn, user, type Engine } from "./session-choice-fixture"

const prompt = [user("old question"), assistant("old answer"), user("the codeword is zebra")]
const next = [...prompt, assistant("noted"), user("what is the codeword?")]

/** Use an explicit session that Kiro refuses, then go on in another process where it is available again. */
async function replaced(engine: Engine) {
  const h = sessionFixture(engine), refused = new Set(["explicit"])
  h.handle((m, p) => {
    if (m.method !== "session/load" || !refused.has(m.params.sessionId)) return
    p.error(m.id, -32000, `Session not found: ${m.params.sessionId}`)
    return true
  })
  expect((await turn(h.model({ sessionId: "explicit" }), { prompt })).error).toBeUndefined()
  const replacement = h.prompts().at(-1)!.params.sessionId
  await h.client.stop()
  refused.clear()
  const client = h.client.clone(), ready = spyOn(client, "waitForSessionTools").mockResolvedValue(true)
  return { ...h, client, refused, replacement,
    restarted: h.model({ client, sessionId: "explicit" }),
    async dispose() { ready.mockRestore(); await client.stop(); await h.dispose() } }
}

for (const engine of engines) {
  test(`${engine}: a restart goes on with the session that replaced the explicit one, however old`, async () => {
    const h = await replaced(engine), clock = spyOn(Date, "now")
    try {
      clock.mockReturnValue(Date.now() + 30 * 24 * 60 * 60 * 1000)
      expect((await turn(h.restarted, { prompt: next })).error).toBeUndefined()
      const last = h.prompts().at(-1)!.params
      expect(last.sessionId).toBe(h.replacement)
      expect(last.prompt[0].text).toBe("what is the codeword?")
      expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
    } finally { clock.mockRestore(); await h.dispose() }
  })

  test(`${engine}: a replacement that no longer loads is replaced with a replay, not by the explicit session`, async () => {
    const h = await replaced(engine)
    try {
      h.refused.add(h.replacement)
      expect((await turn(h.restarted, { prompt: next })).error).toBeUndefined()
      const last = h.prompts().at(-1)!.params
      expect([h.replacement, "explicit"]).not.toContain(last.sessionId)
      expect(last.prompt[0].text).toContain("User: the codeword is zebra")
      expect(h.log().filter(entry => entry === "load:explicit")).toHaveLength(1)
    } finally { await h.dispose() }
  })

  test(`${engine}: a replacement of another engine is not used`, async () => {
    const h = sessionFixture(engine)
    try {
      persistReplacement(h.cwd, "explicit", { kiroSessionId: "foreign", engine: engine === "v2" ? "v3" : "v2", agentName: "code" })
      expect((await turn(h.model({ sessionId: "explicit" }), { prompt: next })).error).toBeUndefined()
      expect(h.log()[0]).toBe("new")
      expect(h.prompts()[0]!.params.prompt[0].text).toContain("User: the codeword is zebra")
    } finally { await h.dispose() }
  })

  test(`${engine}: a replacement that never got a prompt is not saved`, async () => {
    const h = sessionFixture(engine)
    try {
      h.handle((m, p) => {
        if (m.method === "session/load") { p.error(m.id, -32000, `Session not found: ${m.params.sessionId}`); return true }
      })
      const sent = spyOn(h.client, "prompt").mockRejectedValue(new Error("not sent"))
      await turn(h.model({ sessionId: "explicit" }), { prompt })
      sent.mockRestore()
      const directory = dirname(getSessionFilePath(h.cwd, "x"))
      let names: string[] = []
      try { names = readdirSync(directory) } catch {}
      expect(names.filter(name => name.startsWith("~"))).toEqual([])
    } finally { await h.dispose() }
  })
}

test("no affinity can name the record of an explicit session", async () => {
  const h = sessionFixture("v3")
  try {
    persistReplacement(h.cwd, "explicit", { kiroSessionId: "replacement", engine: "v3" })
    const directory = dirname(getSessionFilePath(h.cwd, "x")), [name] = readdirSync(directory)
    for (const id of ["explicit", "~", name!, name!.slice(0, -5), "_default", `/${name}`, " "]) {
      persistSession(h.cwd, `session of ${id}`, id, undefined, "v3")
      expect(getSessionFilePath(h.cwd, id)).not.toBe(join(directory, name!))
      expect(loadPersistedSession(h.cwd, id)?.kiroSessionId).toBe(`session of ${id}`)
    }
    expect(JSON.parse(readFileSync(join(directory, name!), "utf8")).kiroSessionId).toBe("replacement")
  } finally { await h.dispose() }
})

test("v3: a request with an affinity keeps its own record", async () => {
  const h = await replaced("v3")
  try {
    expect((await turn(h.restarted, { headers: affinity("chat"), prompt: [user("hi")] })).error).toBeUndefined()
    expect(h.log().at(-1)).toBe("prompt:explicit")
  } finally { await h.dispose() }
})

for (const [name, before, after] of [
  ["right before a restart", false, false],
  ["of a replaced session", true, false],
  ["followed by a message", false, true],
] as const) test(`v3: a clear ${name} without an affinity is remembered when the session cannot be loaded`, async () => {
  const h = sessionFixture("v3"), refused = new Set(before ? ["explicit"] : [])
  h.handle((m, p) => {
    if (m.method !== "session/load" || !refused.has(m.params.sessionId)) return
    p.error(m.id, -32000, `Session not found: ${m.params.sessionId}`)
    return true
  })
  const old = [user("BEFORE CLEAR"), assistant("OLD ANSWER")], fresh = [user("AFTER CLEAR"), assistant("NEW ANSWER")]
  const client = h.client.clone()
  try {
    const model = h.model({ sessionId: "explicit" })
    await turn(model, { prompt: old.slice(0, 1) })
    const { data } = await h.client.executeCommand(before ? h.prompts().at(-1)!.params.sessionId : "explicit", "clear") as any
    if (after) await turn(model, { prompt: [...old, ...fresh.slice(0, 1)] })
    await h.client.stop()
    refused.add(data.sessionId)
    const { error, body } = await turn(h.model({ client, sessionId: "explicit" }),
      { prompt: after ? [...old, ...fresh, user("NEXT")] : [...old, user("NEXT")] })
    expect(error).toBeUndefined()
    expect(h.prompts().at(-1)!.params.sessionId).not.toBe("explicit")
    expect(body).not.toContain("BEFORE CLEAR")
    expect(body).toContain("NEXT")
    if (after) expect(body).toContain("AFTER CLEAR")
  } finally { await client.stop(); await h.dispose() }
})

/** An explicit session that was replaced, and optionally a conversation on the same replacement. */
async function replacedAndSaved(shared: boolean) {
  const h = sessionFixture("v3"), hash = createHash("sha256").update("explicit").digest("hex").slice(0, 32)
  const path = join(dirname(getSessionFilePath(h.cwd, "x")), `~${hash}.json`)
  h.handle((m, p) => {
    if (m.method !== "session/load" || m.params.sessionId !== "explicit") return
    p.error(m.id, -32000, "Session not found: explicit")
    return true
  })
  await turn(h.model({ sessionId: "explicit" }), { prompt })
  const session: string = h.prompts().at(-1)!.params.sessionId
  if (shared) persistSession(h.cwd, session, "chat", loadReplacement(h.cwd, "explicit")!.agentName, "v3")
  return { ...h, path, session, clear: () => h.client.executeCommand(session, "clear") }
}

for (const shared of [false, true]) {
  test(`v3: clear moves the record of an explicit session, with a conversation on it=${shared}`, async () => {
    const h = await replacedAndSaved(shared)
    try {
      const result: any = await h.clear()
      expect(result.success).toBe(true)
      expect(loadReplacement(h.cwd, "explicit")).toMatchObject({ kiroSessionId: result.data.sessionId, cleared: true })
      if (shared) expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe(result.data.sessionId)
    } finally { await h.dispose() }
  })

  test(`v3: clear names an explicit session whose record could not be moved, with a conversation on it=${shared}`, async () => {
    const h = await replacedAndSaved(shared), rename = fs.renameSync, before = readFileSync(h.path, "utf8")
    const writes = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === h.path) throw new Error("disk full")
      rename(from, to)
    })
    try {
      const result: any = await h.clear()
      writes.mockRestore()
      expect(result.success).toBe(false)
      expect(result.message).toContain("explicit")
      expect(readFileSync(h.path, "utf8")).toBe(before)
      if (!shared) expect((await h.clear()).success).toBe(true)
    } finally { writes.mockRestore(); await h.dispose() }
  })
}

test("v3: a damaged record of an explicit session does not stop the clear of a conversation", async () => {
  const h = await replacedAndSaved(true)
  try {
    fs.writeFileSync(h.path, "{")
    expect((await h.clear()).success).toBe(true)
  } finally { await h.dispose() }
})

test("v3: a clear that moved no conversation leaves the record of the explicit session alone", async () => {
  const h = await replacedAndSaved(false), before = readFileSync(h.path, "utf8")
  try {
    fs.writeFileSync(getSessionFilePath(h.cwd, "damaged"), "{")
    expect((await h.clear()).success).toBe(false)
    expect(readFileSync(h.path, "utf8")).toBe(before)
  } finally { await h.dispose() }
})

test("an explicit id as long as any affinity has its own record", async () => {
  const h = sessionFixture("v3"), id = "a".repeat(300)
  try {
    persistReplacement(h.cwd, id, { kiroSessionId: "replacement", engine: "v3" })
    persistSession(h.cwd, "conversation", id, undefined, "v3")
    expect(loadReplacement(h.cwd, id)?.kiroSessionId).toBe("replacement")
    expect(loadPersistedSession(h.cwd, id)?.kiroSessionId).toBe("conversation")
  } finally { await h.dispose() }
})
