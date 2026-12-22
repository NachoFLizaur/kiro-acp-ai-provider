import { expect, test } from "bun:test"
import { createIPCServer, type PendingToolCall } from "../src/ipc-server"
import { LaneRouter } from "../src/lane-router"
import { releaseToolCallArguments, toolCallArgumentsMatch } from "../src/tool-call-identity"

for (const path of ["withdraw", "settle", "cancel"] as const) {
  test(`${path} releases the router's charge and leaves the host's call unchanged`, () => {
    const router = new LaneRouter(), args = { text: "x".repeat(4096) }
    const call = { callId: "call", toolName: "echo", args, laneId: "lane", laneGeneration: "turn" }
    router.register("session", () => {}, "lane", "turn")
    router.route(call)
    if (path === "withdraw") router.withdraw("call")
    else if (path === "settle") router.settle("call", () => {})
    else router.cancel("lane", "turn")
    expect(call.args).toBe(args)
    expect(args).toEqual({ text: "x".repeat(4096) })
    expect(Reflect.get(router, "pendingArgumentBytes")).toBe(0)
    expect(Reflect.get(router, "admittedCalls").size).toBe(0)
    router.clear()
  })
}

test("a host that still reads a cancelled call sees its original arguments", async () => {
  const server = createIPCServer()
  await server.start()
  const received = new Promise<PendingToolCall>(resolve => server.getLaneRouter().register("session", resolve))
  try {
    const response = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
      method: "POST",
      headers: { authorization: `Bearer ${server.getSecret()}` },
      body: JSON.stringify({ callId: "call", toolName: "echo", args: { path: "file" } })
    })
    const call = await received
    expect(server.cancelToolCall("call")).toBe(true)
    await response
    expect(call.args).toEqual({ path: "file" })
  } finally { await server.stop() }
})

test("a call without its arguments still matches only the arguments it was admitted with", () => {
  const router = new LaneRouter(), call = { callId: "call", toolName: "echo", args: { path: "file" }, laneId: "lane" }
  router.register("session", () => {}, "lane")
  router.route(call)
  const released = releaseToolCallArguments(call)
  expect(released).toEqual({ ...call, args: {} })
  expect(call.args).toEqual({ path: "file" })
  expect(toolCallArgumentsMatch(released, { path: "file" })).toBe(true)
  expect(toolCallArgumentsMatch(released, {})).toBe(false)
  router.clear()
})
