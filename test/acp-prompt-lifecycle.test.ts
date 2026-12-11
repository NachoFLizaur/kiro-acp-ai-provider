import { expect, mock, test } from "bun:test"
import { PassThrough } from "node:stream"
import { createInterface } from "node:readline"
import { ACPClient } from "../src/acp-client"

test.each([false, true])("a late prompt reply keeps the newer update handler (rejected: %s)", async (rejected) => {
  const client = new ACPClient({ cwd: process.env.TMPDIR! })
  const internal = client as any
  const stdin = new PassThrough()
  const lines = createInterface({ input: stdin })
  const requests: Array<{ id: number }> = []
  lines.on("line", (line) => requests.push(JSON.parse(line)))
  internal.running = true
  internal.process = { stdin }
  const abort = new AbortController()
  const first = client.prompt({ sessionId: "session", prompt: [], onUpdate: mock(), signal: abort.signal })
    .catch(() => ({ stopReason: "failed" }))
  abort.abort()
  const nextUpdate = mock()
  const next = client.prompt({ sessionId: "session", prompt: [], onUpdate: mock() })
  client.setPromptCallback("session", nextUpdate)
  internal.handleLine(JSON.stringify({ jsonrpc: "2.0", id: requests[0]!.id,
    ...(rejected ? { error: { code: -1, message: "cancelled" } } : { result: { stopReason: "cancelled" } }),
  }))
  await first
  internal.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
    sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "next" } },
  } }))
  internal.handleLine(JSON.stringify({ jsonrpc: "2.0", id: requests.at(-1)!.id, result: { stopReason: "end_turn" } }))
  await next
  lines.close()
  stdin.end()
  expect(nextUpdate).toHaveBeenCalledTimes(1)
  expect(internal.promptCallbacks.size).toBe(0)
})
