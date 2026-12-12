import { expect, test } from "bun:test"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { removeAgentConfig, writeAgentConfig, writeV3AgentConfig } from "../src/agent-config"

test("v3 backup cleanup removes only exact owned regular backup siblings", () => {
  const cwd = mkdtempSync(join(tmpdir(), "owned-backups-"))
  try {
    const own = writeV3AgentConfig(cwd, "code", {}, "own")
    const other = writeAgentConfig(cwd, "code", {}, "other")
    for (const suffix of [".bak", ".bak.1", ".bak.22", ".bak.text", ".bak.1.more"]) writeFileSync(own + suffix, "profile")
    writeFileSync(`${other}.bak.1`, "other")
    symlinkSync(other, `${own}.bak.2`)
    mkdirSync(`${own}.bak.3`)
    removeAgentConfig(cwd, "code", "own", true)
    for (const suffix of ["", ".bak", ".bak.1", ".bak.22"]) expect(existsSync(own + suffix)).toBe(false)
    for (const suffix of [".bak.text", ".bak.1.more", ".bak.3"]) expect(existsSync(own + suffix)).toBe(true)
    expect(lstatSync(`${own}.bak.2`).isSymbolicLink()).toBe(true)
    expect(existsSync(`${other}.bak.1`)).toBe(true)
    expect(() => removeAgentConfig(cwd, "code", "missing", true)).not.toThrow()
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})
