import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

test("the additive live configuration compiles every runner module without changing package scripts or entries", () => {
  const config = JSON.parse(readFileSync(new URL("../scripts/live/tsconfig.json", import.meta.url), "utf8"))
  expect(config.include).toEqual(["./*.ts"])
  const result = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "scripts/live/tsconfig.json"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
    timeout: 30000
  })
  expect(result.stdout + result.stderr).toBe(""); expect(result.status).toBe(0)
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.scripts.typecheck).toBe("tsc --noEmit && tsc --noEmit -p test/types/tsconfig.json")
  expect(pkg.files).toEqual(["dist"])
  expect(Object.keys(pkg.exports)).toEqual([".", "./ipc", "./mcp-bridge"])
  expect(Object.values(pkg.scripts).some(value => String(value).includes("scripts/live"))).toBe(false)
}, 40000)
