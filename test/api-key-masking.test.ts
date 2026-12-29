import { afterEach, expect, spyOn, test } from "bun:test"
import * as cp from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { effectiveApiKey, maskApiKey, rememberApiKey } from "../src/api-key"
import { verifyAuth, verifyAuthAsync } from "../src/kiro-auth"
import { engineFor } from "../src/kiro-engine"
import * as hints from "../src/kiro-log-hint"
import { engines, sessionFixture, turn, user } from "./session-choice-fixture"

const key = "made-up-key-0123456789", mask = "[redacted]"
const cleanup: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

function setVariable(name: string, value: string | undefined) {
  const previous = process.env[name]
  cleanup.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  if (value === undefined) delete process.env[name]; else process.env[name] = value
}

function fixture(engine: (typeof engines)[number], env: Record<string, string> | undefined = { KIRO_API_KEY: key }) {
  const h = sessionFixture(engine, { env })
  cleanup.push(() => h.dispose())
  return h
}

/** Give the client a log of its own, in place of the one that all kiro-cli v2 processes of the user share. */
function stallLog(h: ReturnType<typeof sessionFixture>, engine: (typeof engines)[number], message: string) {
  const path = join(h.cwd, "kiro.log"), format = engine === "v2" ? "text" : "jsonl"
  // Later than any prompt of the test, so it can be written before one starts.
  const timestamp = new Date(Date.now() + 600_000).toISOString()
  writeFileSync(path, (engine === "v2" ? `${timestamp} ERROR ${message}` : JSON.stringify({ timestamp, level: "ERROR", message })) + "\n")
  const log = engine === "v2"
    ? spyOn(engineFor(h.client), "stallLog").mockReturnValue({ path, format })
    : spyOn(h.client, "getStallLog").mockReturnValue({ path, format })
  const read = spyOn(hints, "readStallHintDetail")
  cleanup.push(() => { log.mockRestore(); read.mockRestore() })
  return {
    /** Resolves once the SDK has read the log and used the result. */
    async read() {
      while (!read.mock.results.length) await Bun.sleep(1)
      const detail = await read.mock.results[0]!.value
      await new Promise(setImmediate)
      return detail
    },
  }
}

const failure = (promise: Promise<unknown>): Promise<any> => promise.then(() => undefined, error => error)

test("the override decides which key is in effect, and a blank one means none", () => {
  setVariable("KIRO_API_KEY", undefined)
  expect(effectiveApiKey()).toBeUndefined()
  expect(effectiveApiKey({ KIRO_API_KEY: ` ${key}\n` })).toBe(key)
  setVariable("KIRO_API_KEY", key)
  expect(effectiveApiKey({ OTHER: "x" })).toBe(key)
  expect(effectiveApiKey({ KIRO_API_KEY: "another-key" })).toBe("another-key")
  for (const blank of ["", " \t"]) expect(effectiveApiKey({ KIRO_API_KEY: blank })).toBeUndefined()
})

test("without a key or with a very short one the value stays the same object", () => {
  const value = { text: "a model and a key", nested: [{ text: key }] }
  for (const none of [undefined, "", "a", "key", "1234567"]) expect(maskApiKey(value, none)).toBe(value)
  expect(maskApiKey(value, key)).toEqual({ text: "a model and a key", nested: [{ text: mask }] })
  expect(value.nested[0]!.text).toBe(key)
})

for (const engine of engines) {
  test(`${engine} masks the key in the message and the data of an error reply`, async () => {
    const h = fixture(engine)
    const replies = [
      { code: -32000, message: `refused ${key}, ${key}`, data: { errorType: "TokenInvalidError", count: 3, detail: [{ [key]: `Bearer ${key}` }, null] } },
      { code: -32603, message: "Internal error", data: `The token ${key} is invalid.` },
    ]
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      const { code, message, data } = replies.shift()!
      p.error(m.id, code, message, data); return true
    })
    const send = () => failure(h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }], onUpdate() {} }))
    expect(await send()).toMatchObject({
      code: -32000, message: `refused ${mask}, ${mask}`,
      data: { errorType: "TokenInvalidError", count: 3, detail: [{ [mask]: `Bearer ${mask}` }, null] },
    })
    expect(await send()).toMatchObject({ code: -32603, message: "Internal error", data: `The token ${mask} is invalid.` })
  })

  test(`${engine} masks the key in stderr, also when it is split or meets the length limit`, async () => {
    const h = fixture(engine)
    await h.client.start()
    const { stderr } = h.processes.at(-1)!
    stderr.write(`one ${key} two ${key.slice(0, 9)}`)
    stderr.write(`${key.slice(9)} three`)
    await Bun.sleep(5)
    expect(h.client.getStderr()).toBe(`one ${mask} two ${mask} three`)
    // The cut falls into the key.
    stderr.write(`\n${key}${"x".repeat(4096 - 5)}`)
    await Bun.sleep(5)
    expect(h.client.getStderr()).toHaveLength(4096)
    expect(h.client.getStderr()).toStartWith("cted]x")
  })

  test(`${engine} masks the key in the debug file`, async () => {
    const h = fixture(engine), file = join(h.cwd, "debug.jsonl")
    setVariable("KIRO_ACP_DEBUG_FILE", file)
    h.handle((m, p) => {
      if (m.method === "_kiro.dev/commands/execute" && m.params.command.command === "effort" ||
        m.method === "session/set_config_option" && m.params.configId === "effortLevel") {
        p.error(m.id, -32000, `effort refused for ${key}`); return true
      }
    })
    const { error } = await turn(h.model({ effort: "high" }), { prompt: [user("hi")] })
    expect(error).toBeUndefined()
    const written = readFileSync(file, "utf8")
    expect(written).toContain(`effort refused for ${mask}`)
    expect(written).not.toContain(key)
  })

  test(`${engine} masks the key in the stall hint and leaves the answer alone`, async () => {
    const h = fixture(engine)
    const log = stallLog(h, engine, `kind: IoError ${"x".repeat(90)} ${key} end`)
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      void log.read().then(() => {
        p.notify("session/update", { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${key}` } } })
        p.reply(m.id, { stopReason: "end_turn" })
      })
      return true
    })
    const parts: any[] = []
    for await (const part of (await h.model({ stall: { afterMs: 40 } }).doStream({ prompt: [user("hi")] })).stream) parts.push(part)
    const status = parts.map(part => part.providerMetadata?.kiro?.status).find(Boolean)
    expect(status.reason).toBe("Io")
    expect(status.hint).toContain(` ${mask} end`)
    expect(JSON.stringify(status)).not.toContain("made-up")
    expect(parts.filter(part => part.type === "text-delta").map(part => part.delta).join("")).toBe(`answer ${key}`)
  })
}

test("a failed command result is masked before it becomes an error, on both engines", async () => {
  const v2 = fixture("v2")
  await v2.client.start()
  const { sessionId } = await v2.client.createSession()
  let success = false
  v2.handle((m, p) => {
    if (m.method !== "_kiro.dev/commands/execute") return
    p.reply(m.id, { success, message: `no ${key}`, data: { detail: key } }); return true
  })
  expect(await v2.client.executeCommand(sessionId, "usage")).toEqual({ success: false, message: `no ${mask}`, data: { detail: mask } })
  expect((await failure(v2.client.setModel(sessionId, "other"))).message).toBe(`Model selection was not confirmed: no ${mask}`)
  success = true
  expect((await v2.client.executeCommand(sessionId, "usage")).message).toBe(`no ${key}`)

  const v3 = fixture("v3")
  await v3.client.start()
  const session = await v3.client.createSession()
  v3.handle((m, p) => {
    if (!/compact/.test(m.method)) return
    p.reply(m.id, { success: false, message: `no ${key}` }); return true
  })
  expect(await v3.client.executeCommand(session.sessionId, "compact")).toEqual({ success: false, message: `no ${mask}` })
})

test("a key of the host's environment is masked, and an emptied one changes nothing", async () => {
  setVariable("KIRO_API_KEY", key)
  const whoami = spyOn(cp, "execFileSync").mockReturnValue('{"accountType":"test"}')
  cleanup.push(() => whoami.mockRestore())
  for (const [env, shown] of [[undefined, mask], [{ KIRO_API_KEY: "" }, key]] as const) {
    const h = sessionFixture("v2", { env })
    try {
      h.handle((m, p) => { if (m.method === "session/prompt") { p.error(m.id, -32000, `refused ${key}`); return true } })
      expect((await turn(h.model(), { prompt: [user("hi")] })).error.message).toBe(`refused ${shown}`)
    } finally { await h.dispose() }
  }
})

for (const engine of engines) for (const change of ["removed", "replaced"] as const)
  test(`${engine} still masks the key of a running process after the host's variable was ${change}`, async () => {
    setVariable("KIRO_API_KEY", key)
    const h = sessionFixture(engine)
    cleanup.push(() => h.dispose())
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    if (change === "removed") delete process.env.KIRO_API_KEY; else process.env.KIRO_API_KEY = "another-key-9876543210"

    const log = stallLog(h, engine, `kind: IoError ${key}`)
    h.handle((m, p) => {
      if (/compact|commands\/execute/.test(m.method)) { p.reply(m.id, { success: false, message: `no ${key}` }); return true }
      if (m.method !== "session/prompt") return
      void log.read().then(() => p.error(m.id, -32000, `refused ${key}`, { detail: key }))
      return true
    })
    expect(await h.client.executeCommand(sessionId, "compact")).toEqual({ success: false, message: `no ${mask}` })
    h.processes.at(-1)!.stderr.write(`stderr ${key}`)
    await Bun.sleep(5)
    expect(h.client.getStderr()).toBe(`stderr ${mask}`)
    const { error } = await turn(h.model({ stall: { afterMs: 40 } }), { prompt: [user("hi")] })
    expect(error).toMatchObject({ message: `refused ${mask}`, data: { detail: mask } })
    expect((await log.read())!.hint).toEndWith(`kind: IoError ${mask}`)
    expect(Bun.inspect(h.client)).not.toContain(key)
  })

test("a restarted process is masked with its own key", async () => {
  setVariable("KIRO_API_KEY", key)
  const h = sessionFixture("v2"), next = "another-key-9876543210"
  cleanup.push(() => h.dispose())
  await h.client.start()
  await h.client.stop()
  process.env.KIRO_API_KEY = next
  await h.client.start()
  h.processes.at(-1)!.stderr.write(`stderr ${next}`)
  await Bun.sleep(5)
  expect(h.client.getStderr()).toBe(`stderr ${mask}`)
})

for (const engine of engines) {
  test(`${engine} shows no beginning of a key whose rest is still to come`, async () => {
    const h = fixture(engine)
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const { stderr } = h.processes.at(-1)!
    h.handle((m, p) => { if (m.method === "session/prompt") { p.error(m.id, -32603, "Internal error"); return true } })
    stderr.write(`token ${key.slice(0, 15)}`)
    await Bun.sleep(5)
    expect(h.client.getStderr()).toBe("token ")
    const error = await failure(h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }], onUpdate() {} }))
    expect(error.message).toBe("Internal error\n\nkiro-cli stderr:\ntoken")
    stderr.write(`${key.slice(15)} refused`)
    await Bun.sleep(5)
    expect(h.client.getStderr()).toBe(`token ${mask} refused`)
    stderr.write(` ${key.slice(0, 15)}`)
    stderr.write(" was no key, nor is ma")
    await Bun.sleep(5)
    expect(h.client.getStderr()).toBe(`token ${mask} refused ${key.slice(0, 15)} was no key, nor is ma`)
  })

  test(`${engine} masks the key in everything that onExtension gets, and not in the answer`, async () => {
    const seen: string[] = [], updates: string[] = []
    const h = sessionFixture(engine, {
      env: { KIRO_API_KEY: key },
      onExtension: (method, params) => { if (JSON.stringify(params).includes("told")) seen.push(`${method} ${JSON.stringify(params)}`) },
    })
    cleanup.push(() => h.dispose())
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    const told = { message: `told ${key}`, nested: [{ detail: key }] }
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      p.notify("_kiro/display_error", { sessionId, ...told })
      p.notify("_kiro/unknown", { sessionId, ...told })
      p.notify("_kiro/unknown_without_session", told)
      if (engine === "v3") p.notify("session/update", {
        sessionId, update: { sessionUpdate: "session_info_update", _meta: { kiro: { kind: "display_error", ...told } } } })
      p.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `answer ${key}` } } })
      p.reply(m.id, { stopReason: "end_turn" })
      return true
    })
    await h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }], onUpdate: update => { updates.push(JSON.stringify(update)) } })
    expect(seen).toHaveLength(engine === "v3" ? 4 : 3)
    for (const text of seen) {
      expect(text).toContain(`told ${mask}`)
      expect(text).not.toContain(key)
    }
    expect(updates.join()).toContain(`answer ${key}`)
  })

  test(`${engine} settles a request whose error data is nested too deeply to walk`, async () => {
    const h = fixture(engine)
    await h.client.start()
    const { sessionId } = await h.client.createSession()
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      const data = `${"[".repeat(200_000)}"${key}"${"]".repeat(200_000)}`
      p.stdout.write(`{"jsonrpc":"2.0","id":${m.id},"error":{"code":-32000,"message":"refused ${key}","data":${data}}}\n`)
      return true
    })
    const sent = failure(h.client.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }], onUpdate() {} }))
    const error = await Promise.race([sent, Bun.sleep(3000).then(() => new Error("never settled"))])
    expect(error.message).toBe(`refused ${mask}`)
    let level = error.data, depth = 0
    while (Array.isArray(level)) { level = level[0]; depth++ }
    expect(level).toBe(mask)
    expect(depth).toBeGreaterThan(20)
  })
}

test("a hint from the log that v2 processes share masks the keys of all clients", async () => {
  const other = "another-made-up-key-55555", first = sessionFixture("v2", { env: { KIRO_API_KEY: other } })
  try { await first.client.start() } finally { await first.dispose() }
  const second = fixture("v2", { KIRO_API_KEY: "" }), log = stallLog(second, "v2", `kind: IoError ${other} end`)
  second.handle((m, p) => {
    if (m.method !== "session/prompt") return
    void log.read().then(() => p.reply(m.id, { stopReason: "end_turn" }))
    return true
  })
  const { error } = await turn(second.model({ stall: { afterMs: 40 } }), { prompt: [user("hi")] })
  expect(error).toBeUndefined()
  expect((await log.read())!.hint).toEndWith(`kind: IoError ${mask} end`)
})

for (const engine of engines) test(`${engine} masks a client's own key in its stall hint after many newer keys`, async () => {
  const h = fixture(engine)
  await h.client.start()
  for (let i = 0; i < 33; i++) rememberApiKey({}, `newer-made-up-key-${i}`)
  const log = stallLog(h, engine, `kind: IoError ${key} newer-made-up-key-32 end`)
  h.handle((m, p) => {
    if (m.method !== "session/prompt") return
    void log.read().then(() => p.reply(m.id, { stopReason: "end_turn" }))
    return true
  })
  const { error } = await turn(h.model({ stall: { afterMs: 40 } }), { prompt: [user("hi")] })
  expect(error).toBeUndefined()
  expect((await log.read())!.hint).toEndWith(`kind: IoError ${mask} ${mask} end`)
})

test("a key with NUL characters is refused before a process starts, without quoting it", async () => {
  const broken = [..."made-up-key"].join("\0"), h = fixture("v2", { KIRO_API_KEY: broken })
  const spawn = h.spawn.getMockImplementation()!
  // Node and Bun check the environment before they start anything.
  h.spawn.mockImplementation(((file: any, args: any, options: any) => {
    for (const [name, value] of Object.entries(options.env)) if (String(value).includes("\0"))
      throw new TypeError(`The property 'options.env['${name}']' must be a string without null bytes. Received ${JSON.stringify(value)}`)
    return (spawn as any)(file, args, options)
  }) as any)
  const texts = [(await failure(h.client.start())).message]
  expect(verifyAuth({ env: { KIRO_API_KEY: broken } })).toMatchObject({ authenticated: false, inconclusive: true })
  const checked = await verifyAuthAsync({ env: { KIRO_API_KEY: broken }, fresh: true }).catch(error => { texts.push(error.message) })
  for (const text of texts) expect(text).toContain("KIRO_API_KEY contains a NUL character")
  expect(checked).toMatchObject({ authenticated: false, inconclusive: true })
})

test("Windows finds the key under any spelling of the variable", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!
  cleanup.push(() => Object.defineProperty(process, "platform", platform))
  setVariable("KIRO_API_KEY", undefined)
  setVariable("Kiro_Api_Key", key)
  if (process.platform !== "win32") expect(effectiveApiKey()).toBeUndefined()
  Object.defineProperty(process, "platform", { value: "win32" })
  expect(effectiveApiKey()).toBe(key)
  expect(effectiveApiKey({ kiro_api_key: "another-key" })).toBe("another-key")
  expect(effectiveApiKey({ KIRO_API_KEY: "" })).toBeUndefined()
})
