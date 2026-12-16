import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs"
import { isAbsolute, relative, sep } from "node:path"

export function sameIdentity(a: Pick<Stats, "dev" | "ino">, b: Pick<Stats, "dev" | "ino">): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** Require canonical paths so containment includes aliases already resolved by the caller. */
export function isInsideDirectory(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

/** Check file identity before reads so links and replaced files cannot supply trusted bytes. */
export function openRegularFile(path: string, { owned = true }: { owned?: boolean } = {}): { fd: number; info: Stats } {
  if (!lstatSync(path).isFile()) throw new Error(`${path}: not a regular file`)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || (owned && process.platform !== "win32" && info.uid !== process.getuid!()))
      throw new Error(`${path}: foreign or non-regular file`)
    if (info.size > 1024 * 1024) throw new Error(`${path}: oversized file`)
    return { fd, info }
  } catch (error) { closeSync(fd); throw error }
}
