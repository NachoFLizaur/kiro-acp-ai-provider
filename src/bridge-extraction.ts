import { randomBytes } from "node:crypto"
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkAncestors, checkDirectory, prepareDirectory } from "./private-directory"
import { ownerTag, sweepAbandoned } from "./private-owner"
import { getXdgDataHome } from "./session-storage"
import type { EmbeddedBridge } from "./bridge-launch"

function cleanupPaths(files: string[], directories: string[]): void {
  for (const file of files) {
    try { unlinkSync(file) } catch { /* best effort */ }
  }
  for (const directory of [...directories].reverse()) {
    try { rmdirSync(directory) } catch { /* best effort */ }
  }
}

function verifyFile(path: string, source: Buffer): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`${path}: symbolic link`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error(`${path}: not a regular file`)
    if (process.platform !== "win32") {
      if (info.uid !== process.getuid!()) throw new Error(`${path}: foreign owner`)
      if ((info.mode & 0o077) !== 0) throw new Error(`${path}: group or other file permissions`)
    }
    if (info.size !== source.length) return false
    const bytes = Buffer.alloc(source.length + 1)
    const count = readSync(fd, bytes, 0, bytes.length, 0)
    return count === source.length && bytes.subarray(0, count).equals(source)
  } finally { closeSync(fd) }
}

function writeBridge(path: string, source: Buffer): void {
  const temporary = `${path}.${randomBytes(12).toString("hex")}.tmp`
  try {
    const fd = openSync(temporary, "wx", 0o600)
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600)
      writeFileSync(fd, source)
    } finally { closeSync(fd) }
    renameSync(temporary, path)
  } finally {
    try { unlinkSync(temporary) } catch { /* best effort */ }
  }
}

function ensureBridge(path: string, source: Buffer, written?: () => void): void {
  let valid = false
  try { valid = verifyFile(path, source) } catch (error) {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) throw error
  }
  if (!valid) {
    writeBridge(path, source)
    written?.()
  }
  if (!verifyFile(path, source)) throw new Error(`${path}: content mismatch after extraction`)
}

function removeAbandonedBridge(directory: string): void {
  const names = readdirSync(directory)
  for (const name of names) {
    const info = lstatSync(join(directory, name))
    if (!/^mcp-bridge-[a-f0-9]{64}\.mjs$/.test(name) || !info.isFile() || info.uid !== process.getuid!()) return
  }
  cleanupPaths(names.map(name => join(directory, name)), [directory])
}

/** Recheck directories before repair so unsafe cache paths cannot be overwritten. */
export function extractBridge(source: EmbeddedBridge): {
  path: string; verify: () => boolean; temporaryDirectory?: string; cleanup?: () => void
} {
  const { bytes, sha256 } = source
  const failures: string[] = []
  const recordFailure = (path: string, error: unknown) => {
    const message = (error as Error).message
    failures.push(message.startsWith(`${path}: `) ? message : `${path}: ${message}`)
  }
  const preferred = join(getXdgDataHome(), "kiro-acp-ai-provider", "bridge")
  const attempt = (path: string, temporary: boolean, directories: string[] = []) => {
    const files: string[] = []
    try {
      const directory = prepareDirectory(path)
      const bridge = join(directory, `mcp-bridge-${sha256}.mjs`)
      ensureBridge(bridge, bytes, () => files.push(bridge))
      const verify = () => {
        try {
          checkDirectory(directory, true)
          checkAncestors(directory)
          ensureBridge(bridge, bytes)
          return true
        } catch { return false }
      }
      return {
        path: bridge,
        verify,
        ...(temporary ? { temporaryDirectory: directory, cleanup: () => cleanupPaths(files, directories) } : {})
      }
    } catch (error) {
      recordFailure(path, error)
      cleanupPaths(files, directories)
      return undefined
    }
  }
  const preferredResult = attempt(preferred, false)
  if (preferredResult) return preferredResult
  const roots = new Set<string>()
  for (const root of process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]) {
    const name = "kiro-acp-ai-provider-bridge-"
    let prefix = join(root, name)
    try {
      const canonical = realpathSync(root)
      if (roots.has(canonical)) continue
      roots.add(canonical)
      prefix = join(canonical, name)
      checkAncestors(canonical)
      sweepAbandoned(canonical, name, removeAbandonedBridge)
      const directory = mkdtempSync(`${prefix}${ownerTag()}-`)
      const result = attempt(directory, true, [directory])
      if (result) return result
    } catch (error) { recordFailure(prefix, error) }
  }
  throw new Error(
    `Could not extract the packaged MCP bridge. ${failures.join("; ")}. Use chmod go-w <dir> for writable directories, or set XDG_DATA_HOME to a private directory.`
  )
}
