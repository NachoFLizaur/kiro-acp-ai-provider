import { expect, test } from "bun:test"
import { V3SessionRegistry, V3_NOTIFICATION_LIMITS, type V3SessionEvent } from "../src/v3-session-registry"
import { v3Harness } from "./v3-fixtures"

function empty(registry: V3SessionRegistry) {
  expect(registry.bufferMeasurements()).toEqual({ entries: 0, bytes: 0, sessions: 0, creations: 0, overflowed: false })
}

function sizedMode(sessionId: string, bytes: number): V3SessionEvent {
  const event: V3SessionEvent = { kind: "mode", modeId: "" }
  const overhead = Buffer.byteLength(JSON.stringify({ sessionId, event }))
  return { kind: "mode", modeId: "x".repeat(bytes - overhead) }
}

for (const budget of ["per-session entries", "per-session bytes", "global entries", "global bytes"]) {
  test(`the ${budget} boundary overflows closed and all accounting resets`, () => {
    const registry = new V3SessionRegistry(), ticket = registry.beginCreation()
    if (budget === "per-session entries") {
      for (let i = 0; i < V3_NOTIFICATION_LIMITS.perSessionEntries; i++) registry.observe("id", { kind: "mode", modeId: "own" })
      expect(registry.bufferMeasurements().entries).toBe(V3_NOTIFICATION_LIMITS.perSessionEntries)
      registry.observe("id", { kind: "mode", modeId: "own" })
    } else if (budget === "global entries") {
      for (let i = 0; i < V3_NOTIFICATION_LIMITS.entries; i++) registry.observe(`id-${i}`, { kind: "mode", modeId: "own" })
      expect(registry.bufferMeasurements().entries).toBe(V3_NOTIFICATION_LIMITS.entries)
      registry.observe("overflow", { kind: "mode", modeId: "own" })
    } else if (budget === "per-session bytes") {
      registry.observe("id", sizedMode("id", V3_NOTIFICATION_LIMITS.perSessionBytes))
      expect(registry.bufferMeasurements().bytes).toBe(V3_NOTIFICATION_LIMITS.perSessionBytes)
      registry.observe("id", { kind: "mode", modeId: "own" })
    } else {
      for (let i = 0; i < V3_NOTIFICATION_LIMITS.bytes / V3_NOTIFICATION_LIMITS.perSessionBytes; i++) {
        const id = `id-${i}`
        registry.observe(id, sizedMode(id, V3_NOTIFICATION_LIMITS.perSessionBytes))
      }
      expect(registry.bufferMeasurements().bytes).toBe(V3_NOTIFICATION_LIMITS.bytes)
      registry.observe("overflow", { kind: "mode", modeId: "own" })
    }
    expect(ticket.overflow).toBe(true)
    expect(registry.bufferMeasurements().entries).toBe(0)
    expect(registry.bufferMeasurements().bytes).toBe(0)
    const subsequent = registry.beginCreation()
    expect(subsequent.overflow).toBe(true)
    registry.endCreation(ticket)
    registry.endCreation(subsequent)
    empty(registry)
    const next = registry.beginCreation()
    expect(next.overflow).toBe(false)
    registry.endCreation(next)
  })
}

for (const evidence of ["not_found", "foreign mode", "foreign tag"]) test(`a buffered ${evidence}, distinct-id flood and valid reply cannot admit`, async () => {
  const h = v3Harness()
  let beforeOverflow = 0, sending: Promise<void> = Promise.resolve()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const sessionId = "creating", mode = m.params._meta.kiro.modeId
      if (evidence === "not_found") p.notify("_kiro/customAgent/not_found", { sessionId, requestedAgent: mode })
      if (evidence === "foreign mode") p.notify("session/update", { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      if (evidence === "foreign tag") p.notify("_kiro/tools/didChange", { sessionId, tags: [{ tag: "@foreign/echo", source: "mcp" }] })
      for (let i = 0; i < V3_NOTIFICATION_LIMITS.entries - 1; i++) p.notify("session/update", { sessionId: `foreign-${i}`, update: { sessionUpdate: "current_mode_update", currentModeId: mode } })
      const registry = Reflect.get(h.client, "v3Sessions") as V3SessionRegistry
      sending = (async () => {
        for (let i = 0; i < 100 && registry.bufferMeasurements().entries < V3_NOTIFICATION_LIMITS.entries; i++) await new Promise<void>(resolve => setImmediate(resolve))
        beforeOverflow = registry.bufferMeasurements().entries
        p.notify("session/update", { sessionId: "overflow", update: { sessionUpdate: "current_mode_update", currentModeId: mode } })
        p.notify("_kiro/tools/didChange", { sessionId, tags: [] })
        p.reply(m.id, { sessionId, modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      })()
      return true
    })
    await expect(h.client.createSession()).rejects.toThrow("registration notification overflow")
    await sending
    expect(beforeOverflow).toBe(V3_NOTIFICATION_LIMITS.entries)
    empty(Reflect.get(h.client, "v3Sessions"))
    expect(h.client.sessionUsable("creating", "prompt")).toBe(false)
    expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toEqual([])
    expect(h.processes[0]!.messages.filter(m => m.result?.outcome?.optionId === "accept")).toEqual([])
  } finally { await h.dispose() }
})

for (const outcome of ["complete", "rollback", "shutdown"]) test(`buffer accounting clears after ${outcome}`, async () => {
  const h = v3Harness()
  try {
    await h.client.start()
    h.handle((m, p) => {
      if (m.method !== "session/new") return
      const mode = m.params._meta.kiro.modeId
      p.notify("session/update", { sessionId: "foreign", update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      if (outcome === "rollback") p.error(m.id, -32000, "creation refused")
      if (outcome === "complete") {
        p.notify("_kiro/tools/didChange", { sessionId: "creating", tags: [] })
        p.reply(m.id, { sessionId: "creating", modes: { currentModeId: mode }, configOptions: [{ id: "mode", currentValue: mode }] })
      }
      return true
    })
    const creating = h.client.createSession().catch(error => error)
    if (outcome === "shutdown") {
      await new Promise(resolve => setImmediate(resolve))
      expect(Reflect.get(h.client, "v3Sessions").bufferMeasurements().entries).toBe(1)
      await h.client.stop()
    }
    const result = await creating
    if (outcome === "complete") expect(result.sessionId).toBe("creating")
    else expect(result).toBeInstanceOf(Error)
    empty(Reflect.get(h.client, "v3Sessions"))
  } finally { await h.dispose() }
})
