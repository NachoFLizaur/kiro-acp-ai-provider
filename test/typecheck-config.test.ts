import { expect, test } from "bun:test"
import pkg from "../package.json"
import config from "./types/tsconfig.json"

test("the standard typecheck command compiles the API type fixtures", () => {
  expect(pkg.scripts.typecheck).toContain("tsc --noEmit -p test/types/tsconfig.json")
})

test("the API type fixtures include cancelTurn", () => {
  expect(config.files).toContain("cancel-turn.typecheck.ts")
})
