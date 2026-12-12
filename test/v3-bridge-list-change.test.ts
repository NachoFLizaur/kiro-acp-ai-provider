import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

test("bridge list-change notifications describe definition changes, not turn refreshes", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "bridge-lists-"))
  const path = join(cwd, "tools.json")
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }]
  const write = (definitions: typeof tools, generation: string) => {
    writeFileSync(`${path}.next`, JSON.stringify({ tools: definitions, refreshOnCall: true, laneGeneration: generation }))
    renameSync(`${path}.next`, path)
  }
  write(tools, "one")
  const proc = spawn(process.execPath, [join(import.meta.dir, "../src/mcp-bridge.ts"), "--tools", path], { stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  proc.stderr!.on("data", chunk => { stderr += chunk.toString() })
  const lines = createInterface({ input: proc.stdout! })
  const messages: any[] = []
  lines.on("line", line => messages.push(JSON.parse(line)))
  const request = async (id: number, method: string) => {
    proc.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }) + "\n")
    for (let i = 0; i < 500 && !messages.some(m => m.id === id); i++) await Bun.sleep(2)
    expect(messages.some(m => m.id === id)).toBe(true)
  }
  const changed = () => messages.filter(m => m.method === "notifications/tools/list_changed")
  try {
    await request(1, "initialize")
    await request(2, "tools/list")
    write(tools, "two")
    await Bun.sleep(200)
    expect(changed()).toHaveLength(0)
    expect(stderr.match(/Updated tool list:/g) ?? []).toHaveLength(0)
    write([{ ...tools[0]!, description: "Updated" }], "three")
    await Bun.sleep(200)
    expect(changed()).toHaveLength(1)
    expect(stderr.match(/Updated tool list:/g) ?? []).toHaveLength(1)
    await request(3, "tools/list")
    write([{ ...tools[0]!, description: "Updated" }], "four")
    await Bun.sleep(200)
    expect(changed()).toHaveLength(1)
    expect(stderr.match(/Updated tool list:/g) ?? []).toHaveLength(1)
  } finally {
    lines.close(); proc.kill()
    await new Promise<void>(resolve => proc.once("exit", () => resolve()))
    rmSync(cwd, { recursive: true, force: true })
  }
})
