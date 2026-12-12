import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("embedded bridge versions retain distinct content-addressed paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bridge-versions-"))
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(dir, "data")
  try {
    const paths: string[] = []
    for (const source of ["bridge-one", "bridge-two"]) {
      const outdir = join(dir, source)
      mkdirSync(outdir)
      const result = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/acp-client.ts")], outdir, target: "bun", plugins: [{
        name: "embedded-bridge",
        setup(build) { build.onLoad({ filter: /mcp-bridge-source\.ts$/ }, () => ({ contents: `export const MCP_BRIDGE_SOURCE = ${JSON.stringify(source)}`, loader: "ts" })) },
      }] })
      expect(result.success).toBe(true)
      const { ACPClient } = await import(join(outdir, "acp-client.js"))
      const client = new ACPClient({ cwd: dir, engine: "v3", agent: "code" })
      paths.push(Reflect.get(client, "resolveBridgePath").call(client))
    }
    expect(paths[0]).not.toBe(paths[1])
    expect(readFileSync(paths[0]!, "utf8")).toBe("bridge-one")
    expect(readFileSync(paths[1]!, "utf8")).toBe("bridge-two")
    expect(paths.every(path => /mcp-bridge-[a-f0-9]{64}\.mjs$/.test(path))).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(dir, { recursive: true, force: true })
  }
})
