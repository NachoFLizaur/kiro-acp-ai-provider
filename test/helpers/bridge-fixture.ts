import { expect } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { build as esbuild } from "esbuild"

export const embeddedSource = "export const bridge = 'packaged bridge'"

export function entryBridgePath(entry: { args: string[] }): string {
  return entry.args[entry.args.indexOf("--tools") - 1]
}

export function bridgeFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bridge-test-")))
  const previous = process.env.XDG_DATA_HOME
  const data = join(root, "data")
  process.env.XDG_DATA_HOME = data
  return { root, data, cleanup() {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  } }
}

export async function bundledClient(root: string, source: string | null = embeddedSource, options: { cwd?: string; format?: "esm" | "cjs" } = {}) {
  const format = options.format ?? "esm"
  const outdir = join(root, "bundle")
  const extension = format === "cjs" ? ".cjs" : ".js"
  const contents = `export const MCP_BRIDGE_SOURCE = ${source === null ? "undefined" : JSON.stringify(source)}`
  if (format === "cjs") {
    await esbuild({
      entryPoints: [join(import.meta.dir, "../../src/acp-client.ts")],
      outfile: join(outdir, "acp-client.cjs"), bundle: true, platform: "node", format: "cjs", logLevel: "silent",
      plugins: [{ name: "embedded-bridge", setup(build) {
        build.onLoad({ filter: /mcp-bridge-source\.ts$/ }, () => ({ contents, loader: "ts" }))
      } }],
    })
  } else {
    const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../src/acp-client.ts")],
    outdir, target: "bun", format, naming: `acp-client${extension}`,
    plugins: [{ name: "embedded-bridge", setup(build) {
      build.onLoad({ filter: /mcp-bridge-source\.ts$/ }, () => ({
        contents,
        loader: "ts",
      }))
    } }],
  })
    expect(result.success).toBe(true)
  }
  const { ACPClient } = format === "cjs"
    ? require(join(outdir, "acp-client.cjs"))
    : await import(join(outdir, `acp-client${extension}`))
  return { client: new ACPClient({ cwd: options.cwd ?? root, agent: "code" }) as any, adjacent: join(outdir, "mcp-bridge.mjs"), modulePath: join(outdir, `acp-client${extension}`) }
}
