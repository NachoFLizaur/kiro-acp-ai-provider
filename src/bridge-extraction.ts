import { createHash, randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { getXdgDataHome } from "./session-storage"

function checkDirectory(path: string, privateDirectory = false): void {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${path}: not a real directory`)
  if (process.platform === "win32") return
  const uid = process.getuid!()
  if (info.uid !== uid && (privateDirectory || info.uid !== 0)) throw new Error(`${path}: foreign owner`)
  if ((info.mode & 0o022) !== 0 && (privateDirectory || (info.mode & 0o1000) === 0)) {
    throw new Error(`${path}: group- or other-writable directory`)
  }
}

function checkAncestors(path: string): void {
  let current = path
  for (;;) {
    checkDirectory(current)
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function checkedLocation(path: string): { ancestor: string; missing: string[] } {
  let existing = resolve(path)
  const missing: string[] = []
  for (;;) {
    let canonical: string
    try { canonical = realpathSync(existing) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      missing.unshift(basename(existing))
      existing = parent
      continue
    }
    checkAncestors(canonical)
    return { ancestor: canonical, missing }
  }
}

function prepareDirectory(path: string, created: string[]): string {
  try { checkDirectory(path, true) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const { ancestor, missing } = checkedLocation(path)
  let directory = ancestor
  for (const component of missing) {
    directory = join(directory, component)
    mkdirSync(directory, { mode: 0o700 })
    created.push(directory)
    checkDirectory(directory, true)
    if (process.platform !== "win32") chmodSync(directory, 0o700)
  }
  checkDirectory(directory, true)
  if (process.platform !== "win32") chmodSync(directory, 0o700)
  checkAncestors(directory)
  return directory
}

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

function removeRegular(path: string): void {
  try {
    const info = lstatSync(path)
    if (info.isFile() && !info.isSymbolicLink()) unlinkSync(path)
  } catch { /* best effort */ }
}

function cleanupOldBridges(directory: string, current: string, legacy: string): void {
  try {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name)
      if (path !== current && /^mcp-bridge-.*\.mjs$/.test(name)) removeRegular(path)
    }
  } catch { /* best effort */ }
  try {
    const { ancestor, missing } = checkedLocation(legacy)
    if (missing.length) return
    checkDirectory(ancestor, true)
    for (const name of ["mcp-bridge.mjs", "mcp-bridge.js"]) removeRegular(join(ancestor, name))
  } catch { /* best effort */ }
}

/**
 * Verify directories before atomically repairing regular files; verify() rechecks and repairs cached bytes.
 * Cleanup only regular stale files under verified parents; unsafe directories fall back or fail. Windows skips ownership and modes.
 */
export function extractBridge(source: string): { path: string; verify: () => boolean; temporaryDirectory?: string; cleanup?: () => void } {
  const bytes = Buffer.from(source)
  const hash = createHash("sha256").update(bytes).digest("hex")
  const failures: string[] = []
  const recordFailure = (path: string, error: unknown) => {
    const message = (error as Error).message
    failures.push(message.startsWith(`${path}: `) ? message : `${path}: ${message}`)
  }
  const preferred = join(getXdgDataHome(), "kiro-acp-ai-provider", "bridge")
  const attempt = (path: string, temporary: boolean, directories: string[] = []) => {
    const files: string[] = []
    try {
      const directory = prepareDirectory(path, directories)
      const bridge = join(directory, `mcp-bridge-${hash}.mjs`)
      ensureBridge(bridge, bytes, () => files.push(bridge))
      cleanupOldBridges(directory, bridge, dirname(preferred))
      const verify = () => {
        try {
          checkDirectory(directory, true)
          checkAncestors(directory)
          let repaired = false
          ensureBridge(bridge, bytes, () => { repaired = true })
          if (repaired) cleanupOldBridges(directory, bridge, dirname(preferred))
          return true
        } catch { return false }
      }
      return { path: bridge, verify, ...(temporary ? { temporaryDirectory: directory, cleanup: () => cleanupPaths(files, directories) } : {}) }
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
    let prefix = join(root, "kiro-acp-ai-provider-bridge-")
    try {
      const canonical = realpathSync(root)
      if (roots.has(canonical)) continue
      roots.add(canonical)
      prefix = join(canonical, "kiro-acp-ai-provider-bridge-")
      checkAncestors(canonical)
      const directory = mkdtempSync(prefix)
      const result = attempt(directory, true, [directory])
      if (result) return result
    } catch (error) { recordFailure(prefix, error) }
  }
  throw new Error(`Could not extract the packaged MCP bridge. ${failures.join("; ")}. Use chmod go-w <dir> for writable directories, or set XDG_DATA_HOME to a private directory.`)
}
