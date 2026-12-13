import { closeSync, readFileSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { openRegularFile } from "./private-filesystem"

/** Snapshot external ids before accepting new/load. Both roots treat missing/permission-denied directories as empty: Kiro cannot read them either, and private cwd plus the independent nonce proves our origin. Unexpected directory I/O fails closed. Unsafe/unreadable entries contribute no names; no-follow/nonblocking open prevents FIFO/link reads. No file is changed. */
export function externalAgentNames(workspace: string): Set<string> {
  const names = new Set<string>()
  for (const directory of [join(homedir(), ".kiro", "agents"), join(workspace, ".kiro", "agents")]) {
    let entries: string[]
    try { entries = readdirSync(directory) } catch (error) {
      if (["ENOENT", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) continue
      throw error
    }
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue
      let fd: number
      try { fd = openRegularFile(join(directory, entry), { owned: false }).fd } catch { continue }
      names.add(entry.slice(0, -5))
      try {
        let config: unknown
        try { config = JSON.parse(readFileSync(fd, "utf8")) } catch { continue } // filename still identifies malformed profiles
        if (config && typeof config === "object" && "name" in config && typeof config.name === "string") names.add(config.name)
      } finally { closeSync(fd) }
    }
  }
  return names
}
