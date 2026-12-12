import { expect, test } from "bun:test"
import { existsSync, readdirSync } from "node:fs"
import pkg from "../package.json"
import config from "./types/tsconfig.json"

test("all public type fixtures use the existing typecheck configuration", () => {
  const fixtures = readdirSync(new URL("./types", import.meta.url)).filter(name => name.endsWith(".typecheck.ts"))
  expect([...config.files].sort()).toEqual(fixtures.sort())
  expect(pkg.scripts.typecheck).toBe("tsc --noEmit && tsc --noEmit -p test/types/tsconfig.json")
  expect(existsSync(new URL("./types/extensions.json", import.meta.url))).toBe(false)
})
