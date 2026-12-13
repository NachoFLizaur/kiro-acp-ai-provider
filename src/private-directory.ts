import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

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

export function checkedLocation(path: string): { ancestor: string; missing: string[] } {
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
    checkAncestors(canonical)
    return { ancestor: canonical, missing }
  }
}

/** Shared parents are retained, never rolled back by an individual client. Concurrent mkdir is rechecked; transient ENOENT from an older sibling's cleanup is retried at most three times. Unsafe replacements still fail validation. */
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
