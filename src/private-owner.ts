import { createHash } from "node:crypto"
import { readFileSync, readlinkSync } from "node:fs"
import { hostname } from "node:os"

// PIDs are comparable only inside one PID namespace on one machine.
function ownerScope(): string | undefined {
  const facts = [hostname()]
  if (process.platform === "linux") {
    try { facts.push(readFileSync("/etc/machine-id", "utf8").trim()) } catch { facts.push("") }
    try { facts.push(readlinkSync("/proc/self/ns/pid")) } catch { return undefined }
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
