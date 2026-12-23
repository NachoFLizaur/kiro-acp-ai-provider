import { afterEach, expect, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { build } from "esbuild"
import config from "../tsup.config"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

for (const ci of [undefined, "true"]) for (const kind of ["missing", "empty", "present"]) {
  test(`embedding ${kind} bridge source, CI: ${ci ?? "unset"}`, async () => {
    const previous = process.env.CI
    if (ci === undefined) delete process.env.CI
    else process.env.CI = ci
    cleanups.push(() => {
      if (previous === undefined) delete process.env.CI
      else process.env.CI = previous
    })
    const original = fs.readFileSync
    const read = spyOn(fs, "readFileSync").mockImplementation((path, ...args) => {
      if (String(path) !== join(import.meta.dir, "../dist/mcp-bridge.mjs")) return original(path, ...args)
      if (kind === "missing") throw Object.assign(new Error("bridge file is missing"), { code: "ENOENT" })
      return kind === "empty" ? "" : "export const bridge = 'packaged bridge'"
    })
    cleanups.push(() => read.mockRestore())
    const bundle = () => build({
      stdin: { contents: "import { MCP_BRIDGE_SOURCE } from './mcp-bridge-source'; console.log(MCP_BRIDGE_SOURCE)", resolveDir: join(import.meta.dir, "../src") },
      bundle: true, write: false, logLevel: "silent", plugins: (config as any).esbuildPlugins,
    })
    if (kind === "present") {
      const result = await bundle()
      expect(result.outputFiles![0].text).toContain("packaged bridge")
    } else {
      await expect(bundle()).rejects.toThrow(`bridge file is ${kind}`)
    }
  })
}
