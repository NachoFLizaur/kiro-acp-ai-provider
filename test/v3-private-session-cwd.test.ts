import { expect } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import { KiroACPLanguageModel } from "../src/index"
import { toolsFilesFor, writeTrackedToolsFile } from "../src/client-tools"
import { isolatedTests } from "./v3-contract-process"
import { v3Harness } from "./v3-fixtures"

const test = isolatedTests(import.meta.url)
test("v3 reuses a private workspace session directory while bridge cwd and storage stay in the workspace", async () => {
  const h = v3Harness(), data = mkdtempSync(join(tmpdir(), "v3-session-data-"))
  process.env.XDG_DATA_HOME = data
  const model = new KiroACPLanguageModel("model", { client: h.client, stall: { afterMs: 0 } })
  let clone: ReturnType<typeof h.client.clone> | undefined
  const options = {
    headers: { "x-session-affinity": "private" },
    tools: [{ type: "function" as const, name: "echo", inputSchema: { type: "object" as const } }],
    prompt: [{ role: "user" as const, content: [{ type: "text" as const, text: "query" }] }]
  }
  try {
    for await (const _ of (await model.doStream(options)).stream) {}
    const first = h.processes[0]!.messages.find(m => m.method === "session/prompt").params.sessionId
    const expected = join(realpathSync.native(data), "kiro-acp-ai-provider", "cwd", createHash("sha256").update(realpathSync.native(h.cwd)).digest("hex"))
    const firstPath = h.client.getSessionToolsFilePath(first)!
    expect(h.processes[0]!.messages.filter(m => m.method === "session/new").every(m => m.params.cwd === expected)).toBe(true)
    expect(h.client.getCwd()).toBe(h.cwd)
    const entry = Reflect.get(h.client, "sessionMcpEntries").get(first)[0]
    expect(entry.args[entry.args.indexOf("--cwd") + 1]).toBe(h.cwd)
    expect(JSON.parse(readFileSync(firstPath, "utf8")).cwd).toBe(h.cwd)
    expect(isAbsolute(h.spawn.mock.calls[0]![0] as string)).toBe(true)
    expect(readdirSync(expected)).toEqual([])
    await h.client.stop()
    expect(existsSync(firstPath)).toBe(false)
    clone = h.client.clone()
    await clone.start()
    const reloadPath = clone.createSessionToolsFilePath("reload")
    const definitions = [{ name: "echo", inputSchema: { type: "object" } }]
    writeTrackedToolsFile(clone, reloadPath, JSON.stringify({ tools: definitions, cwd: h.cwd, ipcPort: clone.getIpcPort(), ipcSecret: clone.getIpcSecret(), laneGeneration: "reload" }))
    clone.cacheToolsFile(reloadPath, definitions)
    await clone.loadSession(first, reloadPath)
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/load" && m.params.sessionId === first && m.params.cwd === expected)).toBe(true)
    const cleared = (await clone.executeCommand(first, "clear")).data!.sessionId as string
    const clearPath = clone.getSessionToolsFilePath(cleared)!
    expect(toolsFilesFor(clone).has(clearPath)).toBe(true)
    await clone.stop()
    expect(existsSync(clearPath)).toBe(false)
    expect(toolsFilesFor(clone).size).toBe(0)
    expect(readdirSync(expected)).toEqual([])
  } finally { await clone?.stop(); await h.dispose(); rmSync(data, { recursive: true, force: true }) }
})

test("v3 refuses a changed private session directory before sending a prompt", async () => {
  const h = v3Harness(), data = mkdtempSync(join(tmpdir(), "v3-session-guard-"))
  process.env.XDG_DATA_HOME = data
  let marker = ""
  try {
    await h.client.start()
    const session = await h.client.createSession()
    const path = h.processes[0]!.messages.filter(m => m.method === "session/new").at(-1)!.params.cwd
    marker = join(path, "unexpected")
    writeFileSync(marker, "retain")
    await expect(h.client.prompt({ sessionId: session.sessionId, prompt: [], onUpdate() {} })).rejects.toThrow("Private session cwd")
    expect(h.processes.flatMap(p => p.messages).some(m => m.method === "session/prompt")).toBe(false)
    expect(readFileSync(marker, "utf8")).toBe("retain")
  } finally { if (marker && existsSync(marker)) unlinkSync(marker); await h.dispose(); rmSync(data, { recursive: true, force: true }) }
})
