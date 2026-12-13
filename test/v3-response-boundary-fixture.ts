import { expect, spyOn } from "bun:test"
import { readFileSync } from "node:fs"
import { KiroACPLanguageModel } from "../src/kiro-acp-model"
import { v3Harness } from "./v3-fixtures"

export async function responseBoundaryCase(kind: "single" | "parallel" | "loader" | "unannounced") {
  const h = v3Harness(), timers: Array<ReturnType<typeof setTimeout>> = []
  let pending: ReturnType<typeof spyOn> | undefined, timerSpy: ReturnType<typeof spyOn> | undefined
  let fallback = false
  try {
    await h.client.start()
    pending = spyOn(h.client.getIPCServer()!, "hasPendingCall").mockReturnValue(true)
    const schedule = globalThis.setTimeout
    timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: any[]) => void, delay?: number, ...args: any[]) => {
      const timer = schedule(() => { if (delay === 1500) fallback = true; callback(...args) }, delay)
      timers.push(timer)
      return timer
    }) as any)
    h.handle((m, p) => {
      if (m.method !== "session/prompt") return
      const sessionId = m.params.sessionId
      const bridge = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0]
      const path = bridge.args[bridge.args.indexOf("--tools") + 1], file = JSON.parse(readFileSync(path, "utf8"))
      const update = (value: unknown) => p.notify("session/update", { sessionId, update: value })
      const announce = (id: string) => update({ sessionUpdate: "tool_call", toolCallId: id, toolName: "echo", rawInput: {} })
      const boundary = () => update({ sessionUpdate: "session_info_update", _meta: { kiro: { kind: "context_usage", usagePercentage: 1 } } })
      const route = (id: string) => h.client.getLaneRouter()!.route({ callId: id, toolName: "echo", args: {}, laneId: path, laneGeneration: file.laneGeneration })
      if (kind === "loader") {
        update({ sessionUpdate: "tool_call", toolCallId: "loader", rawInput: { id: `tool::${bridge.name}::echo` }, _meta: { kiro: { toolOrigin: "default" } } })
        boundary()
      }
      if (kind === "unannounced") {
        route("one")
        setTimeout(() => { route("two"); boundary() }, 160)
      } else {
        announce("one")
        if (kind === "parallel") { announce("two"); boundary() }
        if (kind === "single") boundary()
        setTimeout(() => route("one"), 10)
        if (kind !== "single") setTimeout(() => {
          if (kind === "loader") announce("two")
          route("two")
          if (kind === "loader") boundary()
        }, 160)
      }
      return true
    })
    const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
    const calls: string[] = []
    for await (const part of (await model.doStream({ tools: [{ type: "function", name: "echo", inputSchema: { type: "object", properties: {} } }],
      prompt: [{ role: "user", content: [{ type: "text", text: "call" }] }],
    })).stream) if (part.type === "tool-call") calls.push(part.toolCallId)
    expect(calls).toEqual(kind === "single" ? ["one"] : ["one", "two"])
    expect(fallback).toBe(false)
  } finally {
    timerSpy?.mockRestore()
    for (const timer of timers) clearTimeout(timer)
    pending?.mockRestore()
    await h.dispose()
  }
}
