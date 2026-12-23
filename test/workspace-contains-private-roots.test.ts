import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import { join } from "node:path"
import { createPrivateProcessDirectory } from "../src/private-process-directory"
import { createSessionDirectory } from "../src/session-directory"
import { v3Harness } from "./v3-fixtures"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function setEnv(name: string, value: string | undefined) {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]; else process.env[name] = value
  cleanups.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
}
function windowsHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(join(os.tmpdir(), "windows-home-")))
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }))
  const local = join(home, "AppData", "Local"), temporary = join(local, "Temp"), platform = process.platform
  fs.mkdirSync(temporary, { recursive: true })
  setEnv("XDG_DATA_HOME", undefined); setEnv("LOCALAPPDATA", local)
  const tmp = spyOn(os, "tmpdir").mockReturnValue(temporary)
  Object.defineProperty(process, "platform", { value: "win32", configurable: true })
  cleanups.push(() => { tmp.mockRestore(); Object.defineProperty(process, "platform", { value: platform, configurable: true }) })
  return { home, local, temporary, data: join(local, "kiro-acp-ai-provider") }
}
const creators = {
  session: { create: createSessionDirectory, leaf: "cwd" },
  process: { create: createPrivateProcessDirectory, leaf: "processes" },
}

for (const agent of ["code", undefined]) test.skipIf(process.platform === "win32")(`v3 starts with the filesystem root as workspace, agent: ${agent}`, async () => {
  const h = v3Harness({ cwd: "/", agent })
  try {
    await h.client.start()
    const session = await h.client.createSession()
    expect(session.sessionId).toBeTruthy()
    const cwds = [h.spawn.mock.calls[0]![2]!.cwd, h.processes[0]!.messages.findLast(m => m.method === "session/new").params.cwd]
    for (const cwd of cwds as string[]) {
      expect(cwd.startsWith(join(fs.realpathSync.native(h.cwd), "data", "kiro-acp-ai-provider"))).toBe(true)
      expect(fs.readdirSync(cwd)).toEqual([])
    }
  } finally { await h.dispose() }
})

for (const [name, { create, leaf }] of Object.entries(creators)) {
  test(`a Windows home directory as workspace gets a private ${name} directory`, () => {
    const h = windowsHome(), owned = create(h.home)
    cleanups.push(() => owned.cleanup())
    expect(owned.directory.startsWith(join(h.data, leaf))).toBe(true)
    expect(fs.readdirSync(owned.directory)).toEqual([])
  })

  test.skipIf(process.platform === "win32")(`the ${name} directory prefers a temporary directory outside the workspace`, () => {
    const h = windowsHome(), outside = fs.realpathSync.native(fs.mkdtempSync(join("/tmp", "outside-")))
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }))
    spyOn(os, "tmpdir").mockReturnValue(outside)
    const owned = create(h.home)
    cleanups.push(() => owned.cleanup())
    expect(owned.directory.startsWith(outside)).toBe(true)
    expect(fs.existsSync(h.data)).toBe(false)
  })

  test.skipIf(process.platform === "win32")(`an unsafe location outside the workspace never permits a ${name} directory inside it`, () => {
    const h = windowsHome(), outside = fs.realpathSync.native(fs.mkdtempSync(join("/tmp", "outside-")))
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }))
    fs.writeFileSync(join(outside, `kiro-acp-ai-provider-${process.getuid!()}`), "not a directory")
    spyOn(os, "tmpdir").mockReturnValue(outside)
    expect(() => create(h.home)).toThrow("XDG_DATA_HOME")
    expect(fs.existsSync(h.data)).toBe(false)
  })

  for (const kind of ["plain", "upper-case", "linked"]) test(`the ${name} directory is never placed under the workspace's Kiro configuration, ${kind}`, () => {
    const h = windowsHome(), config = join(h.home, kind === "upper-case" ? ".KIRO" : ".kiro")
    if (kind === "linked") { fs.mkdirSync(join(h.home, "config")); fs.symlinkSync(join(h.home, "config"), config) }
    setEnv("XDG_DATA_HOME", join(config, "data"))
    expect(() => create(h.home)).toThrow("XDG_DATA_HOME")
    expect(fs.existsSync(join(config, "data"))).toBe(false)
  })
}
