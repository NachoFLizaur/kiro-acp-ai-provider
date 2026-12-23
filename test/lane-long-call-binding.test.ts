import { expect, spyOn, test } from "bun:test"
import { LaneRouter } from "../src/lane-router"

test("a v3 call that runs past the announcement lifetime keeps its binding while stale ones are swept", () => {
  let now = 1_000_000
  const clock = spyOn(Date, "now").mockImplementation(() => now), router = new LaneRouter()
  try {
    router.register("s", () => {}, "lane", "turn")
    router.route({ callId: "long", toolName: "echo", args: { n: 1 }, laneId: "lane", laneGeneration: "turn" })
    router.correlate("s", "native-long", "echo", { n: 1 }, "bridge")
    router.correlate("s", "native-stale", "echo", { n: 2 }, "bridge")
    now += 6 * 60_000
    router.correlate("s", "native-new", "echo", { n: 3 }, "bridge")
    expect(router.getHostCallId("s", "native-long")).toBe("long")
    expect(router.hasToolCall("s", "native-stale", "bridge")).toBe(false)
    expect(router.hasToolCall("s", "native-new", "bridge")).toBe(true)
    router.withdraw("long")
    expect(router.hasToolCall("s", "native-long", "bridge")).toBe(false)
  } finally { router.clear(); clock.mockRestore() }
})
