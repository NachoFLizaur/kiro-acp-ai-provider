import { expect, test } from "bun:test"
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { v3Harness } from "./v3-fixtures"

function snapshot(root: string): Record<string, string> {
  const entries: Record<string, string> = {}
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name)
    entries[file.slice(root.length)] = entry.isDirectory() ? "directory" : readFileSync(file).toString("base64")
  }
  return entries
}

test("v3 creates, loads, restarts and stops without touching workspace agents or backups", async () => {
  const h = v3Harness()
  mkdirSync(join(h.cwd, ".kiro", "agents"), { recursive: true })
  for (const file of ["code.json", "code.json.bak", "code-deadbeef.json"]) {
    writeFileSync(join(h.cwd, ".kiro", "agents", file), '{"name":"code","tools":["*"]}\n')
  }
  const before = snapshot(h.cwd)
  try {
    await h.client.start()
    const session = await h.client.createSession()
    await h.client.loadSession(session.sessionId)
    await h.client.stop()
    await h.client.start()
    await h.client.stop()
    expect(snapshot(h.cwd)).toEqual(before)
  } finally { await h.dispose() }
})
