import { expect, spyOn, test } from "bun:test"
import { build } from "esbuild"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { resetEngineCompatibility } from "../src/engine-selection"

test("fallback warnings are process-wide across bundled ESM and CommonJS copies", async () => {
  const directory = mkdtempSync(join(tmpdir(), "engine-warning-")), warning = spyOn(console, "warn").mockImplementation(() => {})
  resetEngineCompatibility()
  try {
    for (const format of ["esm", "cjs"] as const) await build({
      entryPoints: [fileURLToPath(new URL("../src/engine-selection.ts", import.meta.url))], outfile: join(directory, format === "esm" ? "engine.mjs" : "engine.cjs"),
      bundle: true, platform: "node", format, target: "es2022", logLevel: "silent",
    })
    const esm = await import(join(directory, "engine.mjs")), cjs = require(join(directory, "engine.cjs"))
    esm.warnEngineFallback("first cause")
    cjs.warnEngineFallback("second cause")
    expect(warning).toHaveBeenCalledTimes(1)
    expect(warning.mock.calls[0]![0]).toContain("first cause")
  } finally { warning.mockRestore(); resetEngineCompatibility(); rmSync(directory, { recursive: true, force: true }) }
})
