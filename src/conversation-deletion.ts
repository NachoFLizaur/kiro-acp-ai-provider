import { execFile } from "node:child_process"
import { existsSync, readdirSync, unlinkSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import type { ACPClient } from "./acp-client"
import { cancelledPromptEnd } from "./cancelled-prompts"
import { clientEnvironment } from "./client-environment"
import { excludedDirectories, kiroLaunch, neutralKiroCwd, resolveKiroExecutable, variable } from "./kiro-command"
import {
  getSessionDir, isExplicitSession, markDeletedChat, markDeletedSession, markedSessions, readOwnedSession, readStored,
  removeChatRecords, removeConversationRecords
} from "./session-storage"
import { retireSession, sessionChanging, sessionDeletion } from "./v3-turn-recovery"

/** Requests of this program that have not sent their prompt yet. */
export const startingRequests = new Set<{ host?: string }>()

const deletions = new Map<string, object>()
/** Changes with every deletion of a chat, so a request can tell that its chat was deleted meanwhile. */
export function lastDeletion(host = ""): object | undefined { return deletions.get(host) }

const environmentOf = (client: ACPClient) => ({ ...process.env, ...clientEnvironment(client) })

/** The directory where a client's Kiro keeps its sessions. */
export function kiroHome(client: ACPClient): string {
  const env = environmentOf(client)
  return variable(env, "KIRO_HOME") || join(variable(env, "HOME") || homedir(), ".kiro")
}

/** Kiro v3 deletes a session although another process works in it, and only this file tells of that process. */
function mayBeOpen(store: string, id: string): boolean {
  const directory = join(store, "session-leases")
  try {
    const { hostId, pid } = JSON.parse(readStored(join(directory, `${id}.lease`)))
    if (hostId === hostname() && Number.isInteger(pid) && pid > 0) process.kill(pid, 0)
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return code !== "ESRCH" && !(code === "ENOENT" && existsSync(directory))
  }
}

/** Whether another record names a session, or cannot tell. */
async function usedElsewhere(directory: string, id: string, own: string): Promise<boolean> {
  let count = 0
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".json") || name === own) continue
    // A directory can hold thousands of them.
    if (count++ % 16 === 0) await new Promise(resolve => setImmediate(resolve))
    try {
      const text = readStored(join(directory, name))
      JSON.parse(text)
      if (text.includes(id)) return true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true }
  }
  return false
}

function isBusy(client: ACPClient, id: string): boolean {
  try { client.assertSessionIdle(id) } catch { return true }
  return sessionChanging(client, id)
}

/** Kiro refuses this for a session that a running kiro-cli has open. */
function runV2Deletion(client: ACPClient, id: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const environment = environmentOf(client)
    const executable = resolveKiroExecutable(environment, excludedDirectories(client.getCwd()))
    const { command, ...options } = kiroLaunch(executable, environment)
    execFile(
      command,
      ["chat", "--delete-session", id, "--session-source", "v2"],
      { ...options, cwd: neutralKiroCwd(), timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
      (error, _stdout, stderr) => {
        if (!error || error.code === 1 && String(stderr).includes(`session ${id} not found`)) resolve()
        else reject(error)
      }
    )
  })
}

export type ConversationDeletion = ReturnType<typeof conversationDeletion>

/** Delete recorded sessions for a provider, one after the other; `running` gives its clients that can do it. */
export function conversationDeletion(main: ACPClient, running: () => ACPClient[]) {
  const cwd = main.getCwd()
  let queue = Promise.resolve(), swept: object | null = null

  const attempt = async (name: string): Promise<void> => {
    const session = readOwnedSession(cwd, name), directory = getSessionDir(cwd), path = join(directory, name)
    if (!session || !running().length) return
    const { id, host, engine, key, store } = session, v3 = engine === "v3"
    if (v3) for (const client of running()) await cancelledPromptEnd(client, id)
    // A request that was under way at the deletion can have saved it again.
    if (key) removeConversationRecords(cwd, host, key, id)
    for (let looks = 0;;) {
      if (await usedElsewhere(directory, id, name)) return
      // Nothing may be awaited from here until the session is closed or deleted.
      const clients = running()
      const remove = v3 ? clients.map(sessionDeletion).find(Boolean) : clients.length && ((id: string) => runV2Deletion(main, id))
      if (!remove || store !== kiroHome(main) || isExplicitSession(id) || !existsSync(path)) return
      if ([...startingRequests].some(request => request.host === host) || clients.some(client => isBusy(client, id))) return
      const holder = clients.find(client => client.getSessionGeneration(id))
      if (holder) { await retireSession(holder, id, { keepTurn: false }); continue }
      if (v3 && mayBeOpen(store, id)) {
        if (++looks > 5) return
        // Kiro drops the lease a moment after it has answered a close.
        await new Promise(resolve => setTimeout(resolve, 100))
        continue
      }
      await remove(id)
      return unlinkSync(path)
    }
  }
  const enqueue = (names: () => string[]): Promise<void> => queue = queue.then(async () => {
    for (const name of names()) await attempt(name).catch(() => {})
  })

  return {
    async deleteConversation(host: string): Promise<boolean> {
      deletions.set(host, {})
      const marked = markDeletedChat(host), sessions = markedSessions(cwd, host).map(name => readOwnedSession(cwd, name))
      removeChatRecords(cwd, host, sessions.flatMap(session => session?.key ?? []))
      await enqueue(() => markedSessions(cwd, host))
      return marked && !sessions.includes(undefined)
    },
    /** Delete a closed session that served one request. */
    deleteHelper(host: string, id: string): void {
      const name = markDeletedSession(cwd, host, id)
      if (name) void enqueue(() => [name])
    },
    /** Try again what is left, after the first answer that follows each start of the main client. */
    answered(client: ACPClient): void {
      // Every start brings a new IPC server.
      const start = main.getIPCServer()
      if (client !== main || !start || start === swept) return
      swept = start
      void enqueue(() => markedSessions(cwd))
    },
  }
}
