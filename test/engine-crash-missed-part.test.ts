import { expect, spyOn, test } from "bun:test"
import { KiroACPConnectionError } from "../src/acp-client"
import { getSessionFilePath, loadPersistedSession } from "../src/session-storage"
import { readFileSync } from "node:fs"
import { listModels } from "../src/kiro-models"
import { calls, heldCallsFixture, results } from "./held-calls-fixture"
import { affinity, assistant, engines, sessionFixture, turn, user } from "./session-choice-fixture"

const headers = affinity("chat"), first = [user("one")], exchange = [user("EXTERNAL"), assistant("external answer")]
const next = [...first, assistant("answer one"), ...exchange, user("next")]
const count = (text: string, part: string) => text.split(part).length - 1
const frame = (message: object) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"
const chunk = (sessionId: string, text: string) =>
  ({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } })

for (const engine of engines) {
  test(`${engine}: a crash during the prompt that tells a missed part neither loses nor doubles it`, async () => {
    const h = sessionFixture(engine), model = h.model()
    let crash = false
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || !crash) return
      crash = false
      p.exit(1)
      return true
    })
    try {
      await turn(model, { headers, prompt: first })
      crash = true
      const failed = await turn(model, { headers, prompt: next })
      if (engine === "v2") {
        expect(failed.error).toBeInstanceOf(KiroACPConnectionError)
        expect(failed.error.message).toContain("Process exited")
        expect((await turn(model, { headers, prompt: next })).error).toBeUndefined()
      } else expect(failed.error).toBeUndefined()
      expect(h.prompts()).toHaveLength(3)
      const told = h.prompts().at(-1)!.params.prompt.map((block: any) => block.text).join("\n")
      for (const part of ["EXTERNAL", "external answer", "next"]) expect(count(told, part)).toBe(1)
      expect((await turn(model, { headers, prompt: [...next, assistant("ok"), user("last")] })).body).toBe("last")
    } finally { await h.dispose() }
  })

  for (const ending of ["end_turn", "nothing"]) test(`${engine}: output that arrives after the exit, then ${ending}, leaves the mark right`, async () => {
    const h = sessionFixture(engine), model = h.model()
    let crash = false
    h.handle((m, p) => {
      if (m.method !== "session/prompt" || !crash) return
      crash = false
      // The exit comes first; a child of kiro-cli may still hold the pipe that this arrives on.
      p.emit("exit", 1, null)
      p.stdout.write(frame(chunk(m.params.sessionId, "late text")) + (ending === "end_turn" ? frame({ id: m.id, result: { stopReason: "end_turn" } }) : ""))
      p.stdout.end()
      p.stdout.once("close", () => p.emit("close", 1, null))
      return true
    })
    try {
      await turn(model, { headers, prompt: first })
      crash = true
      const answer = await turn(model, { headers, prompt: next })
      if (ending === "end_turn") {
        expect(answer.error).toBeUndefined()
        expect(loadPersistedSession(h.cwd, "chat")?.seen?.count).toBe(next.length)
      } else expect(answer.error).toBeInstanceOf(KiroACPConnectionError)
      const { body } = await turn(model, { headers, prompt: [...next, assistant("late text"), user("last")] })
      // A session whose prompt was cut off is told again; one that finished is not.
      expect(count(body, "EXTERNAL")).toBe(ending === "end_turn" ? 0 : 1)
      expect(count(body, "last")).toBe(1)
    } finally { await h.dispose() }
  })

  test(`${engine}: a crash rejects doGenerate, and a crash after an unanswered cancel repeats the interrupted message`, async () => {
    const h = sessionFixture(engine), model: any = h.model(), abort = new AbortController()
    h.handle((m, p) => {
      if (m.method === "session/prompt" && h.prompts().length <= 2) { p.exit(1); return true }
      return ["session/prompt", "session/cancel"].includes(m.method) && h.prompts().length === 3
    })
    try {
      await expect(model.doGenerate({ headers: affinity("generated"), prompt: first })).rejects.toBeInstanceOf(KiroACPConnectionError)
      if (engine === "v2") await expect(model.doGenerate({ headers: affinity("generated"), prompt: first })).rejects.toBeInstanceOf(KiroACPConnectionError)
      expect(h.prompts()).toHaveLength(2)
      const stopped = turn(model, { headers, prompt: next, abortSignal: abort.signal })
      while (h.prompts().length < 3) await new Promise(setImmediate)
      abort.abort()
      await stopped
      h.processes.at(-1)!.exit(1)
      expect((await turn(model, { headers, prompt: [...next, user("last")] })).body).toBe("next\n\n---\n\nlast")
    } finally { await h.dispose() }
  }, 10_000)

  test(`${engine}: listing the models in the workspace leaves a running conversation alone`, async () => {
    const h = await heldCallsFixture(engine, ["c1"]), file = getSessionFilePath(h.cwd, "conversation")
    try {
      await h.send([user("task")])
      h.settle()
      await Bun.sleep(20)
      await h.send([user("task"), user("side remark")])
      const saved = readFileSync(file, "utf8"), { sessionId } = h.prompts[0], main = h.processes[0]!, sent = main.messages.length
      expect((await listModels({ cwd: h.cwd, engine })).length).toBe(engine === "v3" ? 2 : 0)
      expect(readFileSync(file, "utf8")).toBe(saved)
      expect(main.messages).toHaveLength(sent)
      await h.send([user("task"), calls("c1"), results({ c1: { type: "text", value: "HOST_RESULT" } })])
      expect(h.prompts.at(-1).sessionId).toBe(sessionId)
      expect(count(h.prompts.at(-1).prompt.map((block: any) => block.text).join("\n"), "HOST_RESULT")).toBe(1)
      expect(h.cancelled).toEqual([])
    } finally { await h.dispose() }
  })
}

test("v3: a cancellation that crosses with a parked call does not tell the host to stop it", async () => {
  const h = await heldCallsFixture("v3", ["c1"])
  try {
    await h.send([user("task")])
    h.settle()
    await Bun.sleep(20)
    await h.send([user("task"), user("side remark")])
    const ipc = h.client.getIPCServer()!, lane = h.lane()
    expect(ipc.hasPendingCall("c1")).toBe(false)
    await fetch(`http://127.0.0.1:${ipc.getPort()}/tool/cancel`, { method: "POST", headers: { authorization: `Bearer ${ipc.getSecret()}` },
      body: JSON.stringify({ callId: "c1", reason: "mcp-cancelled", laneId: lane.filePath, laneGeneration: lane.generation }) })
    expect(h.cancelled).toEqual([])
    await h.send([user("task"), calls("c1"), results({ c1: { type: "text", value: "HOST_RESULT" } })])
    expect(count(h.prompts.at(-1).prompt.map((block: any) => block.text).join("\n"), "HOST_RESULT")).toBe(1)
  } finally { await h.dispose() }
})
