import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, fstatSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { basename, delimiter, isAbsolute, join, resolve } from "node:path"
import { getMcpServerName } from "./agent-config"
import { createRequire } from "node:module"
import { isInsideDirectory, openRegularFile, sameIdentity } from "./private-filesystem"
import { createPrivateAgent } from "./private-agent"

const DEFAULT_PROMPTS = new Set([
  "73b99d9dad7b370118898b36338e8fa95239a594523c509a8d1fbdc48bbcab6f",
  "89128f54f12cb281327e9f00d494b47f70bd6ccd000d3722b4e03d91f77427e0",
  "78879c33d9088b4f298706063bfecc0df5f6bb515f5b5bfdee26158d141e17cb",
  "45496d48b5b0dd6e9f1989f8ef6189f80bd1ce84afed179b62e84ac9f330bb38",
  "bda40e21af1415792bad688864a200ccc54d6356853ca0b5f3cebab015be8d87",
  "034a15575632c11c38fc651ebdcb64bf10864d5bb115fd4ab474e98a6742b44c",
  "8a89a7e5e9a27967f1dcc86049632678a2c5b43622e04a9d77cb9f6ac3081346",
])
const FILENAME = /^([a-zA-Z0-9_-]+-[a-f0-9]{8})\.json(?:\.bak|\.[0-9]+\.[a-f0-9]{8}\.tmp)?$/
function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
function keys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join() === [...expected].sort().join()
}
function equal(a: unknown, b: unknown): boolean {
  if (record(a) && record(b)) return keys(a, Object.keys(b)) && Object.keys(b).every(key => equal(a[key], b[key]))
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => equal(item, b[i]))
  return a === b
}
function historical(config: unknown, name: string, cwd: string): boolean {
  if (!record(config)) return false
  const required = ["name", "tools", "allowedTools", "includeMcpJson", "mcpServers", "prompt"]
  const optional = ["model", "permissions", "kiroUpgrade"].filter(key => Object.hasOwn(config, key))
  if (!keys(config, [...required, ...optional]) || config.name !== name || config.includeMcpJson !== false ||
    typeof config.prompt !== "string" ||
    !DEFAULT_PROMPTS.has(createHash("sha256").update(config.prompt).digest("hex")) ||
    (Object.hasOwn(config, "model") && (typeof config.model !== "string" || !config.model))) return false
  if (!Array.isArray(config.tools) || !equal(config.tools, config.allowedTools) || !record(config.mcpServers))
    return false
  let server: string | undefined
  if (config.tools.length === 0) {
    if (!keys(config.mcpServers, [])) return false
  } else {
    if (config.tools.length !== 1 || typeof config.tools[0] !== "string") return false
    const names = Object.keys(config.mcpServers)
    if (names.length !== 1) return false
    server = names[0]!
    const entry = config.mcpServers[server]
    if (!record(entry) || !keys(entry, ["command", "args", "cwd"]) || entry.command !== "node" ||
      typeof entry.cwd !== "string" || resolve(entry.cwd) !== resolve(cwd) || !Array.isArray(entry.args)) return false
    const args = entry.args
    if ((args.length !== 3 && args.length !== 5) || !args.every((arg: unknown) => typeof arg === "string") ||
      !isAbsolute(args[0]) || !/^mcp-bridge(?:-[a-f0-9]{64})?\.(?:mjs|js)$/.test(basename(args[0])) ||
      args[1] !== "--tools" ||
      !isAbsolute(args[2]) ||
      !/^tools-[a-f0-9]{8}(?:-[a-f0-9]{8})?\.json$/.test(basename(args[2])) ||
      (args.length === 5 && (args[3] !== "--timeout-ms" || !/^[1-9][0-9]*$/.test(args[4])))) return false
    if (server !== getMcpServerName(name, args[2]) || config.tools[0] !== `@${server}`) return false
  }
  if (Object.hasOwn(config, "permissions")) {
    const rules = [...(server ? [{ capability: "mcp", match: [`${server}/*`], effect: "allow" }] : []),
    { capability: "fs_read", match: ["./**"], effect: "allow" }]
    if (!equal(config.permissions, { rules })) return false
  }
  if (Object.hasOwn(config, "kiroUpgrade")) {
    const upgrade = config.kiroUpgrade
    if (!record(upgrade) || !keys(upgrade, ["revision", "fingerprint", "source"]) ||
      ![2, 4].includes(upgrade.revision) ||
      ![upgrade.fingerprint, upgrade.source].every(
        value => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value)
      )
    )
      return false
  }
  return true
}

interface RuntimeFacts { execPath: string; bun: boolean; electron: boolean; sea: boolean }
function runtimeFacts(): RuntimeFacts {
  let sea = true
  try { sea = createRequire(import.meta.url)("node:sea").isSea?.() !== false } catch {
    /* unknown runtime is not plain Node */
  }
  return {
    execPath: process.execPath,
    bun: !!process.versions.bun || !!(process as NodeJS.Process & { isBun?: boolean }).isBun,
    electron: !!process.versions.electron, sea }
}

/** Identify plain Node before spawn so bundled runtimes never receive cleanup code via -e. */
export function removalRuntime(workspace: string, facts: RuntimeFacts = runtimeFacts()): string {
  if (!facts.bun && !facts.electron && !facts.sea && /^node(?:\.exe)?$/i.test(basename(facts.execPath)))
    return facts.execPath
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(directory)) continue
    try {
      const node = realpathSync.native(join(directory, "node"))
      if (isInsideDirectory(workspace, node)) continue
      if (lstatSync(node).isFile()) return node
    } catch { /* try the next absolute runtime location */ }
  }
  throw new Error("No Node runtime outside the workspace")
}

const REMOVE_VERIFIED = `
const fs = require("node:fs");
const batch = JSON.parse(fs.readFileSync(0, "utf8"));
const same = ${sameIdentity.toString()};
process.chdir(batch.target);
if (!same(fs.statSync("."), batch.directory)) process.exit(1);
for (const file of batch.files) {
  try {
    if (!/^[a-zA-Z0-9_.-]+$/.test(file.name)) continue;
    const info = fs.lstatSync(file.name);
    if (info.isFile() && same(info, file) && info.size === file.size && info.mtimeMs === file.mtimeMs) fs.unlinkSync(file.name);
  } catch {}
}
`

// Nothing here may keep the host process alive.
function runDetached(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv }, input = ""): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(stdout)
    })
    const timer = setTimeout(() => child.kill(), 5000)
    timer.unref()
    child.unref()
    for (const stream of [child.stdin, child.stdout, child.stderr]) (stream as { unref?(): void } | null)?.unref?.()
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

/** Check age, defaults and liveness before deletion so ambiguous files remain untouched. */
export async function cleanupLegacyAgentConfigs(cwd: string): Promise<void> {
  if (process.platform === "win32") return
  const verified: Array<{ fd: number; name: string; dev: number; ino: number; size: number; mtimeMs: number }> = []
  try {
    const workspace = realpathSync.native(cwd), kiro = join(workspace, ".kiro"), originalAgents = join(kiro, "agents")
    const kiroInfo = lstatSync(kiro), agentsInfo = lstatSync(originalAgents)
    if (!kiroInfo.isDirectory() || !agentsInfo.isDirectory()) return
    const agents = realpathSync.native(originalAgents)
    if (agents === workspace || !isInsideDirectory(workspace, agents)) return
    const candidates = readdirSync(agents).filter(entry => FILENAME.test(entry))
    if (candidates.length === 0) return
    let processes: string | undefined
    for (const entry of candidates) {
      const name = FILENAME.exec(entry)![1]!, path = join(agents, entry)
      let fd: number | undefined
      try {
        const openedFile = openRegularFile(path)
        fd = openedFile.fd
        const info = openedFile.info
        if (info.mtimeMs >= Date.now() - 7 * 24 * 60 * 60 * 1000) continue
        if (!historical(JSON.parse(readFileSync(fd, "utf8")), name, cwd)) continue
        if (processes === undefined) {
          try {
            processes = await runDetached("/bin/ps", ["-axo", "args"], {})
          } catch {
            return
          }
        }
        if (new RegExp(`(?:^|\\s)--agent(?:\\s+|=)["']?${name}(?=["'\\s]|$)`).test(processes)) continue
        const currentKiro = lstatSync(kiro), currentAgents = lstatSync(originalAgents)
        if (
          !currentKiro.isDirectory() ||
          !currentAgents.isDirectory() ||
          !sameIdentity(kiroInfo, currentKiro) ||
          !sameIdentity(agentsInfo, currentAgents)
        )
          continue
        const current = lstatSync(path), opened = fstatSync(fd)
        if (
          !current.isFile() ||
          !sameIdentity(info, current) ||
          !sameIdentity(info, opened) ||
          opened.mtimeMs !== info.mtimeMs ||
          opened.size !== info.size
        )
          continue
        verified.push({ fd, name: entry, dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs })
        fd = undefined
      } catch { /* leave ambiguous or changed files alone */ }
      finally { if (fd !== undefined) closeSync(fd) }
    }
    if (verified.length > 0) {
      const node = removalRuntime(workspace)
      const launch = createPrivateAgent({ name: "kiro-acp-cleanup" }, workspace)
      try {
        launch.verify()
        await runDetached(node, ["--input-type=commonjs", "-e", REMOVE_VERIFIED], {
          cwd: launch.directory,
          env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "", NODE_REPL_EXTERNAL_MODULE: "", BUN_OPTIONS: "" },
        }, JSON.stringify({
          target: agents,
          directory: { dev: agentsInfo.dev, ino: agentsInfo.ino },
          files: verified.map(({ fd, ...file }) => file)
        }))
      } finally { launch.cleanup() }
    }
  } catch { /* cleanup must never prevent startup */ }
  finally {
    for (const file of verified) { try { closeSync(file.fd) } catch { /* already closed */ } }
  }
}
