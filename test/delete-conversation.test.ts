import { afterEach, expect, spyOn, test } from "bun:test"
import * as childProcess from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { dirname, join } from "node:path"
import { ACPClient } from "../src/acp-client"
import { withConversationLocks } from "../src/conversation-lock"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { createKiroAcp, type KiroACPProvider, type KiroACPProviderSettings } from "../src/kiro-acp-provider"
import {
  disownSession, getSessionDir, getSessionFilePath, loadPersistedSession, markDeletedChat, persistPromptHashes, persistSession
} from "../src/session-storage"
import { assistant, echo, engines, user, type Engine } from "./session-choice-fixture"
import { v3Harness, v3Initialize, type FakeACPProcess } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
const unhandled: unknown[] = []
process.on("unhandledRejection", error => { unhandled.push(error) })
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  expect(unhandled.splice(0)).toEqual([])
})

const until = async (done: () => unknown) => {
  for (let waited = 0; !done(); waited++) {
    if (waited > 2000) throw new Error("Waited in vain")
    await Bun.sleep(2)
  }
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32)
const recordName = (host: string, id: string, state = "owned") => `~${hash(host)}.${hash(id)}.${state}.json`
type Headers = Record<string, string>
const own = (id: string): Headers => ({ "x-session-affinity": id, "x-opencode-session-id": id })
const main = own("ses_main"), other = own("ses_other")
const fork: Headers = { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_fork" }
const child: Headers = { "x-session-affinity": "ses_main", "x-opencode-session-id": "ses_child", "x-parent-session-id": "ses_main" }
const one = [user("one")], two = [...one, assistant("ok"), user("two")], three = [...two, assistant("ok"), user("three")]
const summarize = [...one, user("summarize")], title = [user("title")], toolless = { toolless: true }
// No process has an id this high.
const deadPid = 2 ** 30

interface Prompt { session: string; text: string; answer(stopReason?: string): void }
interface Command { file: string; args: string[]; options: any }

/** A provider and a Kiro that keeps its sessions until they are deleted, and a lease for each that is open. */
function chats(engine: Engine, settings: KiroACPProviderSettings = {}) {
  const h = v3Harness({ engine }), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
  const home = join(h.cwd, "kiro"), leases = join(home, "session-leases")
  mkdirSync(leases, { recursive: true })
  const dropping = new Map<string, ReturnType<typeof setTimeout>>()
  const lease = (id: string, content: unknown = { pid: process.pid, hostId: hostname() }) => {
    clearTimeout(dropping.get(id))
    writeFileSync(join(leases, `${id}.lease`), typeof content === "string" ? content : JSON.stringify(content))
  }
  const free = (id: string) => rmSync(join(leases, `${id}.lease`), { force: true })
  const stored = new Set<string>(), lost = new Set<string>(), closed: string[] = [], deleted: string[] = []
  const prompts: Prompt[] = [], commands: Command[] = [], open = new Map<string, Prompt>(), known = new Set<FakeACPProcess>()
  const kiro = {
    deletes: true,
    hold: (_text: string) => false as boolean,
    /** What happens to a cancelled prompt. */
    cancel: (prompt: Prompt) => prompt.answer("cancelled"),
    /** Returns true to leave a request without its usual reply. */
    on: (_message: any, _process: FakeACPProcess) => false as boolean,
    command: undefined as { code: number; stderr: string } | undefined,
    onDelete: (_id: string) => {},
    /** Kiro drops a lease only after it has answered the close. */
    dropLease: (id: string) => { dropping.set(id, setTimeout(() => free(id), 2)) },
  }
  h.handle((message, process) => {
    const session = message.params?.sessionId
    if (!known.has(process)) { known.add(process); process.once("exit", () => { for (const id of process.loaded.keys()) free(id) }) }
    if (message.method === "session/new") message.params.sessionId = randomUUID()
    if (message.method === "session/close") closed.push(session)
    if (message.method === "session/delete") { deleted.push(session); kiro.onDelete(session) }
    if (kiro.on(message, process)) return true
    switch (message.method) {
      case "initialize": {
        if (!process.argv.includes("v3") || !kiro.deletes) return
        const { agentCapabilities } = v3Initialize
        process.reply(message.id, { ...v3Initialize, agentCapabilities: { ...agentCapabilities, sessionCapabilities: { close: {}, delete: {} } } })
        return true
      }
      case "session/new": stored.add(message.params.sessionId); lease(message.params.sessionId); return
      case "session/load":
        if (lost.has(session) || !stored.has(session)) { process.error(message.id, -32000, `Session ${session} not found`); return true }
        lease(session)
        return
      case "session/close": kiro.dropLease(session); return
      case "session/delete": stored.delete(session); process.reply(message.id, {}); return true
      case "session/cancel": { const prompt = open.get(session); if (prompt) kiro.cancel(prompt); return true }
      case "session/prompt": {
        const text = message.params.prompt.map((block: any) => block.text ?? "").join("\n")
        const prompt: Prompt = { session, text, answer(stopReason = "end_turn") {
          if (open.get(session) !== prompt) return
          open.delete(session)
          process.notify("session/update", { sessionId: session, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } })
          process.reply(message.id, { stopReason })
        } }
        open.set(session, prompt); prompts.push(prompt)
        if (!kiro.hold(text)) prompt.answer()
        return true
      }
    }
  })
  const run = spyOn(childProcess, "execFile").mockImplementation(((file: string, args: string[], options: any, done: any) => {
    const id = args[2]!, active = h.processes.some(process => !process.stdout.writableEnded && process.loaded.has(id))
    commands.push({ file, args, options }); kiro.onDelete(id)
    const { code, stderr } = kiro.command ?? (active ? { code: 1, stderr: "Error: Session is active in another process (PID 7)" }
      : stored.delete(id) ? { code: 0, stderr: `Deleted chat session ${id}` } : { code: 1, stderr: `Error: chat session ${id} not found` })
    queueMicrotask(() => done(code ? Object.assign(new Error("Command failed"), { code }) : null, "", stderr))
  }) as any)
  const providers: KiroACPProvider[] = []
  const create = (extra: KiroACPProviderSettings = {}) => {
    const provider = createKiroAcp({
      cwd: h.cwd, engine, agent: "code", stall: { afterMs: 0 }, ...settings, ...extra,
      env: { KIRO_HOME: home, ...settings.env, ...extra.env }
    })
    providers.push(provider)
    return provider
  }
  const records = (host: string, state: string, cwd = h.cwd) => !existsSync(getSessionDir(cwd)) ? [] : readdirSync(getSessionDir(cwd))
    .filter(name => name.startsWith(`~${hash(host)}.`) && name.endsWith(`.${state}.json`))
    .map(name => JSON.parse(readFileSync(join(getSessionDir(cwd), name), "utf8")).id as string)
  const chat = {
    ...h, kiro, home, leases, lease, free, stored, lost, closed, deleted, prompts, commands, create, provider: create(),
    directory: getSessionDir(h.cwd),
    /** What Kiro was asked to delete, on either engine. */
    asked: () => engine === "v3" ? deleted : commands.map(({ args }) => args[2]!),
    files: () => readdirSync(getSessionDir(h.cwd)).sort(),
    owned: (host = "ses_main", cwd?: string) => records(host, "owned", cwd),
    marked: (host = "ses_main", cwd?: string) => records(host, "deleted", cwd),
    write: (file: string, content: string) => writeFileSync(join(getSessionDir(h.cwd), file), content),
    start(prompt: any[], headers: Headers = main, options: { toolless?: boolean; provider?: (id: string) => any } = {}) {
      return (async () => {
        const { stream } = await (options.provider ?? chat.provider)("model")
          .doStream({ prompt, headers, tools: options.toolless ? [] : echo } as any)
        let error: unknown
        for await (const part of stream) if (part.type === "error") error = part.error
        return error
      })()
    },
    /** Send a request that Kiro answers at once, and return the session it used. */
    async ask(...request: Parameters<typeof chat.start>) {
      const count = prompts.length
      expect(await chat.start(...request)).toBeUndefined()
      expect(prompts).toHaveLength(count + 1)
      return prompts.at(-1)!.session
    },
    /** Send a request whose prompt stays open. */
    async keep(...request: Parameters<typeof chat.start>) {
      const count = prompts.length, hold = kiro.hold
      kiro.hold = () => true
      const done = chat.start(...request)
      await until(() => prompts.length > count)
      kiro.hold = hold
      return { prompt: prompts[count]!, async finish() { prompts[count]!.answer(); expect(await done).toBeUndefined() } }
    },
    remove: (sessionId = "ses_main", provider = chat.provider) => provider.deleteConversation!({ sessionId }),
    /** Wait for every attempt that the provider has begun: they run one after the other. */
    async quiet() {
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
      expect(await chat.remove("ses_nobody")).toBe(true)
    },
    /** End kiro-cli and let the next one give its first answer. */
    async next(extra?: KiroACPProviderSettings) {
      await chat.restart(extra)
      await chat.ask(one, other)
      await chat.quiet()
    },
    async restart(extra?: KiroACPProviderSettings) { await chat.provider.shutdown(); chat.provider = create(extra) },
  }
  cleanups.push(async () => {
    for (const prompt of open.values()) prompt.answer("cancelled")
    for (const provider of providers) await provider.shutdown()
    run.mockRestore(); ready.mockRestore(); await h.dispose()
  })
  return chat
}

test("v3: deleting a chat deletes its current and earlier sessions and what was saved for it, and no other chat", async () => {
  const h = chats("v3")
  const first = await h.ask(one), second = await h.ask([user("rewritten"), assistant("ok"), user("two")])
  await h.restart()
  h.lost.add(second)
  const third = await h.ask([user("rewritten"), assistant("ok"), user("two"), assistant("ok"), user("three")]), kept = await h.ask(one, other)
  expect(new Set([first, second, third, kept]).size).toBe(4)
  const path = join(h.directory, recordName("ses_main", first))
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ id: first, engine: "v3", host: "ses_main", key: "ses_main", store: h.home })
  expect(await h.remove()).toBe(true)
  expect(h.deleted.toSorted()).toEqual([first, second, third].sort())
  expect(h.files()).toEqual([recordName("ses_other", kept), "ses_other.json", "ses_other.prompt.json"].sort())
  // The open one is closed first.
  expect(h.processes.flatMap(p => p.messages).filter(m => m.params?.sessionId === third && /close|delete/.test(m.method)).map(m => m.method))
    .toEqual(["session/close", "session/delete"])
  expect(await h.ask(two, other)).toBe(kept)
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toHaveLength(3)
  expect(h.commands).toEqual([])
})

test("v2: the running kiro-cli keeps its sessions, and the first answer of the next one deletes them", async () => {
  const h = chats("v2", { env: { EXTRA: "1" } })
  const session = await h.ask(one), named = await h.ask(title, main, toolless), kept = await h.ask(one, other)
  for (const prompt of [two, three]) await h.ask(prompt)
  await h.quiet()
  expect(h.commands).toEqual([])
  expect(await h.remove()).toBe(true)
  expect(h.commands.map(({ args }) => args).sort()).toEqual([session, named].map(id => ["chat", "--delete-session", id, "--session-source", "v2"]).sort())
  const { file, options } = h.commands[0]!
  expect(file).toBe(h.spawn.mock.calls[0]![0])
  expect(options.env).toEqual({ ...process.env, KIRO_HOME: h.home, EXTRA: "1" })
  expect(options).toMatchObject({ windowsHide: true, timeout: 10_000 })
  expect(options.cwd).not.toBe(process.cwd())
  expect(options.cwd).not.toStartWith(h.cwd)
  expect(h.marked().sort()).toEqual([session, named].sort())
  expect(h.files().filter(name => name.startsWith("ses_"))).toEqual(["ses_other.json", "ses_other.prompt.json"])
  await h.restart()
  h.commands.length = 0
  expect(await h.ask(two, other)).toBe(kept)
  await h.quiet()
  expect(h.asked().sort()).toEqual([session, named].sort())
  expect(h.marked()).toEqual([])
  expect([...h.stored]).toEqual([kept])
})

for (const [name, command, gone] of [
  ["an unknown session", undefined, true],
  ["a session of another process", { code: 1, stderr: "Error: Session is active in another process (PID 7)" }, false],
  ["a logged-out user", { code: 1, stderr: "Not logged in, please run kiro-cli login" }, false],
  ["a kiro-cli without the command", { code: 2, stderr: "error: unexpected argument '--session-source' found" }, false],
] as const) test(`v2: ${name} counts as deleted: ${gone}`, async () => {
  const h = chats("v2"), session = await h.ask(one)
  await h.next()
  h.stored.delete(session)
  h.kiro.command = command && { ...command }
  expect(await h.remove()).toBe(true)
  expect(h.commands).toHaveLength(1)
  expect(h.marked()).toEqual(gone ? [] : [session])
})

test("v2: what is left is tried once after each start, not after every answer", async () => {
  const h = chats("v2")
  await h.ask(one)
  await h.restart()
  await h.remove()
  h.kiro.command = { code: 1, stderr: "Not logged in, please run kiro-cli login" }
  for (const prompt of [one, two, three]) { await h.ask(prompt, other); await h.quiet() }
  expect(h.commands).toHaveLength(1)
  h.kiro.command = undefined
  await h.next()
  expect(h.commands).toHaveLength(2)
  expect(h.marked()).toEqual([])
})

for (const engine of engines) {
  test(`${engine}: without a running kiro-cli a chat is only marked, and the first answer of the next start deletes it`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.restart()
    const processes = h.processes.length
    expect(await h.remove()).toBe(true)
    expect([h.owned(), h.marked()]).toEqual([[], [session]])
    expect(h.files()).toEqual([recordName("ses_main", session, "deleted")])
    expect(h.processes).toHaveLength(processes)
    const turn = await h.keep(one, other)
    await h.ask(title, other, toolless)
    await h.ask(one, { ...child, "x-parent-session-id": "ses_other" })
    // A title or a subagent says nothing about the main process.
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
    expect(h.asked()).not.toContain(session)
    await turn.finish()
    await h.quiet()
    expect(h.asked()).toContain(session)
    expect(h.stored.has(session)).toBe(false)
    expect(h.marked()).toEqual([])
  })

  test(`${engine}: a chat that is used again after its deletion keeps its new sessions`, async () => {
    const h = chats(engine), old = await h.ask(one)
    await h.restart()
    await h.remove()
    const current = await h.ask(two), rewritten = await h.ask([user("rewritten")])
    await h.next()
    expect(await h.ask([user("rewritten"), assistant("ok"), user("two")])).toBe(rewritten)
    expect(h.asked()).toEqual([old])
    expect(h.owned().sort()).toEqual([current, rewritten].sort())
  })

  for (const which of ["source", "fork"] as const) test(`${engine}: deleting the ${which} leaves the other one its session, also after a restart`, async () => {
    const h = chats(engine), sessions = { source: await h.ask(one), fork: await h.ask([...one, assistant("ok"), user("fork")], fork) }
    await h.next()
    expect(sessions.source).not.toBe(sessions.fork)
    expect(await h.remove(which === "source" ? "ses_main" : "ses_fork")).toBe(true)
    expect(h.asked()).toEqual([sessions[which]])
    await h.restart()
    if (which === "source") {
      expect(await h.ask([...one, assistant("ok"), user("fork"), assistant("ok"), user("more")], fork)).toBe(sessions.fork)
      expect(h.prompts.at(-1)!.text).toBe("more")
    } else expect(await h.ask(two)).toBe(sessions.source)
    expect(h.files().filter(name => name.includes("fork"))).toHaveLength(which === "source" ? 3 : 0)
  })

  test(`${engine}: a subagent is a chat of its own`, async () => {
    const h = chats(engine), parent = await h.ask(one), session = await h.ask(one, child)
    await h.next()
    expect(await h.remove("ses_child")).toBe(true)
    expect(h.asked()).toEqual([session])
    expect(h.owned()).toEqual([parent])
    expect(await h.ask(two)).toBe(parent)
  })

  for (const by of ["a provider", "a model"]) test(`${engine}: an explicit session of ${by} is never deleted, even one that was created for the chat`, async () => {
    const h = chats(engine), created = await h.ask(one)
    if (by === "a provider") {
      await h.restart({ sessionId: created })
      expect(h.owned()).toEqual([])
      expect(await h.ask(two)).toBe(created)
    } else {
      await h.restart()
      new KiroACPLanguageModel("model", { client: h.provider.getClient(), sessionId: created })
    }
    expect(await h.remove()).toBe(true)
    await h.next()
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
    expect(h.files().filter(name => name.includes("ses_main"))).toEqual([])
  })

  test(`${engine}: an explicit session of another workspace is taken out of the records too`, async () => {
    const h = chats(engine), created = await h.ask(one)
    h.create({ cwd: dirname(h.cwd), sessionId: created })
    expect(h.owned()).toEqual([])
  })

  for (const failing of ["readdirSync", "unlinkSync"] as const) test(`${engine}: a disk error in ${failing} does not expose an explicit session, and is made up for`, async () => {
    const h = chats(engine), created = await h.ask(one), kept = await h.ask([user("rewritten")])
    await h.restart()
    const broken = spyOn(fs, failing).mockImplementation(() => { throw Object.assign(new Error("Disk"), { code: "EIO" }) })
    try { disownSession(created) } finally { broken.mockRestore() }
    expect(h.owned()).toContain(created)
    await h.ask(one, other)
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([kept])
    expect(h.marked()).toEqual([created])
    disownSession(created)
    expect(h.marked()).toEqual([])
  })

  test(`${engine}: a session that the host takes over between the mark and the attempt does not come back`, async () => {
    const h = chats(engine), created = await h.ask(one)
    await h.next()
    const removing = h.remove()
    expect(h.marked()).toEqual([created])
    // Another process may still see the file under its old name.
    disownSession(created)
    markDeletedChat("ses_main")
    expect(await removing).toBe(true)
    expect(h.asked()).toEqual([])
    expect([h.owned(), h.marked()]).toEqual([[], []])
  })

  for (const [name, write] of Object.entries({
    "an expired conversation": (id: string) => ({ file: "neighbour.json", text: JSON.stringify({ kiroSessionId: id, lastUsed: 1, affinityId: "neighbour" }) }),
    "an explicit id": (id: string) => ({ file: `~${"a".repeat(32)}.json`, text: JSON.stringify({ kiroSessionId: id, lastUsed: 1, supersededSessionId: "explicit" }) }),
    "another chat": (id: string) => ({ file: recordName("ses_x", id), text: JSON.stringify({ id, engine, host: "ses_x" }) }),
    "an empty file": () => ({ file: "damaged.json", text: "" }),
    "a file cut off in the id": (id: string) => ({ file: "damaged.json", text: `{"kiroSessionId":"${id.slice(0, 9)}` }),
  })) test(`${engine}: a session that ${name} may name is kept, and goes when it does not any more`, async () => {
    const h = chats(engine), shared = await h.ask(one)
    await h.next()
    const { file, text } = write(shared)
    h.write(file, text)
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
    expect(h.marked()).toEqual([shared])
    rmSync(join(h.directory, file))
    await h.next()
    expect(h.asked()).toEqual([shared])
  })

  test(`${engine}: nothing is deleted while a record cannot be read`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.next()
    symlinkSync(join(h.cwd, "missing"), join(h.directory, "link.json"))
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
    expect(h.marked()).toEqual([session])
  })

  test(`${engine}: a record that is written while the deletion waits for its turn keeps the session`, async () => {
    const h = chats(engine), first = await h.ask(one), second = await h.ask(one, own("ses_second"))
    await h.next()
    h.kiro.onDelete = () => h.write("late.json", JSON.stringify({ kiroSessionId: first }))
    await Promise.all([h.remove("ses_second"), h.remove()])
    expect(h.asked()).toEqual([second])
    expect(h.marked()).toEqual([first])
  })

  test(`${engine}: a request without a host session or an affinity is not recorded`, async () => {
    const h = chats(engine), anonymous = { "x-session-affinity": "ses_main" }
    await h.ask(one, anonymous)
    await h.ask(one, { ...anonymous, "x-opencode-session-id": "" })
    await h.ask(title, anonymous, toolless)
    await h.ask(one, { "x-opencode-session-id": "ses_main" })
    expect(h.files().filter(name => name.startsWith("~"))).toEqual([])
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
  })

  test(`${engine}: a chat from before the records loses what was saved, and its session stays`, async () => {
    const h = chats(engine)
    for (const key of ["ses_main", "ses_main:ephemeral", "ses_foreign", "ses_unnamed"]) persistSession(h.cwd, `old-${key}`, key, "code", engine)
    for (const key of ["ses_main", "ses_foreign", "ses_unnamed"]) persistPromptHashes(h.cwd, key, ["hash"])
    for (const key of ["ses_main", "ses_foreign"]) {
      const path = getSessionFilePath(h.cwd, key).replace(/\.json$/, ".prompt.json")
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), hostSessionId: "ses_main" }))
    }
    for (const id of ["ses_main", "ses_foreign", "ses_unnamed"]) expect(await h.remove(id)).toBe(true)
    expect(h.files()).toEqual(["ses_foreign.json", "ses_foreign.prompt.json", "ses_unnamed.json", "ses_unnamed.prompt.json"])
    expect(h.asked()).toEqual([])
    expect(h.processes).toEqual([])
  })

  test(`${engine}: a session that was only loaded is not recorded`, async () => {
    const h = chats(engine), session = await h.ask(one)
    rmSync(join(h.directory, recordName("ses_main", session)))
    await h.next()
    expect(await h.ask(two)).toBe(session)
    expect(h.owned()).toEqual([])
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
  })

  test(`${engine}: a mapping that names another host session is kept, and so is the session`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.next()
    const path = getSessionFilePath(h.cwd, "ses_main").replace(/\.json$/, ".prompt.json")
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), hostSessionId: "ses_x" }))
    expect(await h.remove()).toBe(true)
    expect(loadPersistedSession(h.cwd, "ses_main")?.kiroSessionId).toBe(session)
    expect(readFileSync(path, "utf8")).toContain("ses_x")
    expect(h.asked()).toEqual([])
  })

  for (const [name, change] of Object.entries({
    "that is damaged": () => "{", "of another host session": (record: any) => ({ ...record, host: "ses_x" }),
    "of another session": (record: any) => ({ ...record, id: randomUUID() }), "without an engine": (record: any) => ({ ...record, engine: undefined }),
    "with an engine nobody knows": (record: any) => ({ ...record, engine: "v4" }),
  })) test(`${engine}: a record ${name} keeps the session, and the call says so`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.next()
    const name = recordName("ses_main", session), changed = change(JSON.parse(readFileSync(join(h.directory, name), "utf8")))
    h.write(name, typeof changed === "string" ? changed : JSON.stringify(changed))
    expect(await h.remove()).toBe(false)
    expect(h.asked()).toEqual([])
    expect(h.files()).toContain(recordName("ses_main", session, "deleted"))
  })

  test(`${engine}: a session of another Kiro home is kept until that one is used again`, async () => {
    const h = chats(engine), session = await h.ask(one), elsewhere = join(h.cwd, "elsewhere")
    mkdirSync(join(elsewhere, "session-leases"), { recursive: true })
    await h.next({ env: { KIRO_HOME: elsewhere } })
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
    expect(h.marked()).toEqual([session])
    await h.next()
    expect(h.asked()).toEqual([session])
  })

  test(`${engine}: a chat that is deleted while its session is created is deleted after the next start`, async () => {
    const h = chats(engine)
    let create: (() => void) | undefined
    await h.ask(one, other)
    h.kiro.on = (message, process) => {
      if (message.method !== "session/new" || create) return false
      create = () => { process.stdin.write(JSON.stringify(message) + "\n") }
      return true
    }
    const turn = h.start(one)
    await until(() => create)
    expect(await h.remove()).toBe(true)
    create!()
    expect(await turn).toBeUndefined()
    const { session } = h.prompts.at(-1)!
    expect([h.owned(), h.marked()]).toEqual([[], [session]])
    await h.next()
    expect(h.asked()).toEqual([session])
    // The next request of the chat is a new use of it.
    const again = await h.ask(two)
    expect(h.owned()).toEqual([again])
  })

  test(`${engine}: a chat that is deleted while its session is loaded is deleted after the next start`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.next()
    let load: (() => void) | undefined
    h.kiro.on = (message, process) => {
      if (message.method !== "session/load" || load) return false
      load = () => { process.stdin.write(JSON.stringify(message) + "\n") }
      return true
    }
    const turn = h.start(two)
    await until(() => load)
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([])
    load!()
    expect(await turn).toBeUndefined()
    expect(h.prompts.at(-1)!.session).toBe(session)
    expect(h.files()).toContain("ses_main.json")
    await h.next()
    expect(h.asked()).toEqual([session])
    expect(h.files()).not.toContain("ses_main.json")
  })

  test(`${engine}: a session that cannot be recorded does not fail the turn, but the deletion says so`, async () => {
    const h = chats(engine), rename = fs.renameSync, host = `ses_${randomUUID()}`
    const broken = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).includes(`${hash(host)}.`)) throw Object.assign(new Error("Full"), { code: "ENOSPC" })
      rename(from, to)
    })
    try { await h.ask(one, own(host)) } finally { broken.mockRestore() }
    expect(await h.remove(host)).toBe(false)
    expect(h.asked()).toEqual([])
  })

  for (const failing of ["renameSync", "readdirSync"] as const) test(`${engine}: a failed mark in ${failing} is reported and deletes nothing`, async () => {
    const h = chats(engine), session = await h.ask(one)
    await h.next()
    const broken = spyOn(fs, failing).mockImplementation(() => { throw Object.assign(new Error("Disk"), { code: "EIO" }) })
    let removing: Promise<boolean>
    try { removing = h.remove() } finally { broken.mockRestore() }
    expect(await removing).toBe(false)
    expect(h.asked()).toEqual([])
    expect(h.owned()).toEqual([session])
  })

  test(`${engine}: a chat that moved is marked in its former directory and deleted after the next start there`, async () => {
    const h = chats(engine), former = mkdtempSync(join(h.cwd, "former-"))
    const before = h.create({ cwd: former }), old = await h.ask(one, main, { provider: before })
    await before.shutdown()
    const path = getSessionFilePath(former, "ses_main")
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastUsed: Date.now() - 25 * 60 * 60 * 1000 }))
    const current = await h.ask(two)
    await h.next()
    expect(await h.remove()).toBe(true)
    expect(h.asked()).toEqual([current])
    expect(h.marked("ses_main", former)).toEqual([old])
    await h.next({ cwd: former })
    expect(h.asked()).toEqual([current, old])
    expect(existsSync(path)).toBe(false)
  })
}

test("v3: a session with a running turn is kept until the next start", async () => {
  const h = chats("v3"), turn = await h.keep(one)
  expect(await h.remove()).toBe(true)
  expect([h.deleted, h.closed.includes(turn.prompt.session)]).toEqual([[], false])
  await turn.finish()
  await h.next()
  expect(h.deleted).toEqual([turn.prompt.session])
})

test("v3: a tool call that waits for the host keeps the session", async () => {
  const h = chats("v3"), session = await h.ask(one), client = h.provider.getClient(), ipc = client.getIPCServer()!
  const path = client.getSessionToolsFilePath(session), waiting = spyOn(ipc as any, "hasPendingLane").mockImplementation(lane => lane === path)
  expect(await h.remove()).toBe(true)
  expect([h.deleted, h.closed.includes(session), h.marked()]).toEqual([[], false, [session]])
  waiting.mockRestore()
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toEqual([session])
})

test("v3: a compaction keeps the session", async () => {
  const h = chats("v3"), session = await h.ask(one)
  let finish: (() => void) | undefined
  h.kiro.on = (message, process) => {
    if (message.method === "_kiro/session/compact") finish = () => process.reply(message.id, { success: true })
    return message.method === "_kiro/session/compact"
  }
  const compacting = h.provider.getClient().executeCommand(session, "compact")
  await until(() => finish)
  expect(await h.remove()).toBe(true)
  expect([h.deleted, h.closed.includes(session)]).toEqual([[], false])
  finish!()
  expect((await compacting).success).toBe(true)
})

test("v3: a request that is still being set up keeps every session of its chat, whoever sends it", async () => {
  const h = chats("v3"), session = await h.ask(one)
  await h.restart()
  await h.ask(one, other)
  const second = h.create({ cwd: mkdtempSync(join(h.cwd, "second-")) })
  let release = () => {}
  h.kiro.on = (message, process) => {
    if (message.method !== "initialize") return false
    release = () => { h.kiro.on = () => false; process.stdin.write(JSON.stringify(message) + "\n") }
    return true
  }
  // Its kiro-cli is only starting, so nothing but the request tells of it.
  const processes = h.processes.length, turn = h.start(two, main, { provider: second })
  await until(() => h.processes.length > processes && h.processes.at(-1)!.messages.length)
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toEqual([])
  release()
  expect(await turn).toBeUndefined()
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toContain(session)
})

for (const [name, open] of Object.entries({
  "another provider": (h: ReturnType<typeof chats>) => h.create(),
  "a provider in another workspace": (h: ReturnType<typeof chats>) => h.create({ cwd: mkdtempSync(join(h.cwd, "second-")) }),
})) test(`v3: a session that ${name} has open is kept until that one ends`, async () => {
  const h = chats("v3"), session = await h.ask(one)
  await h.next()
  const second = open(h), client = second.getClient()
  await client.start()
  await client.loadSession(session)
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toEqual([])
  await second.shutdown()
  await h.next()
  expect(h.deleted).toEqual([session])
})

test("v3: a session that a subagent process has open is kept until that one ends", async () => {
  const h = chats("v3"), session = await h.ask(one, child)
  await h.ask(one, other)
  expect(await h.remove("ses_child")).toBe(true)
  expect([h.deleted, h.closed.includes(session)]).toEqual([[], false])
  await h.next()
  expect(h.deleted).toEqual([session])
})

for (const [name, lease, gone] of [
  ["of a living process", { pid: process.pid, hostId: hostname() }, false],
  ["of a dead process", { pid: deadPid, hostId: hostname() }, true],
  ["of a dead process on another computer", { pid: deadPid, hostId: `not-${hostname()}` }, false],
  ["without a process", { hostId: hostname() }, false],
  ["of a process group", { pid: -deadPid, hostId: hostname() }, false],
  ["that is damaged", `{"pid":${deadPid},"hostId":"`, false],
  ["that is empty", "null", false],
  ["in a directory that is missing", undefined, false],
] as const) test(`v3: with a lease ${name} the session is deleted: ${gone}`, async () => {
  const h = chats("v3"), session = await h.ask(one)
  await h.next()
  if (lease) h.lease(session, lease)
  else rmSync(h.leases, { recursive: true })
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toEqual(gone ? [session] : [])
  expect(h.marked()).toEqual(gone ? [] : [session])
})

/** Count the looks at the lease of a session; `meanwhile` runs after the first one. */
function leaseReads(id: string, meanwhile = () => {}) {
  const lstat = fs.lstatSync
  let count = 0
  const spy = spyOn(fs, "lstatSync").mockImplementation(((path: any, ...rest: any[]) => {
    if (String(path).endsWith(`${id}.lease`) && count++ === 0) queueMicrotask(meanwhile)
    return (lstat as any)(path, ...rest)
  }) as any)
  cleanups.push(() => spy.mockRestore())
  return () => count
}

test("v3: a lease that stays after the close keeps the session after a few looks", async () => {
  const h = chats("v3"), session = await h.ask(one), reads = leaseReads(session)
  h.kiro.dropLease = () => {}
  expect(await h.remove()).toBe(true)
  expect(h.closed).toContain(session)
  expect(reads()).toBe(6)
  expect([h.deleted, h.marked()]).toEqual([[], [session]])
})

for (const [name, change] of Object.entries({
  "a record names": (h: ReturnType<typeof chats>, id: string) => h.write("late.json", JSON.stringify({ kiroSessionId: id })),
  "the host takes over": (_h: ReturnType<typeof chats>, id: string) => disownSession(id),
})) test(`v3: a session that ${name} while its lease is waited for is kept`, async () => {
  const h = chats("v3"), session = await h.ask(one)
  h.kiro.dropLease = () => {}
  const reads = leaseReads(session, () => { change(h, session); h.free(session) })
  expect(await h.remove()).toBe(true)
  expect(h.closed).toContain(session)
  expect(reads()).toBe(1)
  expect(h.deleted).toEqual([])
})

test("v3: a session that Kiro did not close is not deleted", async () => {
  const h = chats("v3"), session = await h.ask(one)
  h.kiro.on = (message, process) => { if (message.method === "session/close") process.error(message.id, -32603, "Busy"); return message.method === "session/close" }
  expect(await h.remove()).toBe(true)
  expect(h.closed).toContain(session)
  expect(h.deleted).toEqual([])
})

test("v3: a session that the host takes over while it is closed is not deleted", async () => {
  const h = chats("v3"), session = await h.ask(one)
  h.kiro.on = message => {
    if (message.method === "session/close" && message.params.sessionId === session)
      new KiroACPLanguageModel("model", { client: h.provider.getClient(), sessionId: session })
    return false
  }
  expect(await h.remove()).toBe(true)
  expect(h.closed).toContain(session)
  expect(h.deleted).toEqual([])
})

test("v3: a cancelled turn is waited for", async () => {
  const h = chats("v3"), turn = await h.keep(one)
  let cancelled = false
  h.kiro.cancel = () => { cancelled = true }
  expect(h.provider.cancelTurn({ sessionId: "ses_main" })).toBe(true)
  await until(() => cancelled)
  let removed = false
  const removing = h.remove().then(value => { removed = true; return value })
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  expect([removed, h.deleted]).toEqual([false, []])
  turn.prompt.answer("cancelled")
  expect(await removing).toBe(true)
  expect(h.deleted).toEqual([turn.prompt.session])
})

test("v3: without the delete capability sessions stay open, and helpers are only closed", async () => {
  const h = chats("v3")
  h.kiro.deletes = false
  const session = await h.ask(one), named = await h.ask(title, main, toolless)
  await until(() => h.closed.includes(named))
  expect(await h.remove()).toBe(true)
  expect([h.deleted, h.closed.includes(session)]).toEqual([[], false])
  expect(h.marked().sort()).toEqual([session, named].sort())
})

test("v3: a cleared chat is deleted with the session that replaced it", async () => {
  const h = chats("v3"), first = await h.ask(one)
  const { success, data } = await h.provider.getClient().executeCommand(first, "clear"), ids = [first, data!.sessionId as string].sort()
  expect(success).toBe(true)
  expect(h.owned().sort()).toEqual(ids)
  expect(await h.remove()).toBe(true)
  expect(h.deleted.toSorted()).toEqual(ids)
})

test("v3: a title and a summary beside a turn are deleted after use", async () => {
  const h = chats("v3"), turn = await h.keep(one), named = await h.ask(title, main, toolless)
  await until(() => h.deleted.includes(named))
  const summary = await h.ask(summarize)
  expect(summary).not.toBe(turn.prompt.session)
  await until(() => h.deleted.includes(summary))
  await h.quiet()
  expect(h.deleted).toEqual([named, summary])
  expect(h.closed).toEqual(expect.arrayContaining([named, summary]))
  expect(loadPersistedSession(h.cwd, "ses_main:ephemeral")).toBeNull()
  expect([h.owned(), h.marked()]).toEqual([[turn.prompt.session], []])
  await turn.finish()
  expect(await h.ask(two)).toBe(turn.prompt.session)
})

test("v3: a helper that another record names, or that was cancelled, is treated like any other session", async () => {
  const h = chats("v3"), turn = await h.keep(one), shared = await h.keep(summarize)
  h.write("neighbour.json", JSON.stringify({ kiroSessionId: shared.prompt.session }))
  await shared.finish()
  await until(() => h.marked().length)
  await h.quiet()
  expect(h.deleted).toEqual([])
  expect(h.marked()).toEqual([shared.prompt.session])
  rmSync(join(h.directory, "neighbour.json"))
  const cancelled = await h.keep(summarize)
  h.kiro.cancel = () => {}
  h.provider.cancelTurn({ sessionId: "ses_main" })
  await until(() => h.deleted.length)
  expect(h.deleted).toEqual([cancelled.prompt.session])
  turn.prompt.answer("cancelled")
  await h.next()
  expect(h.deleted).toEqual([cancelled.prompt.session, shared.prompt.session])
})

test("v3: a chat without tools, and a summary of one with tools, keep their session until the chat is deleted", async () => {
  const h = chats("v3"), session = await h.ask(one, main, toolless)
  expect(await h.ask(two, main, toolless)).toBe(session)
  await h.ask(one)
  expect(await h.ask(three, main, toolless)).toBe(session)
  await h.ask(one, other)
  const summary = await h.ask(two, other, toolless)
  await h.quiet()
  expect(h.deleted).toEqual([])
  expect(h.owned("ses_other")).toContain(summary)
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toHaveLength(2)
})

test("v3: the chat job:ephemeral is no title of the chat job", async () => {
  const h = chats("v3"), job = await h.ask(one, own("job")), ephemeral = await h.ask(one, own("job:ephemeral"))
  const untitled = await h.ask(one, own("job:ephemeral:ephemeral"), toolless)
  await h.quiet()
  expect([h.closed.includes(ephemeral), h.closed.includes(untitled), h.deleted]).toEqual([false, false, []])
  expect(await h.remove("job")).toBe(true)
  expect(h.deleted).toEqual([job])
  expect(await h.ask(two, own("job:ephemeral"))).toBe(ephemeral)
})

test("v3: a title is kept with its chat when the chat's own session is not recorded for the same host session", async () => {
  const h = chats("v3"), session = await h.ask(one)
  rmSync(join(h.directory, recordName("ses_main", session)))
  const named = await h.ask(title, main, toolless)
  await h.quiet()
  expect([h.closed.includes(named), h.deleted, h.owned()]).toEqual([false, [], [named]])
})

test("v3: a request that waited while its chat was deleted leaves only a marked session, also on the client for titles", async () => {
  const h = chats("v3")
  let release = () => {}
  void withConversationLocks(h.provider.getClient(), ["affinity:ses_main:ephemeral"], () => new Promise<void>(resolve => { release = resolve }))
  const turn = h.start(title, main, toolless)
  expect(await h.remove()).toBe(true)
  expect(h.processes).toEqual([])
  release()
  expect(await turn).toBeUndefined()
  expect([h.owned(), h.marked()]).toEqual([[], [h.prompts[0]!.session]])
})

test("v3: a session that is being loaded outside a request is kept", async () => {
  const h = chats("v3"), session = await h.ask(one)
  await h.next()
  let release: (() => void) | undefined
  h.kiro.on = (message, process) => {
    if (message.method !== "session/load" || release) return false
    release = () => { process.stdin.write(JSON.stringify(message) + "\n") }
    return true
  }
  const loading = h.provider.getClient().loadSession(session)
  await until(() => release)
  expect(await h.remove()).toBe(true)
  expect([h.deleted, h.closed.includes(session)]).toEqual([[], true])
  release!()
  expect((await loading).sessionId).toBe(session)
})

test("v3: a session that another process takes over while it is closed is not deleted", async () => {
  const h = chats("v3"), session = await h.ask(one)
  h.kiro.on = message => {
    if (message.method === "session/close" && message.params.sessionId === session) rmSync(join(h.directory, recordName("ses_main", session, "deleted")))
    return false
  }
  expect(await h.remove()).toBe(true)
  expect(h.closed).toContain(session)
  expect(h.deleted).toEqual([])
})

test("v3: helpers of calls without a host session, or taken over as an explicit session, are only closed", async () => {
  const h = chats("v3"), anonymous = { "x-session-affinity": "ses_main" }
  const turn = await h.keep(one, anonymous), summary = await h.ask(summarize, anonymous), alone = await h.ask(one, {})
  const running = await h.keep(one, other), helper = await h.keep(summarize, other)
  h.create({ sessionId: helper.prompt.session })
  await helper.finish()
  await until(() => [summary, alone, helper.prompt.session].every(id => h.closed.includes(id)))
  const named = await h.ask(title, anonymous, toolless)
  await h.quiet()
  expect(h.deleted).toEqual([])
  expect(h.closed).not.toContain(named)
  for (const open of [turn, running]) await open.finish()
})

test("v3: a model without a provider only closes its helpers, and leaves a title open", async () => {
  const h = chats("v3"), model = new KiroACPLanguageModel("model", { client: h.provider.getClient(), affinityPrompts: new Map(), stall: { afterMs: 0 } })
  const provider = () => model, turn = await h.keep(one, main, { provider }), summary = await h.ask(summarize, main, { provider })
  await until(() => h.closed.includes(summary))
  const named = await h.ask(title, main, { provider, toolless: true })
  await h.quiet()
  expect([h.deleted, h.closed.includes(named), h.marked()]).toEqual([[], false, []])
  await turn.finish()
})

for (const outcome of ["hangs", "fails"]) test(`v3: answers finish while a delete ${outcome}, and what is left is tried again`, async () => {
  const h = chats("v3"), turn = await h.keep(one), requests: Array<() => void> = []
  h.kiro.on = (message, process) => {
    if (message.method !== "session/delete") return false
    const fail = () => process.error(message.id, -32603, "Busy")
    if (outcome === "fails") fail(); else requests.push(fail)
    return true
  }
  const summary = await h.ask(summarize)
  await until(() => h.deleted.length)
  const named = await h.ask(title, main, toolless)
  await turn.finish()
  expect(await h.ask(two)).toBe(turn.prompt.session)
  // Every answer came while the first delete was still open.
  expect(requests).toHaveLength(outcome === "hangs" ? 1 : 0)
  await until(() => h.marked().length === 2)
  requests[0]?.()
  h.kiro.on = () => false
  await h.next()
  expect(h.marked()).toEqual([])
  expect(new Set(h.deleted)).toEqual(new Set([summary, named]))
})

test("v2: answers finish while a later attempt hangs", async () => {
  const h = chats("v2"), session = await h.ask(one)
  await h.restart()
  await h.remove()
  let finish: (() => void) | undefined
  const run = spyOn(childProcess, "execFile").mockImplementation(((...args: any[]) => { finish = () => args.at(-1)(new Error("Killed"), "", "") }) as any)
  try {
    await h.ask(one, other)
    await until(() => finish)
    await h.ask(two, other)
    expect(h.marked()).toEqual([session])
    finish!()
    await h.quiet()
    expect(h.marked()).toEqual([session])
  } finally { run.mockRestore() }
})

test("v3: a stop during a delete settles it, and the mark stays", async () => {
  const h = chats("v3"), session = await h.ask(one)
  h.kiro.on = message => message.method === "session/delete"
  const removing = h.remove()
  await until(() => h.deleted.length)
  await h.provider.shutdown()
  expect(await removing).toBe(true)
  expect(h.marked()).toEqual([session])
  expect(await h.remove()).toBe(true)
  expect(h.deleted).toEqual([session])
})

test("v3: a chat of nobody is deleted without a process or a file", async () => {
  const h = chats("v3")
  mkdirSync(h.directory, { recursive: true })
  expect(await h.remove("ses_nobody")).toBe(true)
  expect(h.files()).toEqual([])
  expect(h.processes).toEqual([])
})
