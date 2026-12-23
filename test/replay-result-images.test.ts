import { expect, test } from "bun:test"
import { heldTurnV2 } from "./held-turn-v2-fixture"
import { lostTurnFixture } from "./v3-lost-turn-fixture"

const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }
const mediaText = "Attached media from tool result:"

async function lostTurn(engine: string): Promise<any> {
  if (engine === "v2") return heldTurnV2("Look at the image")
  const h = await lostTurnFixture()
  h.processes[0]!.exit(1)
  await h.held()
  await new Promise(resolve => setTimeout(resolve, 10))
  return h
}

for (const engine of ["v2", "v3"]) for (const shape of ["inside the result", "in a following message"])
  test(`${engine}: replaying a lost turn attaches the image ${shape} once`, async () => {
    const h = await lostTurn(engine)
    try {
      if (shape === "inside the result")
        h.history.at(-1).content[0].output = { type: "content", value: [
          { type: "text", text: "HOST_RESULT" },
          { type: "image-data", data: image.data, mediaType: image.mimeType },
          { type: "image-url", url: "https://example.invalid/a.png" },
        ] }
      else h.history.push({ role: "user", content: [
        { type: "text", text: mediaText }, { type: "file", mediaType: image.mimeType, data: image.data }] })
      for await (const _ of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) {}
      const blocks = h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt").at(-1).params.prompt
      expect(blocks[0].text).toContain("HOST_RESULT")
      expect(blocks.slice(1)).toEqual([image])
    } finally { await h.dispose() }
  })

test("a message sent after the result does not remove its image", async () => {
  const h = await lostTurn("v3")
  try {
    h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: image.data, mediaType: image.mimeType }] }
    h.history.push({ role: "user", content: [{ type: "text", text: "also this" }] })
    for await (const _ of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) {}
    const blocks = h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt").at(-1).params.prompt
    expect(blocks[0].text).toEndWith("also this")
    expect(blocks.slice(1)).toEqual([image])
  } finally { await h.dispose() }
})

test("v3: a replacement that fails after some text passes the image on", async () => {
  const h = await lostTurn("v3")
  try {
    h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: image.data, mediaType: image.mimeType }] }
    let failed = false
    h.handle((m: any, p: any) => {
      if (m.method !== "session/prompt" || failed) return
      failed = true
      const { sessionId } = m.params
      p.notify("session/update", { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "partial" } } })
      p.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: {
        sessionId, toolCall: { toolCallId: "foreign", title: "foreign" }, options: [{ optionId: "once", name: "Once", kind: "allow_once" }] } }) + "\n")
      return true
    })
    for await (const _ of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) {}
    const sent = h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt").slice(-2)
    expect(sent[1].params.sessionId).not.toBe(sent[0].params.sessionId)
    expect(sent[1].params.prompt[0].text).toContain("Assistant: partial")
    expect(sent.map((m: any) => m.params.prompt.slice(1))).toEqual([[image], [image]])
  } finally { await h.dispose() }
})

test("images of results that were already answered are not attached again", async () => {
  const h = await lostTurn("v3")
  try {
    h.history.at(-1).content[0].output = { type: "content", value: [{ type: "image-data", data: image.data, mediaType: image.mimeType }] }
    h.history.push(
      { role: "assistant", content: [{ type: "text", text: "I saw it" }] }, { role: "user", content: [{ type: "text", text: "next" }] })
    for await (const _ of (await h.model.doStream({ tools: h.tools, headers: h.headers, prompt: h.history })).stream) {}
    const blocks = h.processes.flatMap((p: any) => p.messages).filter((m: any) => m.method === "session/prompt").at(-1).params.prompt
    expect(blocks).toHaveLength(1)
  } finally { await h.dispose() }
})
