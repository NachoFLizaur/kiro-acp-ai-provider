import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { bridgeFixture, bundledClient, entryBridgePath } from "./helpers/bridge-fixture"
import { parseBridgeOptions } from "../src/mcp-bridge-options"

const node = Bun.which("node")
if (!node && process.env.CI !== undefined) throw new Error("Node is required for bridge launch tests in CI; install Node 20 or newer")
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function fixture() {
  const value = bridgeFixture()
  cleanups.push(value.cleanup)
  return value
}

function launchEnvironment(launch: { env: { name: string; value: string }[] }, base: NodeJS.ProcessEnv = process.env) {
  return { ...base, ...Object.fromEntries(launch.env.map(({ name, value }) => [name, value])) }
}

async function entry(root: string, source: string) {
  const { client } = await bundledClient(root, source)
  cleanups.push(() => client.stop())
  return client.mcpEntriesForToolsFile(join(root, "tools.json"))[0]
}

test("the verifier is a cached single-line template without double quotes", async () => {
  const { root } = fixture()
  const { client } = await bundledClient(root)
  cleanups.push(() => client.stop())
  const first = client.mcpEntriesForToolsFile("tools.json")[0]
  const next = client.mcpEntriesForToolsFile("other-tools.json")[0]
  expect(first.command).toBe("node")
  expect(first.env).toEqual(["NODE_OPTIONS", "NODE_PATH", "NODE_REPL_EXTERNAL_MODULE", "BUN_OPTIONS", "KIRO_API_KEY"].map(name => ({ name, value: "" })))
  expect(first.args.slice(0, 2)).toEqual(["--input-type=module", "-e"])
  expect(first.args[2]).not.toMatch(/["\r\n]/)
  expect(first.args[2]).toBe(next.args[2])
  expect(first.args[3]).toBe("--")
  expect(first.args.slice(4)).toEqual(["-", entryBridgePath(first), "--tools", "tools.json", "--cwd", client.getCwd(), "--timeout-ms", String(client.toolTimeLimits.bridgeMs)])
  expect(first.args.filter((arg: string) => arg === "--tools")).toHaveLength(1)
  expect(parseBridgeOptions(first.args.slice(4), root)).toEqual({ toolsPath: "tools.json", cwd: root, timeoutMs: client.toolTimeLimits.bridgeMs })
})

test.skipIf(process.env.BRIDGE_CI_PROBE === "1")("CI fails rather than silently skipping when Node is absent", () => {
  const { root } = fixture()
  const empty = join(root, "empty-path")
  fs.mkdirSync(empty)
  for (const ci of ["1", ""]) {
    const result = spawnSync(process.execPath, ["test", import.meta.path], {
      env: { ...process.env, PATH: empty, CI: ci, BRIDGE_CI_PROBE: "1" }, encoding: "utf8", timeout: 20000,
    })
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("Node is required for bridge launch tests in CI")
  }
})

for (const runtime of ["Node", "Bun-as-node"]) test.skipIf(runtime === "Node" && !node)(`${runtime} cannot preload code ahead of the verifier through inherited environment${runtime === "Node" ? " (requires node on PATH)" : ""}`, async () => {
  const { root } = fixture()
  const marker = join(root, "preloaded"), preload = join(root, "preload.mjs")
  fs.writeFileSync(preload, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'executed')`)
  const hooks = { NODE_OPTIONS: `--import=${preload}`, BUN_OPTIONS: `--preload=${preload}`, NODE_PATH: root, NODE_REPL_EXTERNAL_MODULE: preload }
  const previous = Object.fromEntries(Object.keys(hooks).map(name => [name, process.env[name]]))
  let launch
  try {
    Object.assign(process.env, hooks)
    launch = await entry(root, "console.log('verified')")
    for (const [name, value] of Object.entries(hooks)) expect(process.env[name]).toBe(value)
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  const host = { ...process.env, ...hooks }
  expect(fs.existsSync(marker)).toBe(false)
  let executable = node!
  if (runtime === "Bun-as-node") {
    const bin = join(root, "bun-bin")
    fs.mkdirSync(bin)
    executable = join(bin, "node")
    fs.symlinkSync(process.execPath, executable)
  }
  const unsafe = spawnSync(executable, launch.args, { env: host, encoding: "utf8", timeout: 5000 })
  expect(unsafe.error).toBeUndefined()
  expect(fs.existsSync(marker)).toBe(true)
  fs.unlinkSync(marker)
  const inherited = process.env.NODE_OPTIONS
  const result = spawnSync(executable, launch.args, {
    env: launchEnvironment(launch, host),
    encoding: "utf8", timeout: 5000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("verified\n")
  expect(fs.existsSync(marker)).toBe(false)
  expect(process.env.NODE_OPTIONS).toBe(inherited)
})

for (const kind of ["flags", "stat-size", "short-read"]) test.skipIf(!node)(`Node verifier retains independent ${kind} guards (requires node on PATH)`, async () => {
  const { root } = fixture()
  const source = "console.log('verified')"
  const launch = await entry(root, source), path = entryBridgePath(launch)
  const hook = join(root, "read-hook.mjs"), record = join(root, "read-flags.jsonl")
  if (kind === "stat-size") fs.appendFileSync(path, ";")
  const limit = kind === "stat-size" ? Buffer.byteLength(source) : Buffer.byteLength(source) - 1
  fs.writeFileSync(hook, `import fs from 'node:fs';import{syncBuiltinESMExports}from'node:module';const open=fs.openSync,read=fs.readSync;fs.openSync=function(p,f,...a){if(p===${JSON.stringify(path)})fs.appendFileSync(${JSON.stringify(record)},JSON.stringify(f)+'\\n');return open(p,f,...a)};${kind === "flags" ? "" : `fs.readSync=function(fd,b,o,n,p){return read(fd,b,o,Math.min(n,${limit}),p)};`}syncBuiltinESMExports();`)
  const result = spawnSync(node!, ["--import", hook, ...launch.args], {
    env: launchEnvironment(launch),
    encoding: "utf8", timeout: 5000,
  })
  expect(result.error).toBeUndefined()
  if (kind === "flags") {
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("verified\n")
    if (process.platform !== "win32") for (const flags of fs.readFileSync(record, "utf8").trim().split("\n").map(Number)) {
      expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW)
      expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK)
    }
  } else {
    expect(result.status).toBe(1)
    expect(result.stdout).toBe("")
    expect(result.stderr).toBe(`MCP bridge verification failed: ${path}: size mismatch\n`)
  }
})

test.skipIf(!node)("Node preserves file-launch argv and imports verified bytes (requires node on PATH)", async () => {
  const { root } = fixture()
  const source = "#!/usr/bin/env node\nconsole.log(JSON.stringify({args:process.argv.slice(process.argv.indexOf('--tools')),path:process.argv[process.argv.indexOf('--tools')-1],url:import.meta.url}))"
  const launch = await entry(root, source)
  const result = spawnSync(node!, launch.args, { env: launchEnvironment(launch), encoding: "utf8", timeout: 5000 })
  expect(result.status).toBe(0)
  expect(result.stderr).toBe("")
  const value = JSON.parse(result.stdout)
  const direct = spawnSync(node!, launch.args.slice(5), { env: launchEnvironment(launch), encoding: "utf8", timeout: 5000 })
  expect(direct.status).toBe(0)
  expect(value.args).toEqual(JSON.parse(direct.stdout).args)
  expect(value.path).toBe(entryBridgePath(launch))
  expect(value.url).toStartWith("data:text/javascript;base64,")
})

for (const kind of ["same-length", "wrong-length", "symlink", "directory", "missing", "fifo"]) {
  test.skipIf(!node || (kind === "fifo" && process.platform === "win32"))(`Node refuses a ${kind} bridge without executing it (requires node on PATH)`, async () => {
    const { root } = fixture()
    const marker = join(root, "executed")
    const source = `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'verified payload')`
    const launch = await entry(root, source)
    const path = entryBridgePath(launch)
    if (kind === "same-length") fs.writeFileSync(path, source.replace("verified", "tampered"))
    else if (kind === "wrong-length") fs.appendFileSync(path, ";")
    else {
      fs.unlinkSync(path)
      if (kind === "symlink") {
        const target = join(root, "target.mjs")
        fs.writeFileSync(target, source)
        fs.symlinkSync(target, path)
      } else if (kind === "directory") fs.mkdirSync(path)
      else if (kind === "fifo") expect(spawnSync("mkfifo", [path], { timeout: 5000 }).status).toBe(0)
    }
    const result = spawnSync(node!, launch.args, { env: launchEnvironment(launch), encoding: "utf8", timeout: 5000 })
    expect(result.error).toBeUndefined()
    expect(result.status).not.toBe(0)
    const reason = kind === "same-length" ? "hash mismatch" : kind === "wrong-length" ? "size mismatch"
      : kind === "symlink" ? "symbolic link" : kind === "directory" || kind === "fifo" ? "not a regular file" : "missing"
    expect(result.stderr).toBe(`MCP bridge verification failed: ${path}: ${reason}\n`)
    expect(result.stdout).toBe("")
    expect(fs.existsSync(marker)).toBe(false)
  })
}

for (const runtime of ["Node", "Bun-as-node"]) test.skipIf(runtime === "Node" && !node)(`${runtime} serves tools/list from the verified bundled bridge${runtime === "Node" ? " (requires node on PATH)" : ""}`, async () => {
  const { root } = fixture()
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../src/mcp-bridge.ts")],
    target: "node", format: "esm", outdir: join(root, "bridge-build"),
  })
  expect(result.success).toBe(true)
  const source = await result.outputs[0].text()
  const tools = [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }]
  fs.writeFileSync(join(root, "tools.json"), JSON.stringify({ tools, cwd: root }))
  const launch = await entry(join(root, "client"), source)
  launch.args[launch.args.indexOf("--tools") + 1] = join(root, "tools.json")
  const bin = join(root, "bin")
  fs.mkdirSync(bin)
  fs.symlinkSync(process.execPath, join(bin, "node"))
  const child = spawnSync(runtime === "Node" ? node! : launch.command, launch.args, {
    encoding: "utf8", timeout: 5000,
    env: { ...launchEnvironment(launch), PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}` },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n",
  })
  expect(child.error).toBeUndefined()
  expect(child.status).toBe(0)
  const messages = child.stdout.trim().split("\n").map(line => JSON.parse(line))
  expect(messages.find(message => message.id === 1)?.result.tools).toEqual(tools)
})
