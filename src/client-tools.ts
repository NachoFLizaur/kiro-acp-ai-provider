import { randomBytes } from "node:crypto"
import { renameSync, unlinkSync, writeFileSync } from "node:fs"

// Like the other client-owned ledgers, identity survives a process generation.
// Clearing a stopped generation must not prevent later SDK writes registering.
const registries = new WeakMap<object, Set<string>>()

export function toolsFilesFor(client: object): Set<string> {
  let files = registries.get(client)
  if (!files) { files = new Set(); registries.set(client, files) }
  return files
}

/** Keep failed removals tracked so a later shutdown can retry cleanup. */
export function removeTrackedToolsFile(client: object, path: string): void {
  try { unlinkSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return
  }
  toolsFilesFor(client).delete(path)
}

/** Track before writes so failed cleanup stays retryable without claiming caller-owned targets. */
export function writeTrackedToolsFile(client: object, path: string, contents: string, ownTarget = true): void {
  const files = toolsFilesFor(client)
  if (ownTarget) files.add(path)
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  files.add(temporary)
  try {
    writeFileSync(temporary, contents, { mode: 0o600 })
    renameSync(temporary, path)
  } finally { removeTrackedToolsFile(client, temporary) }
}
