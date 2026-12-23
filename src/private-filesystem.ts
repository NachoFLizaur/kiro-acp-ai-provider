import { closeSync, constants, fstatSync, lstatSync, openSync, type Stats } from "node:fs"
import { isAbsolute, relative, sep } from "node:path"

export function sameIdentity(a: Pick<Stats, "dev" | "ino">, b: Pick<Stats, "dev" | "ino">): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

/** Call with native-canonical paths (plus any prospective missing components). Includes the parent itself; no filesystem mutation occurs. */
export function isInsideDirectory(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
}

/** Before consumers read, reject links, non-files, oversized files and foreign POSIX owners using lstat plus no-follow open/fstat. Callers own the returned fd. Windows skips uid; owned:false is only for read-only external inventory, never trusted profile/deletion decisions. */
export function openRegularFile(path: string, { owned = true }: { owned?: boolean } = {}): { fd: number; info: Stats } {
  if (!lstatSync(path).isFile()) throw new Error(`${path}: not a regular file`)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || (owned && process.platform !== "win32" && info.uid !== process.getuid!())) throw new Error(`${path}: foreign or non-regular file`)
    if (info.size > 1024 * 1024) throw new Error(`${path}: oversized file`)
    return { fd, info }
  } catch (error) { closeSync(fd); throw error }
}
