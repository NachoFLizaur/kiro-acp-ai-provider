import { chmodSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkAncestors, checkDirectory, checkedLocation, lastResortDirectory, prepareDirectory } from "./private-directory"
import { isInsideDirectory } from "./private-filesystem"
import { ownerTag, sweepAbandoned } from "./private-owner"
import { getXdgDataHome } from "./session-storage"

export interface PrivateProcessDirectory { directory: string; cleanup(): void }

/** Check canonical parents before creation so process cwd cannot inherit workspace config. */
export function createPrivateProcessDirectory(workspace: string): PrivateProcessDirectory {
  const excluded = realpathSync.native(workspace)
  const lastResort = lastResortDirectory(excluded, "processes")
  const failures: string[] = []
  const roots = [join(getXdgDataHome(), "kiro-acp-ai-provider", "processes"),
  ...[tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])].map(root =>
    join(root, `kiro-acp-ai-provider-${process.getuid?.() ?? "user"}`, "processes")
  )
  ]
  for (const parent of roots) {
    let directory: string | undefined
    try {
      const location = checkedLocation(parent)
      const path = join(location.ancestor, ...location.missing)
      if (isInsideDirectory(excluded, path) && path !== lastResort)
        throw new Error("Private process parent is inside the workspace")
      const canonical = prepareDirectory(parent)
      sweepAbandoned(canonical, "process-", rmdirSync)
      directory = mkdtempSync(join(canonical, `process-${ownerTag()}-`))
      chmodSync(directory, 0o555)
      checkDirectory(directory, true)
      const identity = lstatSync(directory), ownDirectory = directory
      return { directory, cleanup() {
          try {
            checkAncestors(canonical)
            checkDirectory(ownDirectory, true)
            const current = lstatSync(ownDirectory)
            if (current.dev !== identity.dev || current.ino !== identity.ino || readdirSync(ownDirectory).length !== 0)
              return
            chmodSync(ownDirectory, 0o700)
            rmdirSync(ownDirectory)
          } catch { /* retain changed or unexpected content */ }
        } }
    } catch (error) {
      failures.push((error as Error).message)
      if (directory) {
        try { chmodSync(directory, 0o700); rmdirSync(directory) } catch {
          /* retain unexpected content */
        }
      }
    }
  }
  throw new Error(
    `Could not create a private process directory. ${failures.join("; ")}. Set XDG_DATA_HOME to a private directory outside the workspace.`
  )
}
