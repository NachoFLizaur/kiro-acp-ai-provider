import { expect, spyOn, test } from "bun:test"
import { ACPClient } from "../src/acp-client"
import { loadPersistedSession } from "../src/session-storage"
import { affinity, assistant, echo, engines, sessionFixture, turn, user } from "./session-choice-fixture"

for (const engine of engines) {
  test(`${engine} resumes the explicit session for toolless calls and keeps it for later tools`, async () => {
    const h = sessionFixture(engine), ready = spyOn(ACPClient.prototype, "waitForSessionTools").mockResolvedValue(true)
    const provider = h.provider("explicit")
    try {
      for (const tools of [undefined, echo, undefined])
        expect((await turn(provider("model"), { tools, prompt: [user("Continue")] })).error).toBeUndefined()
      expect(h.prompts().map(m => m.params.sessionId)).toEqual(["explicit", "explicit", "explicit"])
      expect(h.log()).not.toContain("new")
    } finally { await provider.shutdown(); ready.mockRestore(); await h.dispose() }
  })

  for (const headers of [affinity("title"), { "x-parent-session-id": "parent" }])
    test(`${engine} keeps a toolless call with ${Object.keys(headers)[0]} off the explicit session`, async () => {
      const h = sessionFixture(engine), provider = h.provider("explicit")
      try {
        expect((await turn(provider("model"), { tools: undefined, headers, prompt: [user("Title")] })).error).toBeUndefined()
        expect(h.log()).not.toContain("load:explicit")
        expect(h.log()).not.toContain("prompt:explicit")
      } finally { await provider.shutdown(); await h.dispose() }
    })
}

const prompt = [user("Q1"), assistant("A1"), user("Q2")]
const wire = (h: ReturnType<typeof sessionFixture>) => h.messages()
  .filter(m => /^session\/(new|load|close|prompt)$/.test(m.method) && m.params._meta?.kiro?.modeId !== "kiro-acp-sdk-toolless")
  .filter(m => m.method === "session/new" || m.params.sessionId === "explicit")
  .map(m => m.method.slice(8) + (m.params.mcpServers?.length ? " with bridge" : ""))
const reloaded = ["load", "prompt", "close", "load with bridge"]

for (const headers of [undefined, affinity("chat")])
  test(`v3 closes a session resumed without a bridge before loading it with one, affinity=${!!headers}`, async () => {
    const h = sessionFixture("v3"), model = h.model({ sessionId: "explicit" })
    try {
      expect((await turn(model, { headers, tools: undefined, prompt: [user("Q1")] })).error).toBeUndefined()
      const next = await turn(model, { headers, prompt })
      expect(next.error).toBeUndefined()
      expect(next.body).toBe("Q2")
      expect((await turn(model, { headers, prompt: [...prompt, assistant("A2"), user("Q3")] })).error).toBeUndefined()
      expect(wire(h)).toEqual([...reloaded, "prompt", "prompt"])
      expect(h.client.sessionUsable("explicit", "tool")).toBe(true)
    } finally { await h.dispose() }
  })

for (const failure of ["close", "load"]) test(`v3 replaces the session with its history when that ${failure} fails`, async () => {
  const h = sessionFixture("v3"), model = h.model({ sessionId: "explicit" }), headers = affinity("chat")
  let closed = false
  h.handle((m, p) => {
    if (m.params?.sessionId !== "explicit") return
    if (m.method === "session/close") closed = true
    if (m.method !== `session/${failure}` || !closed) return
    p.error(m.id, -32603, "Internal error"); return true
  })
  try {
    await turn(model, { headers, tools: undefined, prompt: [user("Q1")] })
    const next = await turn(model, { headers, prompt })
    expect(next.error).toBeUndefined()
    expect(next.body).toContain("A1")
    expect(wire(h)).toEqual([...(failure === "close" ? reloaded.slice(0, 3) : [...reloaded, "close"]), "new with bridge"])
    expect(loadPersistedSession(h.cwd, "chat")?.kiroSessionId).toBe(h.prompts().at(-1).params.sessionId)
  } finally { await h.dispose() }
})
