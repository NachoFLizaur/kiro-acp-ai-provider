import { afterEach, expect, jest, mock, test } from "bun:test"
import { LaneRouter } from "../src/lane-router"
import { createIPCServer } from "../src/ipc-server"

afterEach(() => { jest.useRealTimers() })

test("cancelled bridge calls never fall back to another lane or its successor", () => {
  jest.useFakeTimers()
  const cancel = mock()
  const a = mock()
  const b = mock()
  const next = mock()
  const router = new LaneRouter(cancel)
  router.register("A", a, "bridge-A")
  router.register("B", b, "bridge-B")
  router.route({ callId: "a", toolName: "read", args: {}, laneId: "bridge-A" })
  expect(a).toHaveBeenCalledTimes(1)
  router.unregister("A")
  router.route({ callId: "buffered-A", toolName: "read", args: {}, laneId: "bridge-A" })
  router.route({ callId: "buffered-C", toolName: "read", args: {}, laneId: "bridge-C" })
  expect(router.getBufferedCallCount()).toBe(2)
  router.cancel("bridge-A")
  expect(cancel.mock.calls.map(([call]) => call.callId)).toEqual(["buffered-A"])
  router.route({ callId: "late-A", toolName: "read", args: {}, laneId: "bridge-A" })
  router.register("A", next, "bridge-next")
  jest.advanceTimersByTime(2_000)
  expect(cancel.mock.calls.map(([call]) => call.callId)).toEqual(["buffered-A", "late-A", "buffered-C"])
  expect(b).not.toHaveBeenCalled()
  expect(next).not.toHaveBeenCalled()
  router.route({ callId: "b", toolName: "read", args: {}, laneId: "bridge-B" })
  router.route({ callId: "next", toolName: "read", args: {}, laneId: "bridge-next" })
  expect(b).toHaveBeenCalledTimes(1)
  expect(next).toHaveBeenCalledTimes(1)
  router.clear()
})

test("IPC settles only calls from the cancelled bridge", async () => {
  const ipc = createIPCServer()
  const port = await ipc.start()
  const router = ipc.getLaneRouter()
  const a = mock()
  const b = mock()
  router.register("A", a, "bridge-A")
  router.register("B", b, "bridge-B")
  const hold = (callId: string, laneId: string) => fetch(`http://127.0.0.1:${port}/tool/pending`, {
    method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}`, "content-type": "application/json" },
    body: JSON.stringify({ callId, laneId, toolName: "read", args: {} }),
  }).then((response) => response.json())
  try {
    router.unregister("A")
    const pending = hold("buffered", "bridge-A")
    const unrelated = hold("unrelated", "bridge-B")
    for (let i = 0; i < 100 && ipc.getPendingCount() < 2; i++) await Bun.sleep(2)
    expect(ipc.getPendingCount()).toBe(2)
    router.cancel("bridge-A")
    expect(await pending).toMatchObject({ code: "TOOL_CANCELLED" })
    expect(ipc.getPendingCount()).toBe(1)
    expect(await hold("late", "bridge-A")).toMatchObject({ code: "TOOL_CANCELLED" })
    expect(b).toHaveBeenCalledTimes(1)
    ipc.resolveToolResult({ callId: "unrelated", result: "ok" })
    expect(await unrelated).toMatchObject({ status: "success", result: "ok" })
    expect(ipc.cancelToolCall("missing")).toBe(false)
  } finally {
    await ipc.stop()
  }
})

test("a closed tagged bridge request cannot reach its lane after registration", async () => {
  const ipc = createIPCServer()
  const port = await ipc.start()
  const router = ipc.getLaneRouter()
  const delivered = mock()
  const controller = new AbortController()
  const pending = fetch(`http://127.0.0.1:${port}/tool/pending`, {
    method: "POST", signal: controller.signal,
    headers: { authorization: `Bearer ${ipc.getSecret()}`, "content-type": "application/json" },
    body: JSON.stringify({ callId: "closed", laneId: "bridge-A", toolName: "read", args: {} }),
  }).catch(() => undefined)
  try {
    for (let i = 0; i < 100 && !ipc.hasPendingCall("closed"); i++) await Bun.sleep(2)
    expect(router.getBufferedCallCount()).toBe(1)
    controller.abort()
    await pending
    for (let i = 0; i < 100 && ipc.hasPendingCall("closed"); i++) await Bun.sleep(2)
    expect(ipc.hasPendingCall("closed")).toBe(false)
    expect(ipc.hasRetiredCall("closed")).toBe(true)
    expect(router.getBufferedCallCount()).toBe(0)
    router.register("A", delivered, "bridge-A")
    expect(delivered).not.toHaveBeenCalled()
  } finally {
    controller.abort()
    await pending
    await ipc.stop()
  }
})
