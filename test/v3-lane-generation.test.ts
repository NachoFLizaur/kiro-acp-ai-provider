import { expect, mock, test } from "bun:test"
import { LaneRouter } from "../src/lane-router"

const call = (callId: string, laneGeneration?: string, laneId = "bridge") => ({ callId, toolName: "echo", args: {}, laneId, laneGeneration })

test("a cancelled bridge path admits only a fresh generation", () => {
  const cancel = mock(() => {}), old = mock(() => {}), next = mock(() => {})
  const router = new LaneRouter(cancel)
  router.register("session", old, "bridge", "old")
  router.route(call("old-call", "old"))
  router.cancel("bridge")
  router.route(call("before-register", "old"))
  router.register("session", next, "bridge", "next")
  router.route(call("late-old", "old"))
  router.route(call("missing-generation"))
  router.route(call("next-call", "next"))
  expect(old).toHaveBeenCalledTimes(1)
  expect(next.mock.calls).toEqual([[call("next-call", "next")]])
  expect(cancel.mock.calls.map(([value]) => value.callId)).toEqual(["before-register", "late-old", "missing-generation"])
  router.clear()
})

test("a delayed cancellation cannot revoke the newer generation", () => {
  const cancel = mock(() => {}), next = mock(() => {}), router = new LaneRouter(cancel)
  router.register("session", mock(), "bridge", "old")
  router.cancel("bridge", "old")
  router.register("session", next, "bridge", "next")
  router.cancel("bridge", "old")
  router.route(call("next-call", "next"))
  router.route(call("late-old", "old"))
  expect(next).toHaveBeenCalledTimes(1)
  expect(cancel.mock.calls.map(([value]) => value.callId)).toEqual(["late-old"])
  router.clear()
})

test("buffered cancelled generations stay rejected when a lane re-registers", () => {
  const cancel = mock(() => {}), next = mock(() => {}), router = new LaneRouter(cancel)
  router.register("session", mock(), "bridge", "old")
  router.unregister("session")
  router.route(call("buffered", "old"))
  router.cancel("bridge", "old")
  router.register("session", next, "bridge", "next")
  router.route(call("next-call", "next"))
  expect(cancel.mock.calls.map(([value]) => value.callId)).toEqual(["buffered"])
  expect(next).toHaveBeenCalledTimes(1)
  expect(router.getBufferedCallCount()).toBe(0)
  router.clear()
})

test("legacy cancellation remains permanent and a different path stays independent", () => {
  const cancel = mock(() => {}), next = mock(() => {}), router = new LaneRouter(cancel)
  router.register("old", mock(), "old-path")
  router.cancel("old-path")
  router.register("replacement", next, "old-path")
  router.route(call("old-call", undefined, "old-path"))
  router.register("new", next, "new-path")
  router.route(call("new-call", undefined, "new-path"))
  expect(cancel.mock.calls.map(([value]) => value.callId)).toEqual(["old-call"])
  expect(next.mock.calls).toEqual([[call("new-call", undefined, "new-path")]])
  router.clear()
})

test("bounded tombstones cannot admit an evicted old snapshot into a current lane", () => {
  const cancel = mock(() => {}), next = mock(() => {}), router = new LaneRouter(cancel)
  for (let i = 0; i < 1100; i++) { router.register("session", mock(), "bridge", `generation-${i}`); router.cancel("bridge") }
  expect(Reflect.get(router, "cancelledLanes").size).toBe(1000)
  router.register("session", next, "bridge", "current")
  router.route(call("evicted-old", "generation-0"))
  router.route(call("missing-generation"))
  router.route(call("current-call", "current"))
  expect(cancel.mock.calls.map(([value]) => value.callId)).toEqual(["evicted-old", "missing-generation"])
  expect(next.mock.calls).toEqual([[call("current-call", "current")]])
  router.clear()
})

test("an unattributed legacy call cannot bypass a generation-bound lane", () => {
  const cancelled = mock(() => {}), handler = mock(() => {}), router = new LaneRouter(cancelled)
  router.register("session", handler, "bridge", "current")
  router.route({ callId: "unattributed", toolName: "echo", args: {} })
  expect(handler).not.toHaveBeenCalled()
  expect(cancelled).toHaveBeenCalledTimes(1)
  router.clear()
})

test("buffered unattributed calls cannot enter a newly registered generation", () => {
  const cancelled = mock(() => {}), handler = mock(() => {}), router = new LaneRouter(cancelled)
  router.route({ callId: "buffered", toolName: "echo", args: {} })
  router.register("session", handler, "bridge", "current")
  expect(handler).not.toHaveBeenCalled()
  expect(cancelled).toHaveBeenCalledTimes(1)
  expect(router.getBufferedCallCount()).toBe(0)
  router.clear()
})

test("legacy correlation and fallback cannot select generation-bound lanes", () => {
  const cancelled = mock(() => {}), handler = mock(() => {}), router = new LaneRouter(cancelled)
  router.register("a", handler, "a-path", "a-generation")
  router.register("b", handler, "b-path", "b-generation")
  router.correlate("a", "reservation", "echo", {})
  const pending = { callId: "unattributed", toolName: "echo", args: {} }
  router.route(pending)
  expect(handler).not.toHaveBeenCalled()
  expect(router.getBufferedCallCount()).toBe(1)
  Reflect.get(router, "routeFallback").call(router, pending)
  expect(handler).not.toHaveBeenCalled()
  expect(cancelled).toHaveBeenCalledTimes(1)
  router.clear()
})
