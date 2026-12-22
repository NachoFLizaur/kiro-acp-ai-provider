import { expect, test } from "bun:test"
import { lostTurn, rememberLostTurn, replayLostTurns } from "../src/lost-turns"
import { TurnRegistry } from "../src/turn-registry"

const batch = (ids: string[], hostSessionId = "host") => {
  const client = {}, registry = new TurnRegistry()
  rememberLostTurn(client, ids, { sessionId: "lost", hostSessionId }, registry)
  return { client, registry, states: () => ids.map(id => lostTurn(client, id)?.state) }
}
const open = new AbortController().signal

test("replaying one result of a batch leaves its sibling waiting and cancellable", async () => {
  const { client, registry, states } = batch(["first", "second"])
  const sent = Promise.resolve({ stopReason: "end_turn" })
  expect(replayLostTurns(client, ["first"], sent, open, registry).map(turn => turn.sessionId)).toEqual(["lost"])
  await sent
  expect(states()).toEqual(["replayed", "waiting"])
  expect(registry.cancel({ sessionId: "host" })).toBe(true)
  expect(states()).toEqual(["replayed", "cancelled"])
})

test("a turn stops being cancellable once every result was replayed", () => {
  const { client, registry, states } = batch(["first", "second"])
  const sent = Promise.resolve({ stopReason: "end_turn" })
  replayLostTurns(client, ["first"], sent, open, registry)
  replayLostTurns(client, ["second"], sent, open, registry)
  expect(states()).toEqual(["replayed", "replayed"])
  expect(registry.cancel({ sessionId: "host" })).toBe(false)
})

test("a failed replay makes only its own results wait again", async () => {
  const { client, registry, states } = batch(["first", "second"])
  replayLostTurns(client, ["second"], Promise.resolve({ stopReason: "end_turn" }), open, registry)
  replayLostTurns(client, ["first"], Promise.reject(new Error("lost again")), open, registry)
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(states()).toEqual(["waiting", "replayed"])
  expect(registry.cancel({ sessionId: "host" })).toBe(true)
  expect(states()).toEqual(["cancelled", "replayed"])
})

test("forgetting the oldest result of a batch keeps its sibling cancellable", () => {
  const { client, registry, states } = batch(["old", "kept"], "first host")
  rememberLostTurn(client, Array.from({ length: 999 }, (_, i) => `new-${i}`), { sessionId: "new", hostSessionId: "other host" }, registry)
  expect(states()).toEqual([undefined, "waiting"])
  expect(registry.cancel({ sessionId: "first host" })).toBe(true)
  expect(states()).toEqual([undefined, "cancelled"])
})
