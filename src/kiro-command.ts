import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path"

function variable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name]
  return Object.entries(env).findLast(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

/** Resolve outside cwd before spawn so implicit or relative PATH cannot run workspace code. */
export function resolveKiroExecutable(env: NodeJS.ProcessEnv, excludedCwd: string): string {
  const windows = process.platform === "win32"
  const excluded = realpathSync.native(excludedCwd)
  const same = (path: string) => windows ? path.toLowerCase() === excluded.toLowerCase() : path === excluded
  const extensions = windows
    ? (variable(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => /^\.(?:com|exe|bat|cmd)$/i.test(ext))
    : [""]
  for (const entry of (variable(env, "PATH") ?? "").split(windows ? ";" : delimiter)) {
    if (!isAbsolute(entry)) continue
    try {
      const directory = realpathSync.native(entry)
      if (same(directory)) continue
      const files = windows ? readdirSync(directory) : undefined
      for (const extension of extensions) {
        const name = windows
          ? files!.find(file => file.toLowerCase() === `kiro-cli${extension}`.toLowerCase())
          : "kiro-cli"
        if (!name) continue
        try {
          const path = realpathSync.native(join(directory, name))
          if (same(dirname(path)) || !statSync(path).isFile()) continue
          if (windows && /\.(?:cmd|bat)$/i.test(path) && /["%!^\r\n]/.test(path)) continue
          if (windows) return path
          accessSync(path, constants.X_OK)
          // Multi-call shims dispatch on the name they are started under.
          return join(directory, name)
        } catch { /* try the next executable or PATH entry */ }
      }
    } catch { /* missing or unreadable PATH entries are not candidates */ }
  }
  throw Object.assign(new Error("No kiro-cli executable on an absolute PATH entry outside the current directory"), {
    code: "ENOENT"
  })
}

/** Use neutral cwd before probes so auth/version checks cannot inherit workspace config. */
export function neutralKiroCwd(): string { return realpathSync.native(tmpdir()) }

/** Force Windows' search guard before spawn so executable lookup cannot fall back to cwd. */
export function kiroLaunch(executable: string, environment: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = { ...environment }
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
