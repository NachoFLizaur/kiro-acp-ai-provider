import { expect, test } from "bun:test"
import type { ACPSession } from "../src/acp-client"
import { V3SessionRegistry, V3_FORGOTTEN_SESSION_LIMIT } from "../src/v3-session-registry"

const session = (sessionId: string) => ({ sessionId, modes: { currentModeId: "own", availableModes: [] },
  configOptions: [{ id: "mode", currentValue: "own" }], models: { currentModelId: "model", availableModels: [] } }) satisfies ACPSession

test("sessions have one status through registration, load, failure, closing and forgetting", () => {
  const registry = new V3SessionRegistry()
  const entry = registry.begin("a", "own")
  expect(entry.status).toEqual({ kind: "registering" })
  expect(registry.isReady("a")).toBe(false)
  registry.complete(entry, session("a"))
  expect(entry.status).toEqual({ kind: "registering" })
  registry.observe("a", { kind: "tools", tags: [] })
  expect(entry.status).toEqual({ kind: "ready" })
  const loaded = registry.begin("a", "own", undefined, true)
  expect(loaded.status).toEqual({ kind: "loading" })
  expect(() => registry.complete(entry, session("a"))).toThrow("superseded")
  registry.complete(loaded, session("a"))
  expect(loaded.status).toEqual({ kind: "loading" })
  registry.observe("a", { kind: "tools", tags: [] })
  expect(loaded.status).toEqual({ kind: "ready" })
  registry.fail("a", "agent-not-found")
  expect(loaded.status).toEqual({ kind: "failed", cause: "agent-not-found" })
  registry.fail("a", "foreign-mode")
  expect(loaded.status).toEqual({ kind: "failed", cause: "agent-not-found" })
  expect(registry.close("a")).toBe(true)
  expect(loaded.status).toEqual({ kind: "closing" })
  expect(registry.close("a")).toBe(false)
  registry.forget("a")
  expect(registry.get("a")).toBeUndefined()
  expect(registry.isForgotten("a")).toBe(true)
  expect(registry.error("a").modeCause).toBe("closed-session")
  expect(Object.keys(loaded).filter(key => ["confirmation", "pending", "error", "closing"].includes(key))).toEqual([])
})

test("forgotten identifiers are capped and the oldest is evicted", () => {
  const registry = new V3SessionRegistry()
  for (let i = 0; i <= V3_FORGOTTEN_SESSION_LIMIT; i++) registry.forget(`id-${i}`)
  expect(registry.isForgotten("id-0")).toBe(false)
  expect(registry.isForgotten("id-1")).toBe(true)
  expect(registry.isForgotten(`id-${V3_FORGOTTEN_SESSION_LIMIT}`)).toBe(true)
  expect(registry.error("id-0").modeCause).toBe("unknown-session")
})

test("only the matching creation receives buffered failure evidence", () => {
  const registry = new V3SessionRegistry()
  const a = registry.beginCreation(), b = registry.beginCreation()
  registry.observe("a", { kind: "failure", cause: "agent-not-found" })
  const first = registry.begin("a", "own", undefined, false, a)
  const second = registry.begin("b", "own", undefined, false, b)
  expect(first.status).toEqual({ kind: "failed", cause: "agent-not-found" })
  registry.complete(second, session("b"))
  registry.observe("b", { kind: "tools", tags: [] })
  expect(registry.isReady("b")).toBe(true)
  registry.endCreation(a)
  registry.endCreation(b)
  registry.clear()
  expect(registry.get("a")).toBeUndefined()
  expect(registry.get("b")).toBeUndefined()
})

test("buffer overflow never turns discarded failure evidence into an admitted creation", () => {
  const registry = new V3SessionRegistry()
  const ticket = registry.beginCreation()
  for (let i = 0; i < 257; i++) registry.observe(`id-${i}`, { kind: "failure", cause: "agent-not-found" })
  const entry = registry.begin("result", "own", undefined, false, ticket)
  expect(entry.status).toEqual({ kind: "failed", cause: "registration-overflow" })
  expect(() => registry.complete(entry, session("result"))).toThrow("notification overflow")
  registry.endCreation(ticket)
})

test("tool observation alone cannot promote an unchecked reply or a foreign inline mode", () => {
  const registry = new V3SessionRegistry()
  const entry = registry.begin("a", "own")
  registry.observe("a", { kind: "tools", tags: [] })
  expect(registry.isReady("a")).toBe(false)
  expect(() => registry.complete(entry, { ...session("a"), modes: { currentModeId: "vibe", availableModes: [] } })).toThrow("session mode mismatch")
  expect(registry.isReady("a")).toBe(false)
  registry.complete(entry, session("a"))
  expect(registry.isReady("a")).toBe(true)
})
