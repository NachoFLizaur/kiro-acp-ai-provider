import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"

for (const [action, status, signal] of [["kill -TERM $$", null, "SIGTERM"], ["kill -INT $$", null, "SIGINT"], ["exit 3", 3, null]] as const)
  test(`the guard ends the way the real CLI ended: ${action}`, () => {
    const root = mkdtempSync(join(tmpdir(), "live-guard-")), real = join(root, "kiro-cli")
    try {
      writeFileSync(real, `#!/bin/sh\n${action}\n`, { mode: 0o700 })
      const result = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/live/guard.ts", import.meta.url)), "whoami"], {
        encoding: "utf8", timeout: 10000, killSignal: "SIGKILL",
        env: { ...process.env, KIRO_LIVE_REAL: real, KIRO_LIVE_ARGV: join(root, "argv.jsonl"), KIRO_LIVE_FAULT: "" },
      })
      expect({ status: result.status, signal: result.signal }).toEqual({ status, signal })
    } finally { rmSync(root, { recursive: true, force: true }) }
  }, 20000)
