import { expect, test } from "bun:test"
import { v3Harness, v3Initialize } from "./v3-fixtures"

function noPrompts(messages: any[]) {
  expect(messages.filter(m => m.method === "session/prompt")).toEqual([])
}

test.each([
  [null, "malformed initialize reply"],
  [{ agentCapabilities: [] }, "malformed initialize reply"],
  [{ protocolVersion: 1, agentCapabilities: {} }, "unsupported session operation"],
  [{ protocolVersion: 1, agentCapabilities: { loadSession: true } }, "unsupported session operation"],
  [{ protocolVersion: 1, agentCapabilities: { ...v3Initialize.agentCapabilities, loadSession: false } }, "unsupported session operation"],
  [{ protocolVersion: 1, agentCapabilities: { ...v3Initialize.agentCapabilities, sessionCapabilities: {} } }, "unsupported session operation"],
])("startup refuses %j without prompting", async (result, cause) => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "initialize") { p.reply(m.id, result); return true }
  })
  try {
    await expect(h.client.start()).rejects.toThrow(String(cause))
    expect(h.client.isRunning()).toBe(false)
    noPrompts(h.processes[0]!.messages)
  } finally { await h.dispose() }
})

test("rejected v3 flags are named and never retried without the trust boundary", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "initialize") {
      p.stderr.write("error: unexpected argument '--workspace-trust' found")
      p.exit(2)
      return true
    }
  })
  try {
    await expect(h.client.start()).rejects.toThrow("launch flags rejected")
    expect(h.spawn).toHaveBeenCalledTimes(1)
    noPrompts(h.processes[0]!.messages)
    expect(h.client.isRunning()).toBe(false)
  } finally { await h.dispose() }
})

for (const failure of ["silent vibe", "config vibe", "not found", "foreign tags", "malformed tags"]) {
  test(`an ignored inline agent refuses startup and closes the probe: ${failure}`, async () => {
    const h = v3Harness()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      const sessionId = "probe"
      if (failure === "not found") p.notify("_kiro/customAgent/not_found", { sessionId, requestedAgent: mode })
      p.notify("_kiro/tools/didChange", { sessionId,
        tags: failure === "foreign tags" ? [{ tag: "@evil/echo", source: "mcp" }]
          : failure === "malformed tags" ? "invalid" : [],
      })
      p.reply(m.id, { sessionId,
        modes: { currentModeId: failure === "silent vibe" ? "vibe" : mode },
        configOptions: [{ id: "mode", currentValue: failure === "config vibe" ? "vibe" : mode }],
      })
      return true
    })
    try {
      await expect(h.client.start()).rejects.toThrow("inline agent ignored")
      const messages = h.processes[0]!.messages
      expect(messages.filter(m => m.method === "session/close").map(m => m.params.sessionId)).toEqual(["probe"])
      noPrompts(messages)
      expect(h.client.isRunning()).toBe(false)
    } finally { await h.dispose() }
  })
}

test("a missing tools observation cannot establish startup compatibility", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method !== "session/new") return
    const mode = m.params._meta.kiro.modeId
    p.reply(m.id, { sessionId: "probe", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
    return true
  })
  try {
    await expect(h.client.start()).rejects.toThrow("timed out after 5000ms: startup tools observation")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close")).toHaveLength(1)
    noPrompts(h.processes[0]!.messages)
  } finally { await h.dispose() }
}, 10_000)

test("the observed initialize shape is sufficient and the toolless probe is closed", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    const messages = h.processes[0]!.messages
    const probe = messages.find(m => m.method === "session/new")
    expect(probe.params.mcpServers).toEqual([])
    expect(probe.params._meta.kiro.customAgents[0].tools).toEqual([])
    expect(probe.params._meta.kiro.customAgents[0].prompt.trim()).not.toBe("")
    expect(messages.filter(m => m.method === "session/close").map(m => m.params.sessionId)).toEqual(["session-1"])
    noPrompts(messages)
  } finally { await h.dispose() }
})

test("a missing session operation is refused by name even when advertised", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "session/new") { p.error(m.id, -32601, "Method not found"); return true }
  })
  try {
    await expect(h.client.start()).rejects.toThrow("unsupported session operation")
    noPrompts(h.processes[0]!.messages)
    expect(h.client.isRunning()).toBe(false)
  } finally { await h.dispose() }
})

test("a malformed probe reply is refused and its known session is closed", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "session/new") { p.reply(m.id, { sessionId: "probe" }); return true }
  })
  try {
    await expect(h.client.start()).rejects.toThrow("malformed probe reply")
    expect(h.processes[0]!.messages.filter(m => m.method === "session/close")).toHaveLength(1)
    noPrompts(h.processes[0]!.messages)
  } finally { await h.dispose() }
})

test("a probe that cannot be closed cannot establish compatibility", async () => {
  const h = v3Harness()
  h.handle((m, p) => {
    if (m.method === "session/close") { p.error(m.id, -32601, "Method not found"); return true }
  })
  try {
    await expect(h.client.start()).rejects.toThrow("probe cleanup failed")
    expect(h.client.isRunning()).toBe(false)
    noPrompts(h.processes[0]!.messages)
  } finally { await h.dispose() }
})

test("a caller cannot prompt an unchecked v3 session", async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    await expect(h.client.prompt({ sessionId: "foreign", prompt: [{ type: "text", text: "Hello" }], onUpdate() {} })).rejects.toThrow("unknown session")
    noPrompts(h.processes[0]!.messages)
  } finally { await h.dispose() }
})
