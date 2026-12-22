import { expect, test } from "bun:test"
import { createIPCServer } from "../src/ipc-server"

async function held(allowed: () => boolean = () => true, callMs?: number) {
  const server = createIPCServer({ canDeliverResult: allowed, ...(callMs ? { callMs } : {}) })
  await server.start()
  let admitted!: () => void
  const admission = new Promise<void>(resolve => { admitted = resolve })
  server.getLaneRouter().register("session", () => admitted(), "lane", "turn")
  const abort = new AbortController()
  const response = fetch(`http://127.0.0.1:${server.getPort()}/tool/pending`, {
    method: "POST", signal: abort.signal, headers: { authorization: `Bearer ${server.getSecret()}` },
    body: JSON.stringify({ callId: "call", toolName: "echo", laneId: "lane", laneGeneration: "turn" })
  }).then(reply => reply.json(), () => undefined)
  await admission
  return { server, abort, response }
}

test("a written host result is reported once the response has been sent", async () => {
  const h = await held()
  try {
    const written = h.server.resultWritten!("call")
    h.server.resolveToolResult({ callId: "call", result: "output" })
    expect(await written).toBe(true)
    expect(await h.response).toEqual({ status: "success", result: "output" })
    expect(await h.server.resultWritten!("call")).toBe(false)
  } finally { await h.server.stop() }
})

test("a refused host result is not reported as written although a response was sent", async () => {
  let allowed = true
  const h = await held(() => allowed)
  try {
    const written = h.server.resultWritten!("call")
    h.server.resolveToolResult({ callId: "call", result: "output" })
    allowed = false
    expect(await written).toBe(false)
    expect((await h.response as any).code).toBe("TOOL_CANCELLED")
  } finally { await h.server.stop() }
})

test("the answer to a timed-out call is not reported as written", async () => {
  const h = await held(undefined, 50)
  try {
    expect(await h.server.resultWritten!("call")).toBe(false)
    expect((await h.response as any).error).toContain("tool time limit")
  } finally { await h.server.stop() }
})

for (const ending of ["cancelled", "closed", "stopped"]) test(`a ${ending} call is not reported as written`, async () => {
  const h = await held()
  try {
    const written = h.server.resultWritten!("call")
    if (ending === "cancelled") h.server.cancelToolCall("call")
    else if (ending === "closed") h.abort.abort()
    else await h.server.stop()
    expect(await written).toBe(false)
    await h.response
  } finally { await h.server.stop() }
})

test("a text result cut to the bridge limit is still reported as written", async () => {
  const h = await held()
  try {
    const written = h.server.resultWritten!("call")
    h.server.resolveToolResult({ callId: "call", result: "x".repeat(600_000) })
    expect(await written).toBe(true)
    expect((await h.response as any).result.length).toBeLessThan(600_000)
  } finally { await h.server.stop() }
})
