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

/** Forget ownership only after unlink succeeds or ENOENT proves the path absent. Failed removals remain tracked for a later shutdown retry. */
export function removeTrackedToolsFile(client: object, path: string): void {
  try { unlinkSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return
  }
  toolsFilesFor(client).delete(path)
}

/** Register before mutation, including recovery rewrites and temporary files. Atomic rename removes the temporary path; failed writes clean it or retain it for retry. ownTarget:false is only for updating caller-owned definitions, not SDK allocations. */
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
