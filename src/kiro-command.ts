import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, isAbsolute, join, win32 } from "node:path"

function variable(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name]
  return Object.entries(env).findLast(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
}

/** Resolve only explicit absolute PATH entries before spawn, never implicit cwd or relative PATH. Canonical aliases of cwd are excluded. Windows uses executable PATHEXT entries; unsafe cmd expansion characters refuse that candidate. No process is launched during resolution. */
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
        const name = windows ? files!.find(file => file.toLowerCase() === `kiro-cli${extension}`.toLowerCase()) : "kiro-cli"
        if (!name) continue
        try {
          const path = realpathSync.native(join(directory, name))
          if (same(dirname(path)) || !statSync(path).isFile()) continue
          if (windows && /\.(?:cmd|bat)$/i.test(path) && /["%!^\r\n]/.test(path)) continue
          if (!windows) accessSync(path, constants.X_OK)
          return path
        } catch { /* try the next executable or PATH entry */ }
      }
    } catch { /* missing or unreadable PATH entries are not candidates */ }
  }
  throw Object.assign(new Error("No kiro-cli executable on an absolute PATH entry outside the current directory"), { code: "ENOENT" })
}

/** Read the neutral probe cwd before spawning; auth/version probes never need the host workspace. */
export function neutralKiroCwd(): string { return realpathSync.native(tmpdir()) }

/** Copy the already-merged environment, then force the Windows search guard, including case aliases. Script paths are quoted as one cmd token; expansion characters were excluded during resolution. Native executables use no shell. */
export function kiroLaunch(executable: string, environment: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = { ...environment }
  const windows = process.platform === "win32"
  if (windows) {
    for (const key of Object.keys(env)) if (key.toLowerCase() === "nodefaultcurrentdirectoryinexepath") delete env[key]
    env.NoDefaultCurrentDirectoryInExePath = "1"
  }
  const script = windows && /\.(?:cmd|bat)$/i.test(executable)
  const comspec = process.env.ComSpec ?? process.env.COMSPEC
  const systemRoot = process.env.SystemRoot
  const shell = script ? comspec && win32.isAbsolute(comspec) ? comspec : win32.join(systemRoot && win32.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows", "System32", "cmd.exe") : false
  return { command: script ? `"${executable}"` : executable, env, shell, windowsHide: true }
}
