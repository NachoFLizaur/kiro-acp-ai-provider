import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("the additive status/preload/runner configuration compiles its public contracts", () => {
  const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "test/engine-types/defaults.tsconfig.json"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 30_000,
  })
  expect(result.stdout + result.stderr).toBe("")
  expect(result.status).toBe(0)
}, 40_000)
