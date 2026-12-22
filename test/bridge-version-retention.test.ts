import { afterEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { bridgeFixture, bundledClient, embeddedSource } from "./helpers/bridge-fixture"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

test("extraction and repair keep the bridges of other running versions", async () => {
  const { root, data, cleanup } = bridgeFixture()
  cleanups.push(cleanup)
  const { client: other } = await bundledClient(join(root, "other"), "export const bridge = 'another version'")
  const { client } = await bundledClient(join(root, "current"))
  cleanups.push(() => other.stop(), () => client.stop())
  const otherPath = other.resolveBridgePath() as string
  const legacy = ["mcp-bridge.mjs", "mcp-bridge.js"].map(name => join(data, "kiro-acp-ai-provider", name))
  for (const path of legacy) fs.writeFileSync(path, "older client")

  const path = client.resolveBridgePath() as string
  expect(dirname(path)).toBe(dirname(otherPath))
  for (const kept of [otherPath, ...legacy]) expect(fs.existsSync(kept)).toBe(true)

  fs.writeFileSync(path, "damaged")
  expect(client.resolveBridgePath()).toBe(path)
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  for (const kept of [otherPath, ...legacy]) expect(fs.existsSync(kept)).toBe(true)
  expect(other.resolveBridgePath()).toBe(otherPath)
})
