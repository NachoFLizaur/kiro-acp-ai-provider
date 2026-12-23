import { afterEach, expect, mock, spyOn, test } from "bun:test"
import { deadline } from "./v3-call-fixture"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const text = (sessionId: string, value: string) =>
  ({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } })

async function session(engine: "v2" | "v3", options: Parameters<typeof v3Harness>[0] = {}) {
  const warning = spyOn(console, "warn").mockImplementation(() => {})
  const h = v3Harness({ engine, ...options })
  cleanups.push(async () => { await h.dispose(); warning.mockRestore() })
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("callback")
  await Bun.write(path, JSON.stringify({ tools: [], cwd: h.cwd }))
  const { sessionId } = await h.client.createSessionWithToolsPath(path)
  const serverName = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
  const warnings = () => warning.mock.calls.map(call => String(call[0]))
  return { h, p: h.processes[0]!, sessionId, serverName, path, warnings }
}

const fail = () => { throw Object.assign(new TypeError("secret text"), { name: "secret name" }) }

for (const engine of ["v2", "v3"] as const) {
  test(`${engine}: a throwing update callback is reported and later updates and the reply arrive`, async () => {
    const onUpdate = mock(fail)
    const { h, p, sessionId, warnings } = await session(engine, { onUpdate })
    h.handle(m => {
      if (m.method !== "session/prompt") return
      p.notify("session/update", text(sessionId, "one"))
      p.notify("session/update", text(sessionId, "two"))
      p.reply(m.id, { stopReason: "end_turn" })
      return true
    })
    const seen: string[] = []
    const prompt = h.client.prompt({ sessionId, prompt: [], onUpdate(update: any) { seen.push(update.content.text); fail() } })
    expect((await deadline(prompt)).stopReason).toBe("end_turn")
    expect(seen).toEqual(["one", "two"])
    expect(onUpdate).toHaveBeenCalledTimes(2)
    expect(warnings()).toEqual(expect.arrayContaining(["onUpdate", "prompt onUpdate"].map(name =>
      `Kiro ${name} callback failed; later failures are not reported.`)))
    expect(warnings().join()).not.toMatch(/secret/)
  })

  test(`${engine}: a throwing extension or steering callback does not stop later messages`, async () => {
    const onExtension = mock(fail)
    const { h, p, sessionId } = await session(engine, { onExtension })
    const steered = mock(() => {})
    onExtension.mockClear()
    h.client.onSteeringInjected(fail)
    h.client.onSteeringInjected(steered)
    p.notify("_kiro/example", { sessionId, value: 1 })
    p.notify("session/update", { sessionId, update: { sessionUpdate: "AgentExecutionSteeringInjected", content: "steer" } })
    p.notify("_kiro/example", { sessionId, value: 2 })
    expect(onExtension).toHaveBeenCalledTimes(2)
    expect(steered).toHaveBeenCalledTimes(1)
    await deadline(h.client.prompt({ sessionId, prompt: [], onUpdate() {} }))
  })

  test(`${engine}: a throwing tools listener keeps the session usable`, async () => {
    const { h, p, sessionId, serverName } = await session(engine)
    const later = mock(() => {})
    h.client.addToolsReadyListener(fail)
    h.client.addToolsReadyListener(later)
    if (engine === "v3") p.notify("_kiro/tools/didChange", { sessionId, tags: [{ tag: `@${serverName}/echo`, source: "mcp" }] })
    else p.notify("_kiro.dev/commands/available", { sessionId, tools: [{ name: "echo", source: `mcp:${serverName}` }] })
    expect(later).toHaveBeenCalledTimes(1)
    await deadline(h.client.prompt({ sessionId, prompt: [], onUpdate() {} }))
  })
}

test("v2: a throwing permission callback cancels the request", async () => {
  const { p, sessionId, warnings } = await session("v2", { onPermission: fail })
  p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "call" }, options: [{ optionId: "allow_once", kind: "allow_once" }],
  } }) + "\n")
  expect(p.messages.find(m => m.id === 900)?.result).toEqual({ outcome: { outcome: "cancelled" } })
  expect(warnings()).toHaveLength(1)
})

test("v3: a malformed tools notification still closes the session", async () => {
  const { h, p, sessionId } = await session("v3")
  p.notify("_kiro/tools/didChange", { sessionId, tags: "invalid" })
  await expect(h.client.prompt({ sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("session was closed")
})
