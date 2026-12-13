import { writeFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { createKiroAcp } from "../src/kiro-acp-provider"
import { v3Harness } from "./v3-fixtures"

export function deadline<T>(promise: Promise<T>, ms = 1000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Cancellation deadline exceeded")), ms)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

export async function activeCallFixture() {
  const h = v3Harness()
  const provider = createKiroAcp({ cwd: h.cwd, engine: "v3", agent: "code", stall: { afterMs: 0 } })
  const client = provider.getClient()
  await client.start()
  const server = client.getIPCServer()!, path = client.createSessionToolsFilePath("active")
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }]
  const write = (generation: string) => {
    writeFileSync(`${path}.next`, JSON.stringify({ tools, cwd: h.cwd, ipcPort: server.getPort(), ipcSecret: server.getSecret(), refreshOnCall: true, laneGeneration: generation }), { mode: 0o600 })
    renameSync(`${path}.next`, path)
  }
  write("turn")
  const session = await client.createSessionWithToolsPath(path)
  const calls: any[] = [], listeners = new Set<() => void>()
  const register = (generation: string) => {
    client.bindBridgeGeneration(session.sessionId, generation)
    server.getLaneRouter().register(session.sessionId, call => { calls.push(call); for (const listener of listeners) listener() }, path, generation)
  }
  register("turn")
  h.handle(m => m.method === "session/prompt")
  return { ...h, provider, client, server, path, session, calls, write, register,
    post(route: string, body: unknown, signal?: AbortSignal) {
      return fetch(`http://127.0.0.1:${server.getPort()}${route}`, { method: "POST", signal,
        headers: { authorization: `Bearer ${server.getSecret()}` }, body: JSON.stringify(body),
      })
    },
    waitForCalls(count = 1): Promise<void> {
      if (calls.length >= count) return Promise.resolve()
      return deadline(new Promise<void>(resolve => {
        const listener = () => { if (calls.length >= count) { listeners.delete(listener); resolve() } }
        listeners.add(listener)
      }))
    },
    async dispose() { await provider.shutdown(); await h.dispose() },
  }
}

export function mcpProcess(path: string) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdin: "pipe", stdout: "pipe", stderr: "ignore" })
  const messages: any[] = [], pending = new Map<number, (value: any) => void>()
  const reading = (async () => {
    const reader = proc.stdout.getReader(), decoder = new TextDecoder()
    let buffer = ""
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) return
      buffer += decoder.decode(chunk.value, { stream: true })
      let end: number
      while ((end = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1)
        messages.push(message)
        pending.get(message.id)?.(message); pending.delete(message.id)
      }
    }
  })()
  let id = 0
  const send = (message: unknown) => {
    const value = message as { id?: unknown }
    if (typeof value.id === "number") id = Math.max(id, value.id)
    proc.stdin.write(JSON.stringify(message) + "\n"); proc.stdin.flush()
  }
  return { proc, messages, send,
    request(method: string, params: unknown = {}) {
      const key = ++id
      return { id: key, response: deadline(new Promise<any>(resolve => { pending.set(key, resolve); send({ jsonrpc: "2.0", id: key, method, params }) }), 6000) }
    },
    async dispose() {
      if (proc.exitCode === null) proc.kill("SIGKILL")
      await proc.exited
      await reading
    },
  }
}
