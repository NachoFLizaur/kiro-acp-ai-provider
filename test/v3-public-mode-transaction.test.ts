import { afterEach, expect } from "bun:test"
import { virtualTest as test } from "./v3-virtual-time"
import { v3Harness } from "./v3-fixtures"

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

test("public mode switching blocks prompts and bridge approval until confirmation", async () => {
  const h = v3Harness()
  cleanup.push(() => h.dispose())
  let confirm!: () => void
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    confirm = () => p.reply(m.id, { currentModeId: h.client.getAgentName() })
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSessionWithToolsPath(h.client.createSessionToolsFilePath("mode-switch"))
  const server = Reflect.get(h.client, "sessionMcpEntries").get(sessionId)[0].name
  const switching = h.client.setMode(sessionId, h.client.getAgentName()!)
  const resident = h.client.getResidentSession(sessionId)
  const prompt = await h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  h.processes[0]!.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 900, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "call" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }],
    _meta: { kiro: { mcpTool: { identity: { serverName: server } } } },
  } }) + "\n")
  confirm()
  await switching
  expect(resident).toBeUndefined()
  expect(prompt).toBeInstanceOf(Error)
  expect(h.processes[0]!.messages.find(m => m.id === 900)?.result?.outcome?.optionId).not.toBe("accept")
  expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(0)
  expect(h.client.getResidentSession(sessionId)).toBeDefined()
})

for (const failure of ["mismatch", "empty", "error"]) test(`public mode failure abandons the old session: ${failure}`, async () => {
  const h = v3Harness()
  cleanup.push(() => h.dispose())
  let repairing = false
  h.handle((m, p) => {
    if (m.method !== "session/set_mode") return
    if (repairing) p.reply(m.id, { currentModeId: h.client.getAgentName() })
    else if (failure === "error") p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Mode unavailable" } }) + "\n")
    else p.reply(m.id, failure === "empty" ? {} : { currentModeId: "vibe" })
    return true
  })
  await h.client.start()
  const { sessionId } = await h.client.createSession()
  const switched = await h.client.setMode(sessionId, h.client.getAgentName()!).catch(error => error)
  const resident = h.client.getResidentSession(sessionId)
  const prompt = await h.client.prompt({ sessionId, prompt: [], onUpdate() {} }).catch(error => error)
  expect(switched).toBeInstanceOf(Error)
  expect(resident).toBeUndefined()
  expect(prompt).toBeInstanceOf(Error)
  expect(h.processes[0]!.messages.filter(m => m.method === "session/prompt")).toHaveLength(0)
  repairing = true
  expect(await h.client.repairAgentMode(sessionId)).toBe(true)
  expect(h.client.getResidentSession(sessionId)).toBeUndefined()
  expect(h.client.getResidentSession((await h.client.createSession()).sessionId)).toBeDefined()
})
