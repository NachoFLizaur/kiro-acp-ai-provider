#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("..", import.meta.url))
const manifest = JSON.parse(readFileSync(new URL("../test/engine-matrix.json", import.meta.url), "utf8")) as { files: string[] }
if (!Array.isArray(manifest.files) || !manifest.files.length || new Set(manifest.files).size !== manifest.files.length ||
  manifest.files.some(path => !/^test\/[a-zA-Z0-9_/-]+\.test\.ts$/.test(path) || !existsSync(new URL(`../${path}`, import.meta.url)))) throw new Error("Invalid engine matrix file list")
const legs = ["v2", "real"] as const
if (process.argv.length > 3 || process.argv[2] !== undefined && process.argv[2] !== "--list") throw new Error("Only --list is supported")
if (process.argv.includes("--list")) {
  console.log(JSON.stringify({ legs, files: manifest.files }))
} else {
  for (const mode of legs) {
    console.log(`Engine matrix: ${mode === "v2" ? "legacy v2 pin" : "production default"} (${manifest.files.length} files)`)
    const result = spawnSync(process.execPath, ["test", ...manifest.files], {
      cwd: root, env: { ...process.env, KIRO_ACP_TEST_ENGINE_DEFAULT: mode }, stdio: "inherit",
    })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}
