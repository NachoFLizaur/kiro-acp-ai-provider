import { afterEach, expect, test } from "bun:test"
import * as fs from "node:fs"
import { bridgeFixture, bundledClient, embeddedSource, entryBridgePath } from "./helpers/bridge-fixture"

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
async function fixture(adjacentSource: string, embedded: string | null = embeddedSource) {
  const value = bridgeFixture()
  cleanups.push(value.cleanup)
  const { client, adjacent } = await bundledClient(value.root, embedded)
  cleanups.push(() => client.stop())
  fs.writeFileSync(adjacent, adjacentSource, { mode: 0o600 })
  const entry = () => client.mcpEntriesForToolsFile("tools.json")[0]
  return { adjacent, entry }
}

for (const [kind, source] of [
  ["foreign", "export const bridge = 'host file'"],
  ["same-length", embeddedSource.replace("packaged", "tampered")],
]) test(`a ${kind} file beside a bundled SDK is not used as its bridge`, async () => {
  const h = await fixture(source!)
  expect(entryBridgePath(h.entry())).not.toBe(h.adjacent)
  expect(fs.readFileSync(entryBridgePath(h.entry()), "utf8")).toBe(embeddedSource)
})

test("an adjacent bridge replaced by a package upgrade is no longer used", async () => {
  const h = await fixture(embeddedSource)
  expect(h.entry().args[0]).toBe(h.adjacent)
  fs.writeFileSync(h.adjacent, "export const bridge = 'next version'")
  const entry = h.entry()
  expect(entryBridgePath(entry)).not.toBe(h.adjacent)
  expect(entry.args.slice(0, 2)).toEqual(["--input-type=module", "-e"])
  expect(fs.readFileSync(entryBridgePath(entry), "utf8")).toBe(embeddedSource)
})

test("without an embedded copy the adjacent bridge is used as it is", async () => {
  const h = await fixture("export const bridge = 'development build'", null)
  expect(h.entry().args[0]).toBe(h.adjacent)
  fs.writeFileSync(h.adjacent, "export const bridge = 'rebuilt'")
  expect(h.entry().args[0]).toBe(h.adjacent)
})
