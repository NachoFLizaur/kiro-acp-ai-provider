import { expect, test } from "bun:test"
import { bridgeProcessFixture } from "./v3-bridge-process-fixture"

const LIMIT_MS = 20_000
const reportReads = `const fs = require("node:fs"), read = fs.readFileSync
fs.readFileSync = (path, ...rest) => {
  const text = read(path, ...rest)
  if (String(path).endsWith("tools.json")) process.stderr.write("[read " + JSON.parse(text).laneGeneration + "]\\n")
  return text
}
`
const watchers = { native: "", silent: "fs.watch = () => ({ close() {} })", throwing: "fs.watch = () => { throw new Error('too many watches') }" }

for (const [watcher, replace] of Object.entries(watchers)) test(`atomic turn refreshes do not announce unchanged definitions with a ${watcher} watcher`, async () => {
  const tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object" as const, properties: {} } }]
  const h = await bridgeProcessFixture(tools, "first", true, reportReads + replace, LIMIT_MS)
  const changed = () => h.messages.filter(message => message.method === "notifications/tools/list_changed")
  // The list request reads the file once, so a second read is the bridge's own reload; the ping is answered after it.
  const reloaded = async (generation: string) => {
    await h.until(() => h.stderr().split(`[read ${generation}]`).length > 2)
    await h.request("ping")
  }
  try {
    await h.request("initialize")
    await h.request("tools/list")
    h.write(tools, "second")
    await h.request("tools/list")
    await reloaded("second")
    expect(changed()).toHaveLength(0)
    h.write([{ ...tools[0]!, description: "Updated" }], "third")
    await h.until(() => changed().length === 1)
    await h.request("tools/list")
    h.write([{ ...tools[0]!, description: "Updated" }], "fourth")
    await h.request("tools/list")
    await reloaded("fourth")
    expect(changed()).toHaveLength(1)
    expect(h.stderr().match(/Updated tool list:/g) ?? []).toHaveLength(1)
  } finally { await h.dispose() }
}, 90_000)
