import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import { dirname, join } from "node:path"
import { createPrivateAgent, sweepPrivateAgents } from "../src/private-agent"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })
function linux() {
  const facts = { namespace: "pid:[4026531836]" as string | undefined, machine: "machine-a" as string | undefined, host: "host-a" }
  const platform = process.platform, link = fs.readlinkSync, read = fs.readFileSync
  Object.defineProperty(process, "platform", { value: "linux", configurable: true })
  const missing = () => { throw Object.assign(new Error("unreadable"), { code: "EACCES" }) }
  const spies = [
    spyOn(os, "hostname").mockImplementation(() => facts.host),
    spyOn(fs, "readlinkSync").mockImplementation(((path: any, ...args: any[]) =>
      path === "/proc/self/ns/pid" ? facts.namespace ?? missing() : Reflect.apply(link, fs, [path, ...args])) as any),
    spyOn(fs, "readFileSync").mockImplementation(((path: any, ...args: any[]) =>
      path === "/etc/machine-id" ? facts.machine ?? missing() : Reflect.apply(read, fs, [path, ...args])) as any),
    spyOn(process, "kill").mockImplementation((() => { throw Object.assign(new Error("dead"), { code: "ESRCH" }) }) as any),
  ]
  cleanups.push(() => { for (const spy of spies) spy.mockRestore(); Object.defineProperty(process, "platform", { value: platform, configurable: true }) })
  return facts
}
function dataHome() {
  const root = fs.mkdtempSync(join(os.tmpdir(), "private-owner-")), previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(root, "data")
  cleanups.push(() => {
    if (previous === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
}

for (const [kind, change, swept] of [
  ["the same owner scope", {}, true],
  ["another PID namespace", { namespace: "pid:[4026532999]" }, false],
  ["another machine with the same host name", { machine: "machine-b" }, false],
  ["another host name", { host: "host-b" }, false],
  ["an unreadable PID namespace", { namespace: undefined }, false],
  ["an unreadable machine id", { machine: undefined }, false],
  ["an empty machine id", { machine: "\n" }, false],
] as const) test.skipIf(process.platform === "win32")(`a profile whose process looks dead is swept only within its scope: ${kind}`, () => {
  dataHome()
  const facts = linux(), agent = createPrivateAgent({ name: "code" })
  cleanups.push(() => agent.cleanup())
  Object.assign(facts, change)
  sweepPrivateAgents(dirname(agent.directory))
  expect(fs.existsSync(agent.directory)).toBe(!swept)
})

for (const fact of ["namespace", "machine"] as const) test.skipIf(process.platform === "win32")(`a profile created without a readable ${fact} is always retained`, () => {
  dataHome()
  const facts = linux()
  facts[fact] = undefined
  const agent = createPrivateAgent({ name: "code" })
  cleanups.push(() => agent.cleanup())
  sweepPrivateAgents(dirname(agent.directory))
  expect(fs.existsSync(agent.directory)).toBe(true)
})
