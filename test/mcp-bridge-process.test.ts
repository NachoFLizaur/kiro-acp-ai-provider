import { afterEach, expect, test } from "bun:test"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createServer, type Server, type ServerResponse } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { parseBridgeOptions } from "../src/mcp-bridge-options"

let child: ChildProcessWithoutNullStreams | undefined
let server: Server | undefined
let dir: string | undefined

afterEach(async () => {
  if (child) {
    const exited = new Promise<void>(resolve => child!.once("exit", () => resolve()))
    child.kill()
    await exited
    child = undefined
  }
  if (server) {
    server.closeAllConnections()
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = undefined
  }
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function bridge(args: string[], pending: (res: ServerResponse) => void, health?: (res: ServerResponse) => void) {
  let healthChecks = 0
  server = createServer((req, res) => {
    req.resume()
    if (req.url === "/health") {
      healthChecks++
      if (health) health(res)
      else res.end(JSON.stringify({ status: "ok" }))
    }
    else pending(res)
  })
  await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as { port: number }).port
  dir = mkdtempSync(join(tmpdir(), "bridge-process-"))
  const tools = join(dir, "tools.json")
  writeFileSync(tools, JSON.stringify({
    tools: [{ name: "bash", description: "", inputSchema: { type: "object" } }], ipcPort: port,
  }))
  child = spawn(process.execPath, ["src/mcp-bridge.ts", "--tools", tools, ...args])
  child.stderr.resume()
  const lines = createInterface({ input: child.stdout })
  const responses = new Map<number | string, (value: any) => void>()
  const received: any[] = []
  lines.on("line", line => {
    const message = JSON.parse(line)
    received.push(message)
    responses.get(message.id)?.(message)
  })
  return {
    received,
    healthChecks: () => healthChecks,
    ping(id: number | string) {
      const result = new Promise<any>(resolve => responses.set(id, resolve))
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "ping" }) + "\n")
      return result
    },
    cancel(id: number | string) {
      child!.stdin.write(JSON.stringify({
        jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id },
      }) + "\n")
    },
    call(id: number | string) {
      const result = new Promise<any>(resolve => responses.set(id, resolve))
      child!.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "bash" } }) + "\n")
      return result
    },
  }
}

for (const id of [7, "7"]) {
  test(`cancels only the pending HTTP request for ${typeof id} ids`, async () => {
    let received!: () => void
    let closed!: () => void
    let closedCount = 0
    const pending = new Promise<void>(resolve => { received = resolve })
    const gone = new Promise<void>(resolve => { closed = resolve })
    let calls = 0
    const client = await bridge([], res => {
      if (++calls > 1) {
        res.end(JSON.stringify({ status: "success", result: "done" }))
        return
      }
      res.once("close", () => { closedCount++; closed() })
      received()
    })
    void client.call(id)
    await pending
    client.cancel(typeof id === "number" ? String(id) : Number(id))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closedCount).toBe(0)
    client.cancel(id)
    await gone
    expect((await client.call("next")).result).toEqual({ content: [{ type: "text", text: "done" }] })
    expect(client.received.some(message => message.id === id)).toBe(false)
    expect(client.healthChecks()).toBe(1)
  })
}

test("does not start a tool request cancelled during its health check", async () => {
  let checking!: () => void
  let healthResponse!: ServerResponse
  const started = new Promise<void>(resolve => { checking = resolve })
  let toolCalls = 0
  const client = await bridge([], res => {
    toolCalls++
    res.end(JSON.stringify({ status: "success", result: "done" }))
  }, res => {
    if (!healthResponse) {
      healthResponse = res
      checking()
    } else res.end(JSON.stringify({ status: "ok" }))
  })
  void client.call("cancelled")
  await started
  client.cancel("cancelled")
  await client.ping("cancel-received")
  healthResponse.end(JSON.stringify({ status: "ok" }))
  await client.call("next")
  expect(toolCalls).toBe(1)
  expect(client.received.some(message => message.id === "cancelled")).toBe(false)
})

test("uses the bridge timeout supplied on the command line", async () => {
  const client = await bridge(["--timeout-ms", "20"], () => {})
  const response = await client.call(1)
  expect(response.result.isError).toBe(true)
})

for (const args of [[], ...["0", "-1", "0.1", "2147483648", "Infinity", "NaN"].map(value => ["--timeout-ms", value])]) {
  test(`keeps the fallback timeout for ${args.at(-1) ?? "missing argv"}`, () => {
    expect(parseBridgeOptions(["--tools", "tools.json", ...args]).timeoutMs).toBe(2_730_000)
  })
}
