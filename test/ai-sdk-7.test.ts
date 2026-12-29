import { afterAll, beforeAll, expect, test } from "bun:test"
import { generateText, isStepCount, jsonSchema, streamText, tool } from "ai-sdk-7"
import { heldCallsFixture } from "./held-calls-fixture"
import { acceptDocuments, type FakeACPProcess } from "./v3-fixtures"

let refuseDocuments: () => void
beforeAll(() => { refuseDocuments = acceptDocuments() })
afterAll(() => refuseDocuments())

const engines = ["v2", "v3"] as const
const headers = { "x-session-affinity": "conversation", "x-opencode-session-id": "host" }
const image = Buffer.from("image"), pdf = Buffer.from("%PDF-1.7\n1 0 obj<</Type/Page>>endobj")
const say = (text: string) => (message: any, process: FakeACPProcess) => {
  process.notify("session/update", { sessionId: message.params.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } })
  process.reply(message.id, { stopReason: "end_turn" })
}
const sent = (prompt: any) => prompt.prompt.map((block: any) => block.type === "resource" ? block.resource.blob : block.data).filter(Boolean)

for (const engine of engines) test(`${engine}: AI SDK 7 streams text and sends attached files`, async () => {
  const h = await heldCallsFixture(engine, [], { requests: false })
  try {
    h.handle((message, process) => {
      if (message.method !== "session/prompt") return
      h.prompts.push(message.params); say("hello")(message, process); return true
    })
    const result = streamText({ model: h.model, headers, messages: [{ role: "user", content: [
      { type: "text", text: "look" },
      { type: "file", data: image, mediaType: "image/png" },
      ...(engine === "v3" ? [{ type: "file" as const, data: pdf, mediaType: "application/pdf", filename: "a.pdf" }] : []),
    ] }] })
    expect(await result.text).toBe("hello")
    expect(sent(h.prompts[0])).toEqual([image, ...(engine === "v3" ? [pdf] : [])].map(file => file.toString("base64")))
  } finally { await h.dispose() }
})

for (const engine of engines) for (const [name, file, mediaType] of [["an image", image, "image/png"], ["a PDF", pdf, "application/pdf"]] as const) {
  if (engine === "v2" && name === "a PDF") continue
  test(`${engine}: AI SDK 7 runs a tool and sends ${name} from its result`, async () => {
    const h = await heldCallsFixture(engine, ["held"])
    try {
      h.next(say("done"))
      const result = await generateText({ model: h.model, headers, prompt: "go", stopWhen: isStepCount(3), tools: { echo: tool({
        inputSchema: jsonSchema<Record<string, never>>({ type: "object" }),
        execute: async () => "ran",
        toModelOutput: () => ({ type: "content", value: [{ type: "file", mediaType, filename: "file", data: { type: "data", data: file.toString("base64") } }] }),
      }) } })
      expect(result.text).toBe("done")
      expect(result.steps.flatMap(step => step.toolResults.map(call => call.output))).toEqual(["ran"])
      expect(h.prompts).toHaveLength(2)
      expect(sent(h.prompts[1])).toEqual([file.toString("base64")])
    } finally { await h.dispose() }
  })
}
