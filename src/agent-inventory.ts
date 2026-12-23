import { closeSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { openRegularFile } from "./private-filesystem"

const BUILT_IN_MODES = ["kiro_default", "kiro_planner", "kiro_guide"]

/** Snapshot external names before new/load so collisions cannot prove private-agent origin. */
export function externalAgentNames(workspace: string): Set<string> {
  const names = new Set<string>()
  for (const directory of [join(homedir(), ".kiro", "agents"), join(workspace, ".kiro", "agents")]) {
    let entries: string[]
    try { entries = readdirSync(directory) } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      // The filename still identifies linked, unreadable and malformed profiles.
      names.add(entry.slice(0, -5))
      let fd: number
      try { fd = openRegularFile(join(directory, entry), { owned: false }).fd } catch { continue }
      try {
        let config: unknown
        try { config = JSON.parse(readFileSync(fd, "utf8")) } catch { continue }
        if (config && typeof config === "object" && "name" in config && typeof config.name === "string")
          names.add(config.name)
      } finally { closeSync(fd) }
    }
  }
  // Kiro lists its own modes under these ids even with a private agent directory.
  for (const mode of BUILT_IN_MODES) names.delete(mode)
  return names
}
