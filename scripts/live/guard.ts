import { appendFileSync, readdirSync, statSync } from "node:fs"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { dirname } from "node:path"

const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`
export function guardScript(fault?: string): string {
  return `#!/bin/sh\n${fault ? `export KIRO_LIVE_FAULT=${quote(fault)}\n` : "unset KIRO_LIVE_FAULT\n"}exec ${quote(process.execPath)} ${quote(fileURLToPath(import.meta.url))} "$@"\n`
}

export type Fault = "reject-trust" | "drop-inline" | "reject-v2"
export function rejection(args: string[], fault?: string): string | undefined {
  if (args[0] !== "acp") return
  if (fault === "reject-trust" && args.includes("--workspace-trust")) return "error: unexpected argument '--workspace-trust' found"
  if (fault === "reject-v2" && args[args.indexOf("--agent-engine") + 1] === "v2") return "error: invalid value 'v2' for '--agent-engine <AGENT_ENGINE>'"
}
export function stripInline(line: string): string {
  const message = JSON.parse(line)
  if (["session/new", "session/load"].includes(message.method) && message.params?._meta?.kiro) delete message.params._meta.kiro.customAgents
  return JSON.stringify(message)
}
export function commandAllowed(args: string[]): boolean {
  return ["acp", "whoami", "--version"].includes(args[0] ?? "") &&
    !args.some(arg => /^(?:settings|login|logout|update|--login.*)$/.test(arg))
}

// The parent installs this guard before login preflight; it reads fault/argv before spawn and rejects unsupported commands.
// Fault injection changes only launch rejection or client inline-agent bytes.
if (import.meta.main) {
  const args = process.argv.slice(2)
  if (!commandAllowed(args)) { console.error("Live guard: command refused"); process.exit(97) }
  const cwd = process.cwd(), directory = statSync(cwd), parent = statSync(dirname(cwd))
  appendFileSync(process.env.KIRO_LIVE_ARGV!, JSON.stringify({ args, cwd, entries: readdirSync(cwd), mode: directory.mode & 0o777, uid: directory.uid,
    parentMode: parent.mode & 0o777, parentUid: parent.uid, fault: process.env.KIRO_LIVE_FAULT }) + "\n", { mode: 0o600 })
  const error = rejection(args, process.env.KIRO_LIVE_FAULT)
  if (error) { console.error(error); process.exit(2) }
  const env = { ...process.env }
  for (const name of ["DATA", "CONFIG", "CACHE", "STATE"]) env[`XDG_${name}_HOME`] = env[`KIRO_LIVE_AUTH_XDG_${name}_HOME`]
  const child = spawn(process.env.KIRO_LIVE_REAL!, args, { env, stdio: [process.env.KIRO_LIVE_FAULT === "drop-inline" && args[0] === "acp" ? "pipe" : "inherit", "inherit", "inherit"] })
  child.on("error", () => { console.error("Live guard: CLI spawn failed"); process.exitCode = 98 })
  if (child.stdin) {
    const lines = createInterface({ input: process.stdin })
    lines.on("line", line => {
      try { if (!child.stdin!.write(stripInline(line) + "\n")) lines.pause() }
      catch { child.kill(); process.exitCode = 98; lines.close() }
    })
    child.stdin.on("drain", () => lines.resume()); child.stdin.on("error", () => lines.close())
    lines.on("close", () => child.stdin?.end())
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal))
  child.on("exit", (code, signal) => {
    if (!signal) process.exit(code ?? 98)
    process.removeAllListeners(signal); process.kill(process.pid, signal)
  })
}
