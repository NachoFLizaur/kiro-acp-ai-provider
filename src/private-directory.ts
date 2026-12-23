import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { isInsideDirectory } from "./private-filesystem"
import { getXdgDataHome } from "./session-storage"

export function checkDirectory(path: string, privateDirectory = false): void {
  const info = lstatSync(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${path}: not a real directory`)
  if (process.platform === "win32") return
  const uid = process.getuid!()
  if (info.uid !== uid && (privateDirectory || info.uid !== 0)) throw new Error(`${path}: foreign owner`)
  if ((info.mode & 0o022) !== 0 && (privateDirectory || (info.mode & 0o1000) === 0)) {
    throw new Error(`${path}: group- or other-writable directory`)
  }
}

export function checkAncestors(path: string): void {
  let current = path
  for (;;) {
    checkDirectory(current)
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

function locate(path: string): { ancestor: string; missing: string[] } {
  let existing = resolve(path)
  const missing: string[] = []
  for (;;) {
    let canonical: string
    try { canonical = realpathSync.native(existing) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const parent = dirname(existing)
      if (parent === existing) throw error
      missing.unshift(basename(existing))
      existing = parent
      continue
    }
    return { ancestor: canonical, missing }
  }
}

export function checkedLocation(path: string): { ancestor: string; missing: string[] } {
  const location = locate(path)
  checkAncestors(location.ancestor)
  return location
}

export function canonicalPath(path: string): string {
  const { ancestor, missing } = locate(path)
  return join(ancestor, ...missing)
}

/** Require canonical arguments; aliases of the workspace's `.kiro` are resolved here. */
export function isWorkspaceConfiguration(workspace: string, path: string): boolean {
  return relative(workspace, path).split(sep)[0]!.toLowerCase() === ".kiro" ||
    isInsideDirectory(canonicalPath(join(workspace, ".kiro")), path)
}

/** Permit the data location inside the workspace only when no candidate lies outside it. */
export function lastResortDirectory(workspace: string, name: string): string | undefined {
  const temporary = `kiro-acp-ai-provider-${process.getuid?.() ?? "user"}`
  const roots = process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]
  try {
    const preferred = canonicalPath(join(getXdgDataHome(), "kiro-acp-ai-provider", name))
    const paths = [preferred, ...roots.map(root => canonicalPath(join(root, temporary, name)))]
    if (!paths.every(path => isInsideDirectory(workspace, path))) return undefined
    return preferred === workspace || isWorkspaceConfiguration(workspace, preferred) ? undefined : preferred
  } catch { return undefined }
}

/** Recheck shared parents after races so sibling cleanup cannot authorize unsafe replacements. */
export function prepareDirectory(path: string): string {
  for (let attempt = 0; ; attempt++) {
    try { return prepareSharedDirectory(path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || attempt >= 3) throw error
    }
  }
}

function prepareSharedDirectory(path: string): string {
  try { checkDirectory(path, true) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  const { ancestor, missing } = checkedLocation(path)
  let directory = ancestor
  for (const component of missing) {
    directory = join(directory, component)
    try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    }
    checkDirectory(directory, true)
    if (process.platform !== "win32") chmodSync(directory, 0o700)
  }
  checkDirectory(directory, true)
  if (process.platform !== "win32") chmodSync(directory, 0o700)
  checkAncestors(directory)
  return directory
}
