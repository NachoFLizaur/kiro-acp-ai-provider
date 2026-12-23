import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { findKiro, reportedVersion } from "../scripts/live/run"

test("the real CLI comes from an absolute PATH entry outside the working directory", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "live-lookup-"))), checkout = join(root, "checkout"), installed = join(root, "installed")
  try {
    for (const directory of [checkout, installed]) {
      mkdirSync(directory); writeFileSync(join(directory, "kiro-cli"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    }
    expect(await findKiro({ PATH: `${checkout}:.:${installed}` }, checkout)).toBe(join(installed, "kiro-cli"))
    await expect(findKiro({ PATH: `${checkout}:.` }, checkout)).rejects.toThrow("Install kiro-cli and log in outside this runner")
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("only a plain CLI version reaches the report", () => {
  expect(reportedVersion("kiro-cli 3.13.0")).toBe("kiro-cli 3.13.0")
  for (const output of [undefined, "", "3.13.0 user@example.com", "kiro-cli 3.13.0\naccount: 1234", "kiro-cli 3.13.0 token", `kiro-cli ${"9".repeat(40)}.0.0`])
    expect(reportedVersion(output)).toBe("unrecognized")
})
