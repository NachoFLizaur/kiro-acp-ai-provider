import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, parse, resolve, win32 } from "node:path"
import { isInsideDirectory } from "./private-filesystem"

/** Read a variable; Windows ignores the case of its name. */
export function variable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name]
  return Object.entries(env).findLast(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

/** A client's workspace and the host's current directory; neither may supply kiro-cli. */
export function excludedDirectories(workspace: string): string[] {
  try { return [workspace, process.cwd()] } catch { return [workspace] }
}

// Any other error of a PATH entry only means that nothing can be run from there, as for a shell.
const PASSING_ERRORS = ["EMFILE", "ENFILE", "EAGAIN", "EBUSY", "EIO", "ENOMEM"]

/** Resolve outside `excluded` before spawn so PATH cannot run workspace code. Only its first directory must exist.
 * The error has the code `ENOENT`, unless a kiro-cli was found that cannot be used or the search failed for the moment. */
export function resolveKiroExecutable(env: NodeJS.ProcessEnv, excluded: string | readonly string[]): string {
  const windows = process.platform === "win32"
  const folded = (path: string) => windows ? path.toLowerCase() : path
  const directories = [excluded].flat().flatMap((path, index) => {
    try { return [folded(realpathSync.native(path))] } catch (error) { if (index === 0) throw error; return [] }
  })
  const same = (path: string) => directories.includes(folded(path))
  // Package managers add these to PATH by themselves; other folders below a workspace are the user's own choice.
  const packageBin = (path: string) => /[\\/]node_modules[\\/]\.bin$/.test(folded(resolve(path))) &&
    [...directories, ...[excluded].flat().map(root => folded(resolve(root)))].some(root =>
      isInsideDirectory(root, folded(resolve(path))))
  const extensions = windows
    ? (variable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => /^\.(?:com|exe|bat|cmd)$/i.test(ext))
    : [""]
  let cause = "ENOENT"
  const failed = (error: unknown, found: boolean) => {
    const { code } = error as NodeJS.ErrnoException
    if (cause === "ENOENT" && code && (found || PASSING_ERRORS.includes(code))) cause = code
  }
  for (const entry of (variable(env, "PATH") ?? "").split(windows ? ";" : delimiter)) {
    if (!isAbsolute(entry)) continue
    try {
      const directory = realpathSync.native(entry)
      if (same(directory) || packageBin(entry) || packageBin(directory)) continue
      const files = windows ? readdirSync(directory) : undefined
      for (const extension of extensions) {
        const name = windows
          ? files!.find(file => file.toLowerCase() === `kiro-cli${extension}`.toLowerCase())
          : "kiro-cli"
        if (!name) continue
        let found = windows
        try {
          const path = realpathSync.native(join(directory, name))
          found = true
          if (same(dirname(path)) || !statSync(path).isFile()) continue
          if (windows && /\.(?:cmd|bat)$/i.test(path) && /["%!^\r\n]/.test(path)) continue
          if (windows) return path
          accessSync(path, constants.X_OK)
          // Multi-call shims dispatch on the name they are started under.
          return join(directory, name)
        } catch (error) { failed(error, found) /* try the next executable or PATH entry */ }
      }
    } catch (error) { failed(error, false) }
  }
  throw Object.assign(new Error("No kiro-cli executable on an absolute PATH entry outside the current directory"), {
    code: cause
  })
}

/** Use neutral cwd before probes so auth/version checks cannot inherit workspace config. */
export function neutralKiroCwd(): string {
  // TMPDIR may name a directory that was deleted since the shell started.
  for (const path of process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]) {
    try { if (statSync(path).isDirectory()) return realpathSync.native(path) } catch { /* try the next one */ }
  }
  return parse(process.execPath).root
}

/** Force Windows' search guard before spawn so executable lookup cannot fall back to cwd. */
export function kiroLaunch(executable: string, environment: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = { ...environment }
  // Node and Bun would quote the value in their own error.
  if (variable(env, "KIRO_API_KEY")?.includes("\0"))
    throw new Error("KIRO_API_KEY contains a NUL character. A key file must be saved as UTF-8, not UTF-16.")
  const windows = process.platform === "win32"
  if (windows) {
    const path = variable(env, "PATH")
    for (const key of Object.keys(env))
      if (["path", "nodefaultcurrentdirectoryinexepath"].includes(key.toLowerCase())) delete env[key]
    if (path !== undefined) env.PATH = path
    env.NoDefaultCurrentDirectoryInExePath = "1"
  }
  const script = windows && /\.(?:cmd|bat)$/i.test(executable)
  const comspec = process.env.ComSpec ?? process.env.COMSPEC
  const systemRoot = process.env.SystemRoot
  const shell = script
    ? comspec && win32.isAbsolute(comspec)
      ? comspec
      : win32.join(systemRoot && win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows", "System32", "cmd.exe")
    : false
  return { command: script ? `"${executable}"` : executable, env, shell, windowsHide: true }
}
