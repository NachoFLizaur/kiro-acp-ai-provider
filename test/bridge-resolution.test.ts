import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join, dirname } from "node:path"
import { bridgeFixture, bundledClient, embeddedSource, entryBridgePath } from "./helpers/bridge-fixture"

const restore: (() => void)[] = []
afterEach(() => { for (const cleanup of restore.splice(0).reverse()) cleanup() })

function fixture() {
  const value = bridgeFixture()
  restore.push(value.cleanup)
  return value
}

function plant(path: string, source = "throw new Error('untrusted bridge')") {
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, source)
}

for (const source of [null, embeddedSource]) for (const location of ["cwd", "cache", "ancestor", "executable"]) {
  test(`never loads a workspace bridge from ${location}, embedded: ${source !== null}`, async () => {
    const { root, data } = fixture()
    const cwd = join(root, "workspace", "child")
    fs.mkdirSync(cwd, { recursive: true })
    const base = location === "ancestor" ? dirname(cwd) : location === "executable" ? join(root, "bin") : cwd
    const path = location === "cache"
      ? join(base, "node_modules", ".bun", "kiro-acp-ai-provider@1.7.1", "node_modules", "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
      : join(base, "node_modules", "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
    plant(path)
    const argv0 = process.argv[0]
    process.argv[0] = join(root, "bin", "child", "host")
    restore.push(() => { process.argv[0] = argv0 })
    const { client } = await bundledClient(root, source, { cwd })
    if (source === null) {
      expect(() => client.mcpEntriesForToolsFile("tools.json")).toThrow("No mcp-bridge.mjs next to the SDK module and no embedded bridge source")
      expect(() => client.mcpEntriesForToolsFile("tools.json")).toThrow("Build or reinstall kiro-acp-ai-provider")
    } else {
      const [entry] = client.mcpEntriesForToolsFile("tools.json")
      expect(entry.command).toBe("node")
      expect(entryBridgePath(entry).startsWith(fs.realpathSync(data))).toBe(true)
      expect(entry.args).toEqual(["--input-type=module", "-e", client.bridgeVerificationStub, "--", "-", client.resolveBridgePath(), "--tools", "tools.json", "--cwd", client.getCwd(), "--timeout-ms", String(client.toolTimeLimits.bridgeMs)])
      expect(entry.args).not.toContain(path)
      expect(fs.readFileSync(entryBridgePath(entry), "utf8")).toBe(source)
    }
  })
}

test("a byte-identical workspace copy still uses the extracted bridge", async () => {
  const { root, data } = fixture()
  const path = join(root, "node_modules", "kiro-acp-ai-provider", "dist", "mcp-bridge.mjs")
  plant(path, embeddedSource)
  const { client } = await bundledClient(root)
  const [entry] = client.mcpEntriesForToolsFile("tools.json")
  expect(entryBridgePath(entry)).not.toBe(path)
  expect(entryBridgePath(entry).startsWith(fs.realpathSync(data))).toBe(true)
})

test("a separately symlinked adjacent bridge uses the embedded route", async () => {
  const { root } = fixture()
  const { client, adjacent } = await bundledClient(root)
  const target = join(root, "acceptable-elsewhere.mjs")
  fs.writeFileSync(target, embeddedSource); fs.chmodSync(target, 0o644)
  fs.symlinkSync(target, adjacent)
  const path = client.resolveBridgePath()
  expect(path).not.toBe(adjacent)
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
  expect(fs.readFileSync(target, "utf8")).toBe(embeddedSource)
})

for (const format of ["esm", "cjs"] as const) {
  test(`${format} caches the module checks and compares the adjacent bridge on every use`, async () => {
    const { root } = fixture()
    const { client, adjacent, modulePath } = await bundledClient(root, embeddedSource, { format })
    plant(adjacent, embeddedSource)
    fs.chmodSync(adjacent, 0o600)
    const stat = spyOn(format === "cjs" ? require("node:fs") : fs, "statSync")
    const open = spyOn(format === "cjs" ? require("node:fs") : fs, "openSync")
    restore.push(() => { stat.mockRestore(); open.mockRestore() })
    const expected = [adjacent, "--tools", "tools.json", "--cwd", client.getCwd(), "--timeout-ms", String(client.toolTimeLimits.bridgeMs)]
    expect(client.mcpEntriesForToolsFile("tools.json")[0].args).toEqual(expected)
    expect(client.mcpEntriesForToolsFile("tools.json")[0].args).toEqual(expected)
    expect(open.mock.calls.filter(([path]) => path === adjacent)).toHaveLength(2)
    if (process.platform !== "win32") expect(stat.mock.calls.filter(([path]) => path === modulePath)).toHaveLength(1)
  })
}

for (const kind of ["stricter-module", "shared-group", "different-group", "module-owner", "current-owner", "root-owner", "module-directory"]) {
  test.skipIf(process.platform === "win32")(`adjacent bridge permissions match the executing module: ${kind}`, async () => {
    const { root } = fixture()
    const { client, adjacent, modulePath } = await bundledClient(root)
    plant(adjacent, embeddedSource)
    fs.chmodSync(adjacent, 0o664)
    fs.chmodSync(modulePath, kind === "stricter-module" ? 0o644 : 0o664)
    const original = fs.statSync
    const originalLstat = fs.lstatSync
    const transform = (path: fs.PathLike, info: fs.Stats) => {
      const values = kind === "different-group" && String(path) === adjacent ? { gid: info.gid + 1 }
        : kind === "module-owner" && [adjacent, modulePath].includes(String(path)) ? { uid: process.getuid!() + 1 }
        : kind === "current-owner" && String(path) === modulePath ? { uid: process.getuid!() + 1 }
        : kind === "root-owner" && String(path) === adjacent ? { uid: 0 }
        : kind === "module-directory" && String(path) === modulePath ? { isFile: () => false } : {}
      return Object.assign(Object.create(Object.getPrototypeOf(info)), info, values)
    }
    const stat = spyOn(fs, "statSync").mockImplementation(((path: fs.PathLike, ...args: any[]) => transform(path, Reflect.apply(original, fs, [path, ...args]))) as typeof fs.statSync)
    const lstat = spyOn(fs, "lstatSync").mockImplementation(((path: fs.PathLike, ...args: any[]) => transform(path, Reflect.apply(originalLstat, fs, [path, ...args]))) as typeof fs.lstatSync)
    restore.push(() => { stat.mockRestore(); lstat.mockRestore() })
    const entry = client.mcpEntriesForToolsFile("tools.json")[0]
    expect(entry.command).toBe("node")
    if (["shared-group", "module-owner", "current-owner", "root-owner"].includes(kind)) {
      expect(entry.args).toEqual([adjacent, "--tools", "tools.json", "--cwd", client.getCwd(), "--timeout-ms", String(client.toolTimeLimits.bridgeMs)])
    } else {
      const path = entry.args[entry.args.indexOf("--tools") - 1]
      expect(path).not.toBe(adjacent)
      expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
    }
  })
}

test("never resolves an adjacent bridge from a compiled Bun module path", async () => {
  const { root } = fixture()
  const { client, adjacent } = await bundledClient(join(root, "$bunfs"))
  plant(adjacent, embeddedSource)
  const { args } = client.mcpEntriesForToolsFile("tools.json")[0]
  const path = args[args.indexOf("--tools") - 1]
  expect(path).not.toBe(adjacent)
  expect(fs.readFileSync(path, "utf8")).toBe(embeddedSource)
})

for (const kind of ["foreign-owned", "other-writable", "directory"]) {
  test.skipIf(process.platform === "win32")(`does not trust an ${kind} adjacent bridge`, async () => {
    const { root } = fixture()
    const { client, adjacent } = await bundledClient(root)
    if (kind === "directory") fs.mkdirSync(adjacent)
    else plant(adjacent, embeddedSource)
    if (kind === "other-writable") fs.chmodSync(adjacent, 0o602)
    if (kind === "foreign-owned") {
      const original = fs.lstatSync
      const stat = spyOn(fs, "lstatSync").mockImplementation((path, ...args) => {
        const info = original(path, ...args)
        return String(path) === adjacent ? Object.assign(Object.create(Object.getPrototypeOf(info)), info, { uid: process.getuid!() + 1 }) : info
      })
      restore.push(() => stat.mockRestore())
    }
    const [entry] = client.mcpEntriesForToolsFile("tools.json")
    expect(entryBridgePath(entry)).not.toBe(adjacent)
    expect(fs.readFileSync(entryBridgePath(entry), "utf8")).toBe(embeddedSource)
  })
}
