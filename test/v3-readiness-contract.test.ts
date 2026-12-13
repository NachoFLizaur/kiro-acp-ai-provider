import { expect, spyOn, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"

test("mode confirmation alone cannot admit a prompt or an approval", async () => {
  const h = v3Harness()
  let own = ""
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      own = m.params.mcpServers[0].name
      const mode = m.params._meta.kiro.modeId
      p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    const creating = h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("waiting"))
    await new Promise(resolve => setImmediate(resolve))
    expect(h.client.sessionUsable("waiting", "prompt")).toBe(false)
    await expect(h.client.prompt({ sessionId: "waiting", prompt: [], onUpdate() {} })).rejects.toThrow()
    ;(h.client as any).handlePermissionRequest(900, { sessionId: "waiting", toolCall: { toolCallId: "call" },
      options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: own } } } },
    })
    expect(h.processes[0]!.messages.find(m => m.id === 900).result.outcome.optionId).toBe("reject")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: "waiting", tags: [{ source: "mcp", tag: `@${own}/echo` }] })
    await creating
    expect(h.client.sessionUsable("waiting", "prompt")).toBe(true)
    ;(h.client as any).handlePermissionRequest(901, { sessionId: "waiting", toolCall: { toolCallId: "call" },
      options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: own } } } },
    })
    expect(h.processes[0]!.messages.find(m => m.id === 901).result.outcome.optionId).toBe("accept")
    await h.client.prompt({ sessionId: "waiting", prompt: [], onUpdate() {} })
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
  } finally { await h.dispose() }
})

for (const observation of ["none", "other session", "sessionless", "legacy"]) {
  test(`a missing owned tools observation refuses toolless readiness: ${observation}`, async () => {
    const h = v3Harness({ agent: undefined })
    let waitSpy: ReturnType<typeof spyOn> | undefined
    try {
      await h.client.start()
      const registry = Reflect.get(h.client, "v3Sessions")
      const wait = registry.waitForReady.bind(registry)
      waitSpy = spyOn(registry, "waitForReady").mockImplementation((entry: any) => wait(entry, 10))
      h.handle((m, p) => {
        if (m.method !== "session/new") return
        const mode = m.params._meta.kiro.modeId
        p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
        if (observation === "other session") p.notify("_kiro/tools/didChange", { sessionId: "elsewhere", tags: [] })
        if (observation === "sessionless") p.notify("_kiro/tools/didChange", { tags: [] })
        if (observation === "legacy") p.notify("_kiro.dev/commands/available", { sessionId: "waiting", tools: [] })
        return true
      })
      await expect(h.client.createSession()).rejects.toThrow("readiness timed out")
      expect(h.client.sessionUsable("waiting", "prompt")).toBe(false)
      expect(h.client.sessionUsable("waiting", "approve")).toBe(false)
      expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "waiting")).toBe(true)
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
      expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    } finally { waitSpy?.mockRestore(); await h.dispose() }
  })
}

test("empty tags wait for delayed own bridge tags rather than admitting mode alone", async () => {
  const h = v3Harness()
  let own = ""
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      own = m.params.mcpServers[0].name
      const mode = m.params._meta.kiro.modeId
      p.notify("_kiro/tools/didChange", { sessionId: "waiting", tags: [] })
      p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    let admitted = false
    const creating = h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("delayed")).then(session => { admitted = true; return session })
    await new Promise(resolve => setImmediate(resolve))
    expect(admitted).toBe(false)
    expect(h.client.sessionUsable("waiting", "prompt")).toBe(false)
    h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: "waiting", tags: [{ tag: `@${own}/echo`, source: "mcp" }] })
    const session = await creating
    expect(session.sessionId).toBe("waiting")
    expect(admitted).toBe(true)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
  } finally { await h.dispose() }
})

for (const kind of ["foreign", "same prefix", "unknown source", "malformed", "builtin"]) {
  test(`a ${kind} tool update during the wait fails the session closed`, async () => {
    const h = v3Harness()
    let own = ""
    try {
      await h.client.start()
      h.handle((m, p) => {
        if (m.method !== "session/new") return
        own = m.params.mcpServers[0].name
        const mode = m.params._meta.kiro.modeId
        p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
        return true
      })
      const creating = h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("unsafe")).catch(error => error)
      await new Promise(resolve => setImmediate(resolve))
      const tags = kind === "foreign" ? [{ tag: "@foreign/echo", source: "mcp" }]
        : kind === "same prefix" ? [{ tag: `@${own}-evil/echo`, source: "mcp" }]
        : kind === "unknown source" ? [{ tag: `@${own}/echo`, source: "future" }]
        : kind === "builtin" ? [{ tag: "shell", source: "builtin" }] : null
      h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: "waiting", tags })
      expect(await creating).toBeInstanceOf(Error)
      await new Promise(resolve => setImmediate(resolve))
      expect(h.client.getSessionGeneration("waiting")).toBeUndefined()
      expect(h.client.sessionUsable("waiting", "approve")).toBe(false)
      expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "waiting")).toBe(true)
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
      expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    } finally { await h.dispose() }
  })
}

for (const tags of [[], [{ tag: "load_resource", source: "builtin" }, { tag: "tool_call", source: "builtin" }]]) {
  test(`a toolless session requires and accepts a clean scoped observation: ${JSON.stringify(tags)}`, async () => {
    const h = v3Harness({ agent: undefined })
    try {
      await h.client.start()
      h.handle((m, p) => {
        if (m.method !== "session/new") return
        const mode = m.params._meta.kiro.modeId
        p.notify("_kiro/tools/didChange", { sessionId: "toolless", tags })
        p.reply(m.id, { sessionId: "toolless", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
        return true
      })
      const session = await h.client.createSession()
      await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).resolves.toEqual({ stopReason: "end_turn" })
      expect(h.client.sessionUsable(session.sessionId, "approve")).toBe(false)
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(1)
      expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    } finally { await h.dispose() }
  })
}

for (const observation of ["none", "empty", "loaders only"]) test(`a tooled session times out without own bridge tags: ${observation}`, async () => {
  const h = v3Harness()
  let waitSpy: ReturnType<typeof spyOn> | undefined
  try {
    await h.client.start()
    const registry = Reflect.get(h.client, "v3Sessions"), wait = registry.waitForReady.bind(registry)
    waitSpy = spyOn(registry, "waitForReady").mockImplementation((entry: any) => wait(entry, 10))
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      if (observation !== "none") p.notify("_kiro/tools/didChange", { sessionId: "waiting", tags: observation === "empty" ? [] : [{ tag: "load_resource", source: "builtin" }] })
      p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    await expect(h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("missing"))).rejects.toThrow("readiness timed out")
    expect(h.client.sessionUsable("waiting", "prompt")).toBe(false)
    expect(h.client.sessionUsable("waiting", "approve")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    expect(h.processes[0]!.messages.some(m => m.method === "session/close" && m.params.sessionId === "waiting")).toBe(true)
  } finally { waitSpy?.mockRestore(); await h.dispose() }
})

for (const agent of [undefined, "code"]) for (const bridge of [false, true]) {
  test(`cached host admission requires a configured agent and a ready bridge: agent=${agent}, bridge=${bridge}`, async () => {
    const h = v3Harness({ agent })
    try {
      await h.client.start()
      const session = bridge ? await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("admission")) : await h.client.createSession()
      expect(h.client.sessionUsable(session.sessionId, "prompt")).toBe(true)
      expect(h.client.sessionUsable(session.sessionId, "tool")).toBe(!!agent && bridge)
      expect(h.client.sessionUsable(session.sessionId, "approve")).toBe(!!agent && bridge)
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
      expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
    } finally { await h.dispose() }
  })
}
