import { expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { delimiter, join } from "node:path"
import { tmpdir } from "node:os"
import { kiroCliIdentity } from "../src/engine-selection"

test("compatibility identity uses the same non-cwd executable as launch", () => {
  const root = mkdtempSync(join(tmpdir(), "kiro-identity-")), cwd = join(root, "workspace"), bin = join(root, "bin")
  mkdirSync(cwd); mkdirSync(bin)
  try {
    for (const directory of [cwd, bin]) { const path = join(directory, "kiro-cli"); writeFileSync(path, "#!/bin/sh\nexit 99\n"); chmodSync(path, 0o700) }
    const identity = kiroCliIdentity({ cwd, env: { PATH: cwd + delimiter + bin } })
    expect(identity).toBeDefined()
    expect(JSON.parse(identity!)[0]).toBe(realpathSync.native(join(bin, "kiro-cli")))
  } finally { rmSync(root, { recursive: true, force: true }) }
})
