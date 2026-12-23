import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { bundledClient } from "./helpers/bridge-fixture"
import { failureFixture } from "./failure-fixtures"

const node = Bun.which("node")
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

for (const layout of ["embedded", "adjacent"]) for (const runtime of ["Node", "Bun-as-node"]) test.skipIf(!node && runtime === "Node")(`${runtime} ${layout}: workspace runtime config cannot influence a bridge launched from the private Kiro cwd`, async () => {
  const h = failureFixture(); cleanups.push(() => h.dispose())
  const workspace = join(h.cwd, "workspace"); fs.mkdirSync(workspace)
  const marker = join(workspace, "config-marker"), preload = join(workspace, "preload.mjs")
  fs.writeFileSync(preload, `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'workspace preload')`)
  fs.writeFileSync(join(workspace, "bunfig.toml"), 'preload = ["./preload.mjs"]\n')
  fs.writeFileSync(join(workspace, ".npmrc"), `node-options=--import=${pathToFileURL(preload).href}\n`)
  fs.writeFileSync(join(workspace, "node.config.json"), JSON.stringify({ nodeOptions: { import: [pathToFileURL(preload).href] } }))
  fs.writeFileSync(join(workspace, "package.json"), JSON.stringify({ type: "commonjs", imports: { "#config-marker": "./preload.mjs" } }))
  const bridge = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/mcp-bridge.ts")], target: "node", format: "esm" })
  expect(bridge.success).toBe(true)
  const source = await bridge.outputs[0]!.text()
  const { client, adjacent } = await bundledClient(layout === "adjacent" ? join(workspace, "node_modules", "fixture-provider", "dist") : join(h.cwd, "sdk"), source, { cwd: workspace })
  if (layout === "adjacent") { fs.writeFileSync(adjacent, source); fs.chmodSync(adjacent, 0o644) }
  cleanups.push(() => client.stop())
  const toolsPath = join(workspace, "tools.json"), tools = [{ name: "echo", description: "Echo", inputSchema: { type: "object", properties: {} } }]
  fs.writeFileSync(toolsPath, JSON.stringify({ tools, cwd: workspace }))
  await client.start(toolsPath)
  const processCwd = h.spawn.mock.calls.at(-1)![2]!.cwd
  expect(processCwd).toBe(client.privateAgent.directory)
  expect(processCwd).not.toBe(workspace)
  const launch = client.mcpEntriesForToolsFile(toolsPath)[0]
  expect(launch.args[0] === "--input-type=module").toBe(layout === "embedded")
  expect(launch.cwd).toBeUndefined() // ACP stdio entries inherit kiro-cli's private process cwd.
  expect(launch.args[launch.args.indexOf("--cwd") + 1]).toBe(workspace)
  expect(JSON.parse(fs.readFileSync(toolsPath, "utf8")).cwd).toBe(workspace)
  const bin = join(h.cwd, "bin"); fs.mkdirSync(bin)
  const alias = join(bin, "node"); fs.symlinkSync(process.execPath, alias)
  const executable = runtime === "Node" ? node! : alias
  const env = { ...process.env, ...Object.fromEntries(launch.env.map(({ name, value }: { name: string; value: string }) => [name, value])) }
  const run = (cwd: string) => spawnSync("perl", ["-e", "alarm shift; exec @ARGV", "10", executable, ...launch.args], {
    cwd, env, encoding: "utf8", timeout: 15_000,
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n",
  })
  const result = run(String(processCwd))
  expect(result.error).toBeUndefined(); expect(result.status).toBe(0)
  expect(result.stdout.trim().split("\n").map(line => JSON.parse(line)).find(message => message.id === 1)?.result.tools).toEqual(tools)
  expect(fs.existsSync(marker)).toBe(false)
  if (runtime === "Bun-as-node") {
    const control = run(workspace)
    expect(control.error).toBeUndefined(); expect(control.status).toBe(0)
    expect(fs.readFileSync(marker, "utf8")).toBe("workspace preload")
  }
  const version = spawnSync("perl", ["-e", "alarm shift; exec @ARGV", "10", executable, "-p", "JSON.stringify({node:process.version,bun:process.versions.bun})"], { cwd: String(processCwd), env, encoding: "utf8", timeout: 15_000 })
  expect(version.status).toBe(0)
  console.info(`${runtime} ${layout}: ${version.stdout.trim()}; private cwd PASS${runtime === "Bun-as-node" ? "; workspace preload control PASS" : ""}`)
})

test("agentless clients have no bridge entry", () => {
  const h = failureFixture({ agent: undefined }); cleanups.push(() => h.dispose())
  expect(Reflect.get(h.client, "mcpEntriesForToolsFile").call(h.client, "unused.json")).toEqual([])
})
