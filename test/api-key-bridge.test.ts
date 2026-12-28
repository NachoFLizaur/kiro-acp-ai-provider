import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { CLEARED_BRIDGE_ENVIRONMENT } from "../src/agent-config"
import { effectiveApiKey, hostDirectories, rememberApiKey } from "../src/api-key"
import { affinity, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const key = "made-up-key-0123456789"
const cleanup: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn() })

function setVariable(name: string, value: string | undefined) {
  const previous = process.env[name]
  cleanup.push(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  if (value === undefined) delete process.env[name]; else process.env[name] = value
}

function directoriesAfterStart(env?: Record<string, string>) {
  const client = {}
  rememberApiKey(client, effectiveApiKey(env))
  return hostDirectories(client, env)
}

test("only variables that the overrides change get the host's value back", () => {
  setVariable("KIRO_API_KEY", undefined)
  setVariable("HOME", "/host")
  setVariable("XDG_DATA_HOME", "/host-data")
  const moved = { HOME: "/private", XDG_DATA_HOME: "/private-data", KIRO_HOME: "/host/.kiro" }
  expect(directoriesAfterStart({ KIRO_API_KEY: key, ...moved })).toEqual({ HOME: "/host", XDG_DATA_HOME: "/host-data" })
  expect(directoriesAfterStart({ KIRO_API_KEY: key, HOME: "/private" })).toEqual({ HOME: "/host" })
  expect(directoriesAfterStart({ KIRO_API_KEY: key, XDG_DATA_HOME: "/private-data" })).toEqual({ XDG_DATA_HOME: "/host-data" })
  expect(directoriesAfterStart({ KIRO_API_KEY: key, HOME: "/host", XDG_DATA_HOME: "/host-data" })).toEqual({})
  expect(directoriesAfterStart({ KIRO_API_KEY: key })).toEqual({})
  for (const none of [moved, { ...moved, KIRO_API_KEY: "" }, { ...moved, KIRO_API_KEY: "  " }]) expect(directoriesAfterStart(none)).toEqual({})

  setVariable("KIRO_API_KEY", key)
  expect(directoriesAfterStart(moved)).toEqual({ HOME: "/host", XDG_DATA_HOME: "/host-data" })
  expect(directoriesAfterStart()).toEqual({})
  expect(directoriesAfterStart({ ...moved, KIRO_API_KEY: "" })).toEqual({})
})

test("a variable that the host does not set gets its default", () => {
  setVariable("HOME", "/host")
  for (const unset of [undefined, ""]) {
    setVariable("XDG_DATA_HOME", unset)
    expect(directoriesAfterStart({ KIRO_API_KEY: key, XDG_DATA_HOME: "/private" })).toEqual({ XDG_DATA_HOME: join("/host", ".local", "share") })
  }
  setVariable("HOME", undefined)
  expect(directoriesAfterStart({ KIRO_API_KEY: key, HOME: "/private" })).toEqual({ HOME: homedir() })
})

for (const engine of engines) for (const connection of ["key", "login"] as const)
  test(`${engine} gives the bridge ${connection === "key" ? "the host's directories" : "the same environment as ever"} with a ${connection}, in new and loaded sessions`, async () => {
    setVariable("KIRO_API_KEY", undefined)
    const env = { HOME: "/private", XDG_DATA_HOME: "/private-data", ...(connection === "key" ? { KIRO_API_KEY: key } : {}) }
    const h = sessionFixture(engine, { env })
    cleanup.push(() => h.dispose())
    h.save("saved", "loaded")
    for (const id of ["loaded", "new"]) expect((await turn(h.model(), { headers: affinity(id), prompt: [user("hi")] })).error).toBeUndefined()

    expect(h.spawn.mock.calls.at(-1)![2].env).toMatchObject(env)
    const cleared = Object.entries(CLEARED_BRIDGE_ENVIRONMENT).map(([name, value]) => ({ name, value }))
    const expected = connection === "login" ? cleared : [
      ...cleared, { name: "HOME", value: process.env.HOME || homedir() }, { name: "XDG_DATA_HOME", value: process.env.XDG_DATA_HOME }
    ]
    for (const method of ["session/load", "session/new"]) {
      const servers = h.messages().filter(m => m.method === method).flatMap(m => m.params.mcpServers)
      expect(servers.length).toBeGreaterThan(0)
      for (const server of servers) expect(server.env).toEqual(expected)
    }
  })

test.skipIf(process.platform === "win32")("a node that a version manager finds through HOME starts the bridge of a key connection", async () => {
  setVariable("KIRO_API_KEY", undefined)
  const h = sessionFixture("v3", { env: { KIRO_API_KEY: key, HOME: "/private" } })
  cleanup.push(() => h.dispose())
  const host = join(h.cwd, "host"), shims = join(h.cwd, "shims"), seen = join(h.cwd, "seen")
  mkdirSync(join(host, "tools"), { recursive: true }); mkdirSync(shims)
  symlinkSync(process.execPath, join(host, "tools", "node"))
  writeFileSync(join(shims, "node"), '#!/bin/sh\nexec "$HOME/tools/node" "$@"\n'); chmodSync(join(shims, "node"), 0o700)
  setVariable("HOME", host)
  await turn(h.model(), { headers: affinity("shim"), prompt: [user("hi")] })
  const [server] = h.messages().filter(m => m.method === "session/new").flatMap(m => m.params.mcpServers)
  const inherited = h.spawn.mock.calls.at(-1)![2].env!
  const own = Object.fromEntries(server.env.map(({ name, value }: { name: string; value: string }) => [name, value]))
  const run = (env: NodeJS.ProcessEnv) => spawnSync(join(shims, "node"),
    ["-e", `require("fs").writeFileSync(${JSON.stringify(seen)}, JSON.stringify([process.env.HOME, process.env.KIRO_API_KEY]))`],
    { env, encoding: "utf8", timeout: 10_000 })
  expect(run(inherited).status).not.toBe(0)
  expect(run({ ...inherited, ...own }).status).toBe(0)
  expect(JSON.parse(readFileSync(seen, "utf8"))).toEqual([host, ""])
})

for (const engine of engines) for (const change of ["removed", "added"] as const)
  test(`${engine} keeps the bridge environment of its process after the host's key was ${change}`, async () => {
    setVariable("KIRO_API_KEY", change === "removed" ? key : undefined)
    const h = sessionFixture(engine, { env: { HOME: "/private" } })
    cleanup.push(() => h.dispose())
    h.save("saved", "loaded")
    const names = (method: string) => h.messages().filter(m => m.method === method).at(-1)!.params.mcpServers[0].env.map((entry: { name: string }) => entry.name)
    await turn(h.model(), { headers: affinity("first"), prompt: [user("hi")] })
    const before = names("session/new")
    expect(before.includes("HOME")).toBe(change === "removed")
    if (change === "removed") delete process.env.KIRO_API_KEY; else process.env.KIRO_API_KEY = key
    for (const id of ["loaded", "second"]) await turn(h.model(), { headers: affinity(id), prompt: [user("hi")] })
    expect(h.spawn).toHaveBeenCalledTimes(1)
    expect(names("session/load")).toEqual(before)
    expect(names("session/new")).toEqual(before)
  })
