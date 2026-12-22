import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import { join } from "node:path"
import * as inventory from "../src/agent-inventory"
import * as legacy from "../src/legacy-agent-cleanup"
import { createPrivateAgent } from "../src/private-agent"
import { failureFixture } from "./failure-fixtures"

const { externalAgentNames } = inventory
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function workspaceWithEveryRoot() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "profile-workspace-"))), platform = process.platform
  const temporary = join(root, "Temp"), previous = process.env.XDG_DATA_HOME
  fs.mkdirSync(temporary)
  process.env.XDG_DATA_HOME = join(root, "data")
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  cleanups.push(() => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true })
    tmp.mockRestore()
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}

test.skipIf(process.platform === "win32")("v2 starts with the filesystem root as workspace", async () => {
  const h = failureFixture({ cwd: "/" }), home = join(h.cwd, "home"), visited: string[] = []
  const spies = [
    spyOn(os, "homedir").mockReturnValue(home),
    spyOn(legacy, "cleanupLegacyAgentConfigs").mockImplementation(async cwd => { visited.push(cwd) }),
    spyOn(inventory, "externalAgentNames").mockImplementation(cwd => { visited.push(cwd); return externalAgentNames(home) }),
  ]
  try {
    await h.client.start()
    await h.client.createSession()
    const data = join(fs.realpathSync.native(h.cwd), "data", "kiro-acp-ai-provider")
    expect(String(h.spawn.mock.calls[0]![2]!.cwd).startsWith(join(data, "agents"))).toBe(true)
    const cwd = h.processes[0].messages.find((m: any) => m.method === "session/new").params.cwd
    expect(cwd.startsWith(join(data, "cwd"))).toBe(true)
    expect(fs.readdirSync(cwd)).toEqual([])
    expect(visited).toEqual(["/", "/"])
  } finally { await h.dispose(); for (const spy of spies) spy.mockRestore() }
})

test("a Windows home directory as workspace gets a private profile in its data directory", () => {
  const root = workspaceWithEveryRoot(), agent = createPrivateAgent({ name: "code" }, root)
  try {
    agent.verify()
    expect(agent.directory.startsWith(join(root, "data", "kiro-acp-ai-provider", "agents"))).toBe(true)
  } finally { agent.cleanup() }
})

test("a private profile is never placed under the workspace's Kiro configuration", () => {
  const root = workspaceWithEveryRoot()
  process.env.XDG_DATA_HOME = join(root, ".kiro", "data")
  expect(() => createPrivateAgent({ name: "code" }, root)).toThrow("XDG_DATA_HOME")
  expect(fs.existsSync(join(root, ".kiro"))).toBe(false)
})
