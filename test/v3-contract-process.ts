import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

export function isolatedTests(file: string) {
  return (name: string, run: () => unknown | Promise<unknown>) => test(name, async () => {
    if (process.env.KIRO_CONTRACT_CASE_FILE === file) { await run(); return }
    const result = spawnSync(process.execPath, ["test", fileURLToPath(file), "--test-name-pattern", `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`], {
      encoding: "utf8", timeout: 15000, env: { ...process.env, KIRO_CONTRACT_CASE_FILE: file },
    })
    expect({ status: result.status, output: result.status === 0 ? "" : result.stdout + result.stderr }).toEqual({ status: 0, output: "" })
  })
}
