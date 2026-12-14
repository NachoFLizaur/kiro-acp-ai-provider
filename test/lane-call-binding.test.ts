import { expect, test } from "bun:test"
import { LaneRouter } from "../src/lane-router"
import type { PendingToolCall } from "../src/ipc-server"

const call = (callId: string, args: Record<string, unknown> = { path: "same" }): PendingToolCall =>
  ({ callId, toolName: "echo", args, laneId: "lane", laneGeneration: "turn" })

test("identical parallel host calls bind to distinct native announcements", () => {
  const router = new LaneRouter()
  router.register("s", () => {}, "lane", "turn")
  router.route(call("a"))
  router.route(call("b"))
  router.correlate("s", "native-1", "echo", { path: "same" })
  router.correlate("s", "native-2", "echo", { path: "same" })
  expect([router.getHostCallId("s", "native-1"), router.getHostCallId("s", "native-2")]).toEqual(["a", "b"])
  router.clear()
})

test("a withdrawn host call is never bound to a later announcement", () => {
  const router = new LaneRouter()
  router.register("s", () => {}, "lane", "turn")
  router.route(call("withdrawn", {}))
  router.withdraw("withdrawn")
  router.route(call("live", {}))
  router.correlate("s", "native", "echo", {})
  expect(router.getHostCallId("s", "native")).toBe("live")
  router.clear()
})

test("a generation lane tracks at most 1000 host calls and cancels the next", () => {
  const cancelled: string[] = [], handled: string[] = []
  const router = new LaneRouter(c => { cancelled.push(c.callId) })
  router.register("s", c => { handled.push(c.callId) }, "lane", "turn")
  for (let i = 0; i <= 1000; i++) router.route(call(`c${i}`, { i }))
  expect(handled.length).toBe(1000)
  expect(cancelled).toEqual(["c1000"])
  router.clear()
})
