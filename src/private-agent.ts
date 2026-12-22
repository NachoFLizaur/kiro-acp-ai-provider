import {
  chmodSync,
  closeSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from "node:fs"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { checkAncestors, checkDirectory, checkedLocation, prepareDirectory } from "./private-directory"
import { getXdgDataHome } from "./session-storage"
import { isInsideDirectory, openRegularFile, sameIdentity } from "./private-filesystem"

const PACKAGE = "kiro-acp-ai-provider"
const MARKER = "owner.json"
interface Owner { package: string; pid: number; hostname: string; created: number; agent: string }

function regular(path: string) {
  const { fd, info } = openRegularFile(path)
  try {
    return { bytes: readFileSync(fd), info }
  } finally { closeSync(fd) }
}
function owner(directory: string): Owner {
  const data = JSON.parse(regular(join(directory, MARKER)).bytes.toString()) as Owner
  if (Object.keys(data).sort().join() !== "agent,created,hostname,package,pid" || data.package !== PACKAGE ||
    !Number.isSafeInteger(data.pid) || data.pid <= 0 || typeof data.hostname !== "string" ||
    !Number.isFinite(data.created) ||
    data.created <= 0 ||
    typeof data.agent !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(data.agent)
  ) {
    throw new Error("Invalid private agent marker")
  }
  return data
}
function inventory(directory: string, name: string): string[] {
  const kiro = join(directory, ".kiro"), agents = join(kiro, "agents")
  for (const dir of [directory, kiro, agents]) checkDirectory(dir, true)
  const expected = [[directory, [".kiro", MARKER]], [kiro, ["agents"]], [agents, [`${name}.json`]]] as const
  for (const [dir, entries] of expected) {
    const found = readdirSync(dir).sort()
    if (found.join() !== [...entries].sort().join()) throw new Error(`${dir}: unexpected content`)
  }
  return [directory, kiro, agents]
}
function remove(directory: string, name: string): void {
  const dirs = inventory(directory, name)
  regular(join(dirs[2]!, `${name}.json`))
  for (const dir of dirs) chmodSync(dir, 0o700)
  unlinkSync(join(dirs[2]!, `${name}.json`))
  unlinkSync(join(directory, MARKER))
  for (const dir of dirs.reverse()) rmdirSync(dir)
}

/** Require same-host markers and ESRCH before sweeping so uncertain ownership retains files. */
export function sweepPrivateAgents(parent: string): void {
  try {
    checkAncestors(parent); checkDirectory(parent, true)
    for (const entry of readdirSync(parent)) {
      if (!entry.startsWith("client-")) continue
      try {
        const directory = join(parent, entry)
        checkDirectory(directory, true)
        const data = owner(directory)
        if (data.hostname !== hostname()) continue
        try { process.kill(data.pid, 0); continue } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue
        }
        remove(directory, data.agent)
      } catch { /* ambiguous or changed entries are retained */ }
    }
  } catch { /* best effort */ }
}

export interface PrivateAgent {
  directory: string
  agentsDirectory: string
  path: string
  verify: () => void
  cleanup: () => void
}

/** Verify inventory and bytes before use so replaced profiles cannot inherit changes. */
export function createPrivateAgent(config: Record<string, unknown>, workspace?: string): PrivateAgent {
  const name = config.name
  if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error("Invalid private agent name")
  const bytes = Buffer.from(JSON.stringify(config, null, 2) + "\n")
  const excluded = workspace ? realpathSync.native(workspace) : undefined
  const failures: string[] = []
  const attempt = (parent: string, retry = 0): PrivateAgent | undefined => {
    let directory: string | undefined
    try {
      const location = checkedLocation(parent)
      if (excluded && isInsideDirectory(excluded, join(location.ancestor, ...location.missing)))
        throw new Error("Private agent parent is inside the workspace")
      const canonical = prepareDirectory(parent)
      sweepPrivateAgents(canonical)
      directory = mkdtempSync(join(canonical, "client-"))
      chmodSync(directory, 0o700)
      const kiro = join(directory, ".kiro"), agentsDirectory = join(kiro, "agents")
      mkdirSync(kiro, { mode: 0o700 }); mkdirSync(agentsDirectory, { mode: 0o700 })
      const path = join(agentsDirectory, `${name}.json`)
      const markerBytes = Buffer.from(
        JSON.stringify({ package: PACKAGE, pid: process.pid, hostname: hostname(), created: Date.now(), agent: name })
      )
      writeFileSync(join(directory, MARKER), markerBytes, { flag: "wx", mode: 0o400 })
      chmodSync(join(directory, MARKER), 0o400)
      const dirs = [directory, kiro, agentsDirectory]
      const identities = dirs.map(dir => lstatSync(dir))
      const chain = () => {
        checkAncestors(canonical)
        dirs.forEach((dir, i) => {
          checkDirectory(dir, true);
          if (!sameIdentity(lstatSync(dir), identities[i]!)) throw new Error(`${dir}: directory replaced`)
        })
        if (!regular(join(directory!, MARKER)).bytes.equals(markerBytes))
          throw new Error("Private agent marker changed")
      }
      const write = () => {
        chain()
        for (const dir of dirs) chmodSync(dir, 0o700)
        const temporaryPath = `${path}.${randomBytes(8).toString("hex")}.tmp`
        try {
          const fd = openSync(temporaryPath, "wx", 0o400)
          try { writeFileSync(fd, bytes); fchmodSync(fd, 0o444) } finally { closeSync(fd) }
          renameSync(temporaryPath, path)
        } finally {
          try { unlinkSync(temporaryPath) } catch { /* already renamed */ }
          for (const dir of [...dirs].reverse()) chmodSync(dir, 0o555)
        }
      }
      const verify = () => {
        chain()
        inventory(directory!, name)
        let valid = false
        try {
          const file = regular(path)
          valid = file.bytes.equals(bytes) && (file.info.mode & 0o222) === 0 &&
            (process.platform === "win32" ||
              ((file.info.mode & 0o777) === 0o444 && dirs.every(dir => (lstatSync(dir).mode & 0o777) === 0o555)))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        if (!valid) throw new Error("Private agent profile changed or is not read-only")
      }
      write(); verify()
      const ownDirectory = directory
      return { directory, agentsDirectory, path, verify, cleanup: () => {
          try { chain(); remove(ownDirectory, name) } catch { /* retain unexpected content */ }
        } }
    } catch (error) {
      failures.push(`${parent}: ${(error as Error).message}`)
      if (directory) {
        try { remove(directory, name) } catch { /* retain partial or unexpected content */ }
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && retry < 3) return attempt(parent, retry + 1)
      return undefined
    }
  }
  const preferred = attempt(join(getXdgDataHome(), PACKAGE, "agents"))
  if (preferred) return preferred
  const seen = new Set<string>()
  for (const root of process.platform === "win32" ? [tmpdir()] : [tmpdir(), "/tmp"]) {
    try {
      const canonical = realpathSync.native(root)
      if (seen.has(canonical) || (excluded && isInsideDirectory(excluded, canonical))) continue
      seen.add(canonical); checkAncestors(canonical)
      const parent = join(canonical, `${PACKAGE}-${process.getuid?.() ?? "user"}`, "agents")
      const result = attempt(parent)
      if (result) return result
    } catch (error) { failures.push((error as Error).message) }
  }
  throw new Error(
    `Could not create a private agent profile. ${failures.join("; ")}. Set XDG_DATA_HOME to a private directory outside the workspace.`
  )
}
