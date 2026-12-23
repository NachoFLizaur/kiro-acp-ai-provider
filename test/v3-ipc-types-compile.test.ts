import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

test("the additive IPC configuration compiles cancellation and synchronous admission contracts", () => {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "test/engine-types/ipc-cancel.tsconfig.json"], {
    cwd: root, encoding: "utf8", timeout: 30_000,
  })
  expect(result.stdout + result.stderr).toBe("")
  expect(result.status).toBe(0)
})
