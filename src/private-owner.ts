import { createHash } from "node:crypto"
import { readdirSync, readFileSync, readlinkSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { checkDirectory } from "./private-directory"

// PIDs are comparable only inside one PID namespace on one machine.
function ownerScope(): string | undefined {
  const facts = [hostname()]
  if (process.platform === "linux") {
    try {
      const machine = readFileSync("/etc/machine-id", "utf8").trim()
      if (!machine) return undefined
      facts.push(machine, readlinkSync("/proc/self/ns/pid"))
    } catch { return undefined }
  }
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 16)
}

/** Name this process so that a later client can tell whether it is gone. */
export function ownerTag(): string {
  return `${ownerScope() ?? "unknown"}-${process.pid}`
}

/** Require this scope and ESRCH; every uncertain owner counts as alive. */
export function isDeadOwner(tag: string): boolean {
  const match = /^([a-f0-9]{16})-([1-9][0-9]*)$/.exec(tag)
  if (!match || match[1] !== ownerScope()) return false
  try { process.kill(Number(match[2]), 0); return false } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

/** Pass abandoned `<prefix><owner>-<random>` directories to `remove`, which must check their content. */
export function sweepAbandoned(parent: string, prefix: string, remove: (directory: string) => void): void {
  if (process.platform === "win32") return
  try {
    for (const entry of readdirSync(parent)) {
      if (!entry.startsWith(prefix) || !isDeadOwner(entry.slice(prefix.length, entry.lastIndexOf("-")))) continue
      try {
        checkDirectory(join(parent, entry), true)
        remove(join(parent, entry))
      } catch { /* retain changed or unexpected content */ }
    }
  } catch { /* best effort */ }
}
