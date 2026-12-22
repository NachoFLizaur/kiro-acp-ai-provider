import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const scratch = mkdtempSync(join(tmpdir(), "kiro-path-cleanup-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

for (const [name, body, status] of [
  ["passing", "", 0],
  ["failing", "throw new Error('expected')", 1],
  ["exiting", "process.exit(3)", 3],
] as const) test(`a ${name} test run removes its kiro-cli fixture directory`, () => {
  const temporary = join(scratch, `${name}-tmp`), file = join(scratch, `${name}.test.ts`)
  mkdirSync(temporary)
  writeFileSync(file, `import { test } from "bun:test"
import { readdirSync } from "node:fs"
test("child", () => { console.log("fixtures:", readdirSync(process.env.TMPDIR!).length); ${body} })\n`)
  const result = spawnSync(process.execPath, ["test", file], {
    cwd: root, encoding: "utf8", timeout: 30_000, env: { ...process.env, TMPDIR: temporary, TEMP: temporary, TMP: temporary },
  })
  expect(result.stdout).toContain("fixtures: 1")
  expect(result.status).toBe(status)
  expect(readdirSync(temporary)).toEqual([])
}, 35_000)
