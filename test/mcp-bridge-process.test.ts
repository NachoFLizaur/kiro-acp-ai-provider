import { afterEach, expect, test } from "bun:test"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createServer, type Server, type ServerResponse } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"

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

async function bridge(args: string[], pending: (res: ServerResponse) => void) {
  server = createServer((req, res) => {
    req.resume()
    if (req.url === "/health") res.end(JSON.stringify({ status: "ok" }))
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
  lines.on("line", line => {
    const message = JSON.parse(line)
    responses.get(message.id)?.(message)
  })
  return {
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
    const client = await bridge([], res => {
      res.once("close", () => { closedCount++; closed() })
      received()
    })
    const result = client.call(id)
    await pending
    client.cancel(typeof id === "number" ? String(id) : Number(id))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(closedCount).toBe(0)
    client.cancel(id)
    await gone
    expect((await result).result.isError).toBe(true)
  })
}

test("uses the bridge timeout supplied on the command line", async () => {
  const client = await bridge(["--timeout-ms", "20"], () => {})
  const response = await client.call(1)
  expect(response.result.isError).toBe(true)
})

for (const args of [[], ...["0", "-1", "0.1", "2147483648", "Infinity", "NaN"].map(value => ["--timeout-ms", value])]) {
  test(`keeps the fallback timeout for ${args.at(-1) ?? "missing argv"}`, async () => {
    const client = await bridge(args, res => {
      setTimeout(() => res.end(JSON.stringify({ status: "success", result: "done" })), 50)
    })
    expect((await client.call(1)).result).toEqual({ content: [{ type: "text", text: "done" }] })
  })
}
