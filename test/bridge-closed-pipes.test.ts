import { afterAll, afterEach, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "bridge-pipes-")), script = join(root, "bridge.mjs"), node = Bun.which("node")
const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
afterAll(() => rmSync(root, { recursive: true, force: true }))
const built = Bun.build({ entrypoints: [join(import.meta.dir, "../src/mcp-bridge.ts")], target: "node", format: "esm" })
  .then(async result => { await Bun.write(script, result.outputs[0]!) })

async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done();) {
    if (Date.now() > end) throw new Error("The bridge did not react")
    await Bun.sleep(5)
  }
}

async function bridge(runtime: string, persistent: boolean, answer = false) {
  await built
  const requests: string[] = []
  const host = http.createServer((req, res) => {
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      requests.push(`${req.url} ${body ? JSON.parse(body).reason ?? "" : ""}`.trim())
      if (req.url !== "/tool/pending") res.end(JSON.stringify({ status: "ok" }))
      else if (answer) res.end(JSON.stringify({ status: "success", result: "done" }))
    })
  })
  await new Promise<void>(resolve => host.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => { host.closeAllConnections(); host.close() })
  const tools = join(mkdtempSync(join(root, "case-")), "tools.json")
  writeFileSync(tools, JSON.stringify({ tools: [{ name: "echo", description: "x".repeat(300_000), inputSchema: {} }], ipcSecret: "secret",
    ipcPort: (host.address() as AddressInfo).port, ...(persistent ? { refreshOnCall: true, laneGeneration: "turn" } : {}) }))
  const proc = spawn(runtime, [script, "--tools", tools], { stdio: ["pipe", "pipe", "pipe"] })
  cleanups.push(() => { proc.kill("SIGKILL") })
  let stdout = "", stderr = "", ended: number | string | null | undefined
  proc.stdout.on("data", chunk => { stdout += chunk }); proc.stderr.on("data", chunk => { stderr += chunk })
  proc.stdin.on("error", () => {}); proc.once("exit", (code, signal) => { ended = code ?? signal })
  const send = (id: number, method: string, params = {}) => { proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n") }
  send(1, "initialize")
  await until(() => stdout.includes('"id":1'))
  return { proc, requests, send, stdout: () => stdout, stderr: () => stderr, ended: () => ended }
}

for (const [name, runtime] of [["Bun", process.execPath], ["Node", node]] as const) for (const engine of ["v2", "v3"]) {
  test.skipIf(!runtime || process.platform === "win32")(`${name}: a ${engine} bridge whose reader is gone ends its open call and exits quietly`, async () => {
    const f = await bridge(runtime!, engine === "v3")
    f.send(2, "tools/call", { name: "echo", arguments: {} })
    await until(() => f.requests.includes("/tool/pending"))
    f.proc.stdout.destroy()
    f.send(3, "tools/list"); f.send(4, "tools/list")
    await until(() => f.ended() !== undefined)
    expect(f.ended()).toBe(0)
    expect(f.stderr()).not.toContain("EPIPE")
    expect(f.requests.includes("/tool/cancel bridge-closed")).toBe(engine === "v3")
  }, 30_000)

  test.skipIf(!runtime || process.platform === "win32")(`${name}: a ${engine} bridge keeps answering when nobody reads its log`, async () => {
    const f = await bridge(runtime!, engine === "v3", true)
    f.proc.stderr.destroy()
    await new Promise<void>(resolve => { f.proc.stderr.once("close", () => resolve()) })
    // Every call writes to the log before its answer, so each answer proves that the last failed write did no harm.
    for (let id = 2; id < 12; id++) {
      f.send(id, "tools/call", { name: "echo", arguments: {} })
      await until(() => f.stdout().includes(`"id":${id}`) || f.ended() !== undefined)
      expect(f.stdout().split("\n").find(line => line.includes(`"id":${id}`))).toContain("done")
    }
    expect(f.ended()).toBeUndefined()
  }, 30_000)
}
