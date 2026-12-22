import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, type Stats } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkAncestors, checkDirectory, checkedLocation, lastResortDirectory, prepareDirectory } from "./private-directory"
import { getXdgDataHome } from "./session-storage"
import { isInsideDirectory, sameIdentity } from "./private-filesystem"
import { ownerTag, sweepAbandoned } from "./private-owner"

class UnsafeSessionDirectory extends Error {}

export interface SessionDirectory {
  directory: string
  temporary: boolean
  verify(): void
  cleanup(): void
}

/** Require an empty real directory before use so session cwd cannot inherit workspace files. */
export function createSessionDirectory(workspace: string): SessionDirectory {
  const canonicalWorkspace = realpathSync.native(workspace)
  const key = createHash("sha256").update(canonicalWorkspace).digest("hex")
  const lastResort = lastResortDirectory(canonicalWorkspace, "cwd")
  const failures: string[] = []
  const attempt = (path: string, temporary: boolean, retry = 0): SessionDirectory | undefined => {
    try {
      const location = checkedLocation(path)
      const checkedPath = join(location.ancestor, ...location.missing)
      if (isInsideDirectory(canonicalWorkspace, checkedPath) && checkedPath !== lastResort)
        throw new Error("Session directory parent is inside the workspace")
      const parent = prepareDirectory(checkedPath)
      if (isInsideDirectory(canonicalWorkspace, parent) && parent !== lastResort)
        throw new Error("Session directory parent is inside the workspace")
      if (temporary) sweepAbandoned(parent, "workspace-", rmdirSync)
      const directory = temporary ? mkdtempSync(join(parent, `workspace-${ownerTag()}-`)) : join(parent, key)
      if (temporary) chmodSync(directory, 0o700)
      else {
        try { lstatSync(directory) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          try { mkdirSync(directory, { mode: 0o700 }); chmodSync(directory, 0o700) } catch (creationError) {
            if ((creationError as NodeJS.ErrnoException).code !== "EEXIST") throw creationError
          }
        }
      }
      let identity: Stats | undefined
      const verify = () => {
        try {
          checkAncestors(parent); checkDirectory(parent, true); checkDirectory(directory, true)
          const info = lstatSync(directory)
          if (identity && !sameIdentity(info, identity)) throw new Error(`${directory}: directory replaced`)
          if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) throw new Error(`${directory}: directory is not private`)
          if (readdirSync(directory).length !== 0) throw new Error(`${directory}: directory is not empty`)
          identity ??= info
        } catch (error) {
          throw new UnsafeSessionDirectory(`Private session cwd verification failed: ${(error as Error).message}`)
        }
      }
      verify()
      return { directory, temporary, verify, cleanup() {
          if (!temporary) return
          try { verify(); rmdirSync(directory) } catch { /* retain changed or non-empty paths */ }
        } }
    } catch (error) {
      if (error instanceof UnsafeSessionDirectory) throw error
      failures.push(`${path}: ${(error as Error).message}`)
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && retry < 3) return attempt(path, temporary, retry + 1)
      return undefined
    }
  }
  const preferred = attempt(join(getXdgDataHome(), "kiro-acp-ai-provider", "cwd"), false)
  if (preferred) return preferred
  const roots = new Set<string>()
  for (const root of process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]) {
    try {
      const canonical = realpathSync.native(root)
      if (roots.has(canonical) || isInsideDirectory(canonicalWorkspace, canonical)) continue
      roots.add(canonical); checkAncestors(canonical)
      const result = attempt(join(canonical, `kiro-acp-ai-provider-${process.getuid?.() ?? "user"}`, "cwd"), true)
      if (result) return result
    } catch (error) {
      if (error instanceof UnsafeSessionDirectory) throw error
      failures.push((error as Error).message)
    }
  }
  throw new Error(
    `Could not create a private session cwd. ${failures.join("; ")}. Set XDG_DATA_HOME to a private directory outside the workspace.`
  )
}
