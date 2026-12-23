#!/usr/bin/env bun
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("..", import.meta.url))
const manifest = JSON.parse(readFileSync(new URL("../test/engine-matrix.json", import.meta.url), "utf8")) as { files: string[] }
if (!Array.isArray(manifest.files) || !manifest.files.length || new Set(manifest.files).size !== manifest.files.length ||
  manifest.files.some(path => !/^test\/[a-zA-Z0-9_/-]+\.test\.ts$/.test(path) || !existsSync(new URL(`../${path}`, import.meta.url)))) throw new Error("Invalid engine matrix file list")
const legs = ["v2", "real"] as const
/** A relative PATH entry makes the SDK skip its compatibility cache, which the default leg's fixtures rely on. */
export function legEnvironment(mode: (typeof legs)[number], directory: string, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...inherited, TMPDIR: join(directory, "tmp"), XDG_DATA_HOME: join(directory, "xdg"), KIRO_ACP_TEST_ENGINE_DEFAULT: mode }
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") env[key] = env[key]!.split(delimiter).filter(isAbsolute).join(delimiter)
  return env
}
if (import.meta.main) {
  if (process.argv.length > 3 || process.argv[2] !== undefined && process.argv[2] !== "--list") throw new Error("Only --list is supported")
  if (process.argv.includes("--list")) {
    console.log(JSON.stringify({ legs, files: manifest.files }))
  } else {
    for (const mode of legs) {
      console.log(`Engine matrix: ${mode === "v2" ? "legacy v2 pin" : "production default"} (${manifest.files.length} files)`)
      const directory = mkdtempSync(join(tmpdir(), "engine-matrix-"))
      mkdirSync(join(directory, "tmp")); mkdirSync(join(directory, "xdg"))
      let code = 1
      try {
        const result = spawnSync(process.execPath, ["test", ...manifest.files], {
          cwd: root, env: legEnvironment(mode, directory), stdio: "inherit",
        })
        if (result.error) throw result.error
        code = result.status ?? 1
      } finally { rmSync(directory, { recursive: true, force: true }) }
      if (code !== 0) process.exit(code)
    }
  }
}
