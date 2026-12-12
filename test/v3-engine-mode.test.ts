import { afterEach, expect, mock, spyOn } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { existsSync, mkdirSync, readFileSync, writeFileSync, utimesSync } from "node:fs"
import { join } from "node:path"
import { ACPClient, type PermissionRequest } from "../src/acp-client"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { KiroModeError, v3Engine } from "../src/kiro-engine"
import { writeAgentConfig } from "../src/agent-config"
import { persistSession } from "../src/session-storage"
import { v3Harness } from "./v3-fixtures"

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function harness(options = {}) {
  const h = v3Harness(options)
  cleanups.push(() => h.dispose())
  return h
}
function agentPath(h: ReturnType<typeof v3Harness>) { return join(h.cwd, ".kiro", "agents", `${h.client.getAgentName()}.json`) }

test("v3 writes the restricted mode before spawning and sends its unique id", async () => {
  const h = harness()
  h.handle((message) => {
    if (message.method === "initialize") {
      const config = JSON.parse(readFileSync(agentPath(h), "utf8"))
      expect(config).toEqual({ ...v3Engine.agentConfig({ name: h.client.getAgentName()! }),
        tools: [`@${h.client.getAgentName()}-tools-*`], allowedTools: [], includeMcpJson: false, mcpServers: {},
      })
    }
  })
  await h.client.start()
  const session = await h.client.createSession()
  expect(session.modes.currentModeId).toBe(h.client.getAgentName()!)
  expect(h.processes[0]!.messages.find((m) => m.method === "session/new").params._meta).toEqual({ kiro: { modeId: h.client.getAgentName() } })
})

test.each(["vibe", undefined])("v3 rejects fallback or missing modes (%s)", async (mode) => {
  const h = harness()
  let attempts = 0
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    p.reply(m.id, { sessionId: `session-${++attempts}`, modes: mode ? { currentModeId: mode } : undefined })
    return true
  })
  await h.client.start()
  await expect(h.client.createSession()).rejects.toBeInstanceOf(KiroModeError)
  await expect(h.client.prompt({ sessionId: "session", prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
  expect(h.processes[0]!.messages.some((m) => m.method === "session/prompt")).toBe(false)
})

test.each(["session/new", "session/load"])("not_found before %s registration is retained", async (method) => {
  const h = harness()
  let attempts = 0
  h.handle((m, p) => {
    if (m.method === "session/set_mode") { p.reply(m.id, { currentModeId: "vibe" }); return true }
    if (m.method !== method) return
    const sessionId = method === "session/new" ? `session-${++attempts}` : "session"
    p.notify("_kiro/customAgent/not_found", { sessionId, requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
    p.reply(m.id, { sessionId, modes: { currentModeId: h.client.getAgentName() } })
    return true
  })
  await h.client.start()
  await expect(method === "session/new" ? h.client.createSession() : h.client.loadSession("session")).rejects.toBeInstanceOf(method === "session/new" ? KiroModeError : Error)
})

for (const ongoing of [false, true]) test(`late not_found blocks prompting with ongoing turn ${ongoing}`, async () => {
  const h = harness()
  h.handle((m) => m.method === "session/prompt")
  await h.client.start()
  const session = await h.client.createSession()
  const pending = ongoing ? h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} }).catch((error) => error) : undefined
  h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: session.sessionId, requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
  if (pending) expect(await pending).toBeInstanceOf(KiroModeError)
  await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
})

test("mode failures on either load path create a replacement session", async () => {
  const h = harness()
  await h.client.start()
  const create = spyOn(h.client, "createSession")
  const load = spyOn(h.client, "loadSession").mockRejectedValue(new KiroModeError())
  cleanups.push(() => { create.mockRestore(); load.mockRestore() })
  for (const configured of [true, false]) {
    const affinity = `mode-${configured}`
    if (!configured) persistSession(h.cwd, "saved", affinity)
    const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client, ...(configured ? { sessionId: "saved" } : {}) })
    const acquired = await (model as any).acquireSession(undefined, affinity)
    expect(acquired.created).toBe(true)
    expect(acquired.session.sessionId).not.toBe("saved")
  }
  expect(create).toHaveBeenCalledTimes(2)
})

for (const ongoing of [false, true]) test(`not_found after load blocks prompting with ongoing turn ${ongoing}`, async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method === "session/load") {
      p.reply(m.id, { modes: { currentModeId: h.client.getAgentName() } })
      return true
    }
    return m.method === "session/prompt"
  })
  await h.client.start()
  await h.client.loadSession("loaded")
  const pending = ongoing ? h.client.prompt({ sessionId: "loaded", prompt: [], onUpdate() {} }).catch((error) => error) : undefined
  h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: "loaded", requestedAgent: h.client.getAgentName(), fallbackAgent: "vibe" })
  if (pending) expect(await pending).toBeInstanceOf(KiroModeError)
  await expect(h.client.prompt({ sessionId: "loaded", prompt: [], onUpdate() {} })).rejects.toBeInstanceOf(KiroModeError)
})

test("clones retain v3 and isolate their agent mode", async () => {
  const h = harness()
  const clone = h.client.clone()
  cleanups.push(() => clone.stop())
  expect(clone.getEngine()).toBe("v3")
  expect(clone.getAgentName()).not.toBe(h.client.getAgentName())
  await clone.start()
  const session = await clone.createSession()
  expect(session.modes.currentModeId).toBe(clone.getAgentName()!)
  expect(h.spawn.mock.calls[0]?.[1]).toEqual(["acp", "--agent-engine", "v3"])
})

test("toolless to tooled restart removes the backup and keeps v3 mode", async () => {
  const h = harness()
  const model = new KiroACPLanguageModel("claude-haiku-5.5", { client: h.client })
  await (model as any).ensureClient()
  const path = agentPath(h)
  writeFileSync(`${path}.bak`, "private prompt")
  const toolsPath = h.client.createSessionToolsFilePath("echo")
  writeFileSync(toolsPath, JSON.stringify({ tools: [] }))
  await (model as any).ensureClient(toolsPath)
  expect(existsSync(`${path}.bak`)).toBe(false)
  expect(h.processes).toHaveLength(2)
  const session = await h.client.createSessionWithToolsPath(toolsPath)
  await (model as any).ensureSessionMode(session)
  expect(session.modes.currentModeId).toBe(h.client.getAgentName()!)
  expect(h.processes[1]!.messages.some((m) => m.method === "session/set_mode")).toBe(false)
})

test("v3 cleanup removes only this instance's config and exact backup, idempotently", async () => {
  const h = harness()
  await h.client.start()
  const path = agentPath(h)
  writeFileSync(`${path}.bak`, "prompt")
  const other = writeAgentConfig(h.cwd, "code", { prompt: "other" }, "other")
  writeFileSync(`${other}.bak`, "other prompt")
  writeFileSync(`${path}.bak.extra`, "other file")
  await h.client.stop()
  await h.client.stop()
  expect(existsSync(path)).toBe(false)
  expect(existsSync(`${path}.bak`)).toBe(false)
  expect(existsSync(other)).toBe(true)
  expect(existsSync(`${other}.bak`)).toBe(true)
  expect(existsSync(`${path}.bak.extra`)).toBe(true)
})

test("v3 failed initialization removes config and backup", async () => {
  const h = harness()
  h.handle((m, p) => {
    if (m.method !== "initialize") return
    writeFileSync(`${agentPath(h)}.bak`, "private prompt")
    p.reply(m.id, {})
    return true
  })
  await expect(h.client.start()).rejects.toThrow("missing agentCapabilities")
  expect(existsSync(agentPath(h))).toBe(false)
  expect(existsSync(`${agentPath(h)}.bak`)).toBe(false)
  expect(h.client.getIpcPort()).toBeNull()
})

test("v3 sweep preserves abandoned backups and removes only aged default-agent configs", () => {
  const h = harness()
  const dir = join(h.cwd, ".kiro", "agents")
  mkdirSync(dir, { recursive: true })
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  for (const name of ["opencode-old.json", "opencode-old.json.bak", "custom-old.json.bak", "opencode-fresh.json.bak"]) {
    const path = join(dir, name)
    writeFileSync(path, "prompt")
    if (!name.includes("fresh")) utimesSync(path, old, old)
  }
  writeAgentConfig(h.cwd, "opencode", {}, "new")
  expect(existsSync(join(dir, "opencode-old.json"))).toBe(false)
  expect(existsSync(join(dir, "opencode-old.json.bak"))).toBe(true)
  expect(existsSync(join(dir, "custom-old.json.bak"))).toBe(true)
  expect(existsSync(join(dir, "opencode-fresh.json.bak"))).toBe(true)
})

test("v3 permissions require the own session bridge and an offered one-time option", async () => {
  const onPermission = mock(() => ({ outcome: { outcome: "cancelled" as const } }))
  const h = harness({ trustAllTools: true, onPermission })
  await h.client.start()
  const path = h.client.createSessionToolsFilePath("echo")
  const session = await h.client.createSessionWithToolsPath(path)
  const entry = (h.client as any).sessionMcpEntries.get(session.sessionId)[0]
  const send = spyOn(h.client as any, "sendResponse").mockImplementation(() => {})
  cleanups.push(() => send.mockRestore())
  const request: PermissionRequest = { sessionId: session.sessionId, toolCall: { toolCallId: "call", title: "@bridge/echo" },
    options: [{ optionId: "always-accept", kind: "allow_always" }, { optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
    _meta: { kiro: { mcpTool: { version: 1, identity: { serverName: entry.name, toolName: "echo" } } } },
  }
  const dispatch = (r: PermissionRequest) => {
    ;(h.client as any).handlePermissionRequest(1, r)
    return send.mock.calls.at(-1)?.[1]
  }
  expect(dispatch(request)).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
  expect(onPermission).not.toHaveBeenCalled()
  expect(dispatch({ ...request, options: [request.options[0]!] })).toEqual({ outcome: { outcome: "cancelled" } })
  for (const r of [
    { ...request, sessionId: undefined }, { ...request, sessionId: "other" },
    { ...request, _meta: { kiro: { mcpTool: { identity: { serverName: "foreign" } } } } },
    { ...request, _meta: { mcpToolIdentity: { serverName: entry.name } } },
    { ...request, _meta: undefined, toolCall: { toolCallId: "shell", title: "shell" } },
  ]) expect(dispatch(r)).toEqual({ outcome: { outcome: "cancelled" } })
  expect(onPermission).toHaveBeenCalledTimes(5)
})

test("v3 never selects allow_always from a custom handler", () => {
  const client = new ACPClient({ cwd: process.cwd(), engine: "v3", onPermission: () => ({ outcome: { outcome: "selected", optionId: "always-accept" } }) })
  const send = spyOn(client as any, "sendResponse").mockImplementation(() => {})
  cleanups.push(() => send.mockRestore())
  ;(client as any).handlePermissionRequest(1, { toolCall: {}, options: [{ optionId: "always-accept", kind: "allow_always" }] })
  expect(send.mock.calls[0]?.[1]).toEqual({ outcome: { outcome: "cancelled" } })
})
