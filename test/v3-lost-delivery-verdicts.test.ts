import { expect, spyOn, test } from "bun:test"
import { heldCallsFixture, PNG, calls, results, user } from "./held-calls-fixture"
import { deadline } from "./v3-call-fixture"

const picture = (name: string) => ({ type: "content", value: [{ type: "text", text: `${name} TEXT` }, { ...PNG, data: btoa(name) }] })
const ids = ["first", "cancelled", "last"], outputs = Object.fromEntries(ids.map(id => [id, picture(id)]))
const history = (task: string) => [user(task), calls(...ids), results(outputs)]
const settle = () => new Promise(resolve => setTimeout(resolve, 10))

for (const when of ["before the results", "during delivery"]) for (const refused of [false, true])
  test(`a session lost ${when} replays the other results once and never the cancelled one, refused first=${refused}`, async () => {
    const h = await heldCallsFixture("v3", ids)
    let resolving: ReturnType<typeof spyOn> | undefined
    try {
      Reflect.get(h.model, "config").contextWindow = 10_000
      await h.send([user("task")])
      const { sessionId } = h.prompts[0], ipc = h.client.getIPCServer()!
      const lose = () => h.processes[0]!.notify("session/update",
        { sessionId, update: { sessionUpdate: "current_mode_update", currentModeId: "vibe" } })
      if (when === "before the results") { ipc.cancelToolCall("cancelled"); await settle(); lose(); await settle() }
      else {
        const resolve = ipc.resolveToolResult.bind(ipc)
        resolving = spyOn(ipc, "resolveToolResult").mockImplementation(request => {
          if (request.callId === "cancelled") ipc.cancelToolCall("cancelled")
          resolve(request)
          if (request.callId === "cancelled") void Promise.resolve().then(() => {}).then(lose)
        })
      }
      if (refused) for (let i = 0; i < 2; i++)
        await expect(h.send(history("x".repeat(50_000)))).rejects.toMatchObject({ data: { reason: "replay-protected-content-too-large" } })
      const { parts } = await deadline(h.send(history("task")), 4000)
      expect(parts.some(part => part.type === "error")).toBe(false)
      expect(h.prompts).toHaveLength(2)
      expect(h.prompts[1].sessionId).not.toBe(sessionId)
      const [{ text }, ...images] = h.prompts[1].prompt
      for (const id of ["first", "last"]) expect(text.split(`${id} TEXT`)).toHaveLength(2)
      expect(text).not.toContain("cancelled TEXT")
      expect(text).toContain("Tool execution was cancelled")
      expect(images.map((block: any) => atob(block.data))).toEqual(["first", "last"])
      expect((await h.send(history("task"))).body).toBe("[late tool result]")
      const next = await h.send([...history("task"), user("next")], { headers: { "x-session-reset": "true" } })
      expect(next.body).toContain("first TEXT")
      expect(next.body).not.toContain("cancelled TEXT")
    } finally { resolving?.mockRestore(); await h.dispose() }
  })
