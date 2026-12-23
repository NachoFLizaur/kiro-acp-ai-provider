import { expect, mock, test } from "bun:test"
import { v3Harness } from "./v3-fixtures"
import { permissionFixture } from "./v3-permission-fixtures"

test("declining a user-input question does not retire an otherwise ready session", async () => {
  const h = await permissionFixture()
  try {
    expect(h.decide({ _meta: { kiro: { toolId: "user_input", userInputReason: "clarify" } } })).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(h.client.sessionUsable(h.session.sessionId, "prompt")).toBe(true)
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
    expect(h.processes[0]!.messages.some(message => message.method === "session/close" && message.params.sessionId === h.session.sessionId)).toBe(false)
  } finally { await h.dispose() }
})

test("an always-like wire id is never approved merely because its kind says allow_once", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("permission"))
    const own = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)[0].name
    Reflect.get(h.client, "handlePermissionRequest").call(h.client, 900, { sessionId: session.sessionId, toolCall: { toolCallId: "call" },
      options: [{ optionId: "always-accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: own } } } },
    })
    expect(h.processes[0]!.messages.find(m => m.id === 900).result.outcome.optionId).toBe("reject")
  } finally { await h.dispose() }
})

for (const scenario of ["foreign", "same prefix", "missing session", "unknown session", "legacy identity", "title only", "failed session", "toolless session"]) {
  test(`a ${scenario} request cannot approve or invoke a broadening custom policy`, async () => {
    const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
    const h = await permissionFixture({ onPermission: policy })
    try {
      const override: Record<string, unknown> = {}
      if (scenario === "foreign" || scenario === "same prefix") override._meta = { kiro: { mcpTool: { identity: { serverName: scenario === "foreign" ? "foreign" : h.own + "-evil" } } } }
      if (scenario === "missing session") override.sessionId = undefined
      if (scenario === "unknown session") override.sessionId = "unknown"
      if (scenario === "legacy identity") override._meta = { mcpToolIdentity: { serverName: h.own } }
      if (scenario === "title only") override._meta = undefined
      if (scenario === "failed session") h.processes[0]!.notify("_kiro/customAgent/not_found", { sessionId: h.session.sessionId })
      if (scenario === "toolless session") override.sessionId = (await h.client.createSession()).sessionId
      expect(h.decide(override)).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
      expect(policy).not.toHaveBeenCalled()
      expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    } finally { await h.dispose() }
  })
}

test("a configured inline identity never authorizes host work for an agentless client", async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ agent: undefined, onPermission: policy })
  try {
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(policy).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const policyResult of ["throw", null, {}, { outcome: {} }, { outcome: { outcome: "selected", optionId: "unoffered" } },
  { outcome: { outcome: "selected", optionId: "always-reject" } }, { outcome: { outcome: "selected", optionId: "always-accept" } },
  { outcome: { outcome: "cancelled" } }]) test(`a custom policy cannot broaden or return invalid data: ${JSON.stringify(policyResult)}`, async () => {
  const h = await permissionFixture({ onPermission: (() => {
    if (policyResult === "throw") throw new Error("policy failed")
    return policyResult
  }) as any })
  try {
    expect(h.decide({ options: [...h.request.options, { optionId: "always-reject", kind: "reject_always" }, { optionId: "always-accept", kind: "allow_always" }] }))
      .toEqual({ outcome: { outcome: "cancelled" } })
  } finally { await h.dispose() }
})

test("readiness is rechecked after custom policy code invalidates the session", async () => {
  let client: any
  const h = await permissionFixture({ onPermission: request => {
    void client.closeSession(request.sessionId)
    return { outcome: { outcome: "selected", optionId: "accept" } }
  } })
  client = h.client
  try { expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "reject" } }) }
  finally { await h.dispose() }
})

test("a custom policy cannot mutate the offer to synthesize approval", async () => {
  const h = await permissionFixture({ onPermission: request => {
    request.options.push({ optionId: "always-accept", kind: "allow_once" })
    return { outcome: { outcome: "selected", optionId: "always-accept" } }
  } })
  try { expect(h.decide()).toEqual({ outcome: { outcome: "cancelled" } }) }
  finally { await h.dispose() }
})

test("a session still waiting for scoped tags gets no approval until ready", async () => {
  const h = await permissionFixture()
  let own = ""
  try {
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      own = m.params.mcpServers[0].name
      const mode = m.params._meta.kiro.modeId
      p.reply(m.id, { sessionId: "waiting", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      return true
    })
    const creating = h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("waiting"))
    await new Promise(resolve => setImmediate(resolve))
    const request = { sessionId: "waiting", _meta: { kiro: { mcpTool: { identity: { serverName: own } } } } }
    expect(h.decide(request)).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    h.processes[0]!.notify("_kiro/tools/didChange", { sessionId: "waiting", tags: [{ tag: `@${own}/echo`, source: "mcp" }] })
    await creating
    expect(h.decide(request)).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await h.dispose() }
})

test("a silently ignored inline agent in vibe gets no approval without needing not_found", async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ onPermission: policy })
  let own = ""
  try {
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      own = m.params.mcpServers[0].name
      p.reply(m.id, { sessionId: "ignored", modes: { currentModeId: "vibe" }, configOptions: [{ id: "mode", currentValue: "vibe" }] })
      return true
    })
    await expect(h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("ignored"))).rejects.toThrow("session mode mismatch")
    expect(h.decide({ sessionId: "ignored", _meta: { kiro: { mcpTool: { identity: { serverName: own } } } } }))
      .toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(policy).not.toHaveBeenCalled()
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
  } finally { await h.dispose() }
})

test("a custom policy can retain a valid one-time own-bridge approval", async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ onPermission: policy })
  try {
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "accept" } })
    expect(policy).toHaveBeenCalledTimes(1)
  } finally { await h.dispose() }
})

test("custom policy cannot approve across a replaced session registration", async () => {
  let client: any, loading: Promise<unknown> | undefined
  const h = await permissionFixture({ onPermission: request => {
    loading = client.loadSession(request.sessionId)
    return { outcome: { outcome: "selected", optionId: "accept" } }
  } })
  client = h.client
  try {
    expect(h.decide()).toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    await loading
    expect(h.client.sessionUsable(h.session.sessionId, "approve")).toBe(true)
  } finally { await loading?.catch(() => {}); await h.dispose() }
})

test("trustAllTools cannot authorize a foreign v3 bridge", async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ trustAllTools: true, onPermission: policy })
  try {
    expect(h.decide({ _meta: { kiro: { mcpTool: { identity: { serverName: h.own + "-evil" } } } } }))
      .toEqual({ outcome: { outcome: "selected", optionId: "reject" } })
    expect(policy).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

for (const toolCall of [undefined, null, {}, { toolCallId: 1 }]) test(`malformed tool-call identity cancels without policy dispatch: ${JSON.stringify(toolCall)}`, async () => {
  const policy = mock(() => ({ outcome: { outcome: "selected" as const, optionId: "accept" } }))
  const h = await permissionFixture({ onPermission: policy })
  try {
    expect(h.decide({ toolCall })).toEqual({ outcome: { outcome: "cancelled" } })
    expect(policy).not.toHaveBeenCalled()
  } finally { await h.dispose() }
})

test("a custom v3 policy may narrow an own-bridge approval to a one-time rejection", async () => {
  const h = v3Harness({ onPermission: () => ({ outcome: { outcome: "selected", optionId: "reject" } }) })
  try {
    await h.client.start()
    const session = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("permission"))
    const own = Reflect.get(h.client, "sessionMcpEntries").get(session.sessionId)[0].name
    Reflect.get(h.client, "handlePermissionRequest").call(h.client, 900, { sessionId: session.sessionId, toolCall: { toolCallId: "call" },
      options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
      _meta: { kiro: { mcpTool: { identity: { serverName: own } } } },
    })
    expect(h.processes[0]!.messages.find(m => m.id === 900).result.outcome.optionId).toBe("reject")
  } finally { await h.dispose() }
})
