import { statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalPath, isWorkspaceConfiguration, prepareDirectory } from "./private-directory"
import { getXdgDataHome } from "./session-storage"

function temporaryToolsDirectory(): string {
  const root = tmpdir(), uid = process.getuid?.()
  if (uid === undefined) return join(root, "kiro-acp")
  let shared = true
  try {
    const info = statSync(root)
    shared = info.uid !== uid || (info.mode & 0o022) !== 0
  } catch { /* a missing root counts as shared */ }
  return join(root, shared ? `kiro-acp-${uid}` : "kiro-acp")
}

/** Return a verified private directory for tools files, which hold the IPC secret. */
export function prepareToolsDirectory(cwd: string): string {
  const workspace = canonicalPath(cwd), failures: string[] = []
  for (const path of [temporaryToolsDirectory(), join(getXdgDataHome(), "kiro-acp-ai-provider", "tools")]) {
    try {
      if (isWorkspaceConfiguration(workspace, canonicalPath(path)))
        throw new Error("inside the workspace's Kiro configuration")
      return prepareDirectory(path)
    } catch (error) { failures.push(`${path}: ${(error as Error).message}`) }
  }
  throw new Error(
    `Could not create a private tools directory. ${failures.join("; ")}. Set XDG_DATA_HOME to a private directory.`
  )
}
