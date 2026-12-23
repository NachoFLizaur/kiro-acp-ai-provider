import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { bridgeFixture, bundledClient } from "./helpers/bridge-fixture"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
const node = Bun.which("node"), packageRoot = join(import.meta.dir, "..")

test.skipIf(!node)("the bridge from the package build serves tools after extraction (requires node on PATH)", async () => {
  const { root, cleanup } = bridgeFixture()
  cleanups.push(cleanup)
  const output = join(root, "dist")
  const build = spawnSync(node!, [join(packageRoot, "node_modules/tsup/dist/cli-default.js"), "--config", "tsup.bridge.config.ts", "--out-dir", output], {
    cwd: packageRoot, encoding: "utf8", timeout: 20_000,
  })
  expect(`${build.status} ${build.stderr}`).toBe("0 ")
  const { client } = await bundledClient(join(root, "client"), fs.readFileSync(join(output, "mcp-bridge.mjs"), "utf8"))
  cleanups.push(() => client.stop())
  const tools = [{ name: "echo", description: "Echo a value", inputSchema: { type: "object", properties: {} } }]
  const toolsFile = join(root, "tools.json")
  fs.writeFileSync(toolsFile, JSON.stringify({ tools, cwd: root }))
  const launch = client.mcpEntriesForToolsFile(toolsFile)[0]
  expect(launch.args.slice(0, 2)).toEqual(["--input-type=module", "-e"])
  const child = spawnSync(node!, launch.args, {
    encoding: "utf8", timeout: 5000,
    env: { ...process.env, ...Object.fromEntries(launch.env.map(({ name, value }: { name: string; value: string }) => [name, value])) },
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n",
  })
  expect(child.status).toBe(0)
  const messages = child.stdout.trim().split("\n").map(line => JSON.parse(line))
  expect(messages.find(message => message.id === 1)?.result.tools).toEqual(tools)
}, 30_000)
