import { expect, test } from "bun:test"
import { calls, heldCallsFixture, PNG, results, user } from "./held-calls-fixture"

const secret = Buffer.from(`file content ${crypto.randomUUID()}`).toString("base64")
const csv = { type: "file-data", data: secret, mediaType: "text/csv", filename: "r.csv" }
const link = { type: "file-url", url: "https://example.invalid/r.zip" }
const id = { type: "file-id", fileId: "file-1" }
const content = (...value: any[]) => ({ type: "content", value })
const cases: Array<[string, any[], string]> = [
  ["a file", [csv], "[File: text/csv]"],
  ["a file of the older media type", [{ type: "media", data: secret, mediaType: "audio/wav" }], "[File: audio/wav]"],
  ["a link that holds the file", [{ type: "file-url", url: `data:application/zip;base64,${secret}` }], "[File: application/zip]"],
  ["a link that holds an image", [{ type: "file-url", url: `DATA:image/png;base64,${secret}` }], "[Image: image/png]"],
  ["a link that names no type", [{ type: "file-url", url: `data:;base64,${secret}` }], "[File]"],
  ["a link with file data in the place of the type", [{ type: "file-url", url: `data:${secret}` }], "[File]"],
  ["a link with file data that looks like a type", [{ type: "file-url", url: `data:AAAA/${secret}` }], "[File]"],
  ["two files", [csv, { ...csv, mediaType: "application/zip" }], "[File: text/csv]\n[File: application/zip]"],
  ["a file beside links", [csv, link, id], JSON.stringify(content({ type: "text", text: "[File: text/csv]" }, link, id))],
  ["only links", [link, id], '{"type":"content","value":[{"type":"file-url","url":"https://example.invalid/r.zip"},{"type":"file-id","fileId":"file-1"}]}'],
  ["nothing", [], '{"type":"content","value":[]}'],
]

for (const engine of ["v2", "v3"] as const) {
  for (const [name, value, text] of cases) test(`${engine}: a result with ${name} reaches the model without file data`, async () => {
    const h = await heldCallsFixture(engine, ["call"])
    try {
      await h.send([user("task")])
      const history = [user("task"), calls("call"), results({ call: content(...value) })]
      const resumed = h.send(history), response = await h.responses.get("call")
      h.settle()
      await resumed
      expect(response).toEqual({ status: "success", result: text })
      expect(h.prompts).toHaveLength(1)
      const { body } = await h.send([...history, { role: "assistant", content: [{ type: "text", text: "done" }] }, user("again")],
        { headers: { "x-session-reset": "true" } })
      expect(body).toContain("Earlier tool call: echo")
      expect(JSON.stringify(h.prompts)).not.toContain(secret)
    } finally { await h.dispose() }
  })

  test(`${engine}: a result with only an image still goes through the follow-up`, async () => {
    const h = await heldCallsFixture(engine, ["call"])
    try {
      await h.send([user("task")])
      await h.send([user("task"), calls("call"), results({ call: content(PNG) })])
      expect(await h.responses.get("call")).toEqual({ status: "success", result: "(no text output)" })
      const [text, ...images] = h.prompts[1].prompt
      expect(text.text).toContain('<tool_result tool="echo">\n(no text output)\n</tool_result>\nThe images follow. ')
      expect(images).toEqual([{ type: "image", data: PNG.data, mimeType: PNG.mediaType }])
    } finally { await h.dispose() }
  })

  test(`${engine}: a file result with an image in the following message shows no file data`, async () => {
    const h = await heldCallsFixture(engine, ["call"])
    try {
      await h.send([user("task")])
      await h.send([user("task"), calls("call"), results({ call: content(csv) }), { role: "user", content: [
        { type: "text", text: "Attached media from tool result:" }, { type: "file", mediaType: "image/png", data: PNG.data }] }])
      expect(await h.responses.get("call")).toEqual({ status: "success", result: "[File: text/csv]" })
      expect(h.prompts[1].prompt[0].text).toContain("\n[File: text/csv]\n</tool_result>")
      expect(JSON.stringify(h.prompts)).not.toContain(secret)
    } finally { await h.dispose() }
  })
}

for (const lost of [false, true]) test(`v3: a file result that comes after its turn ended shows no file data, new session=${lost}`, async () => {
  const h = await heldCallsFixture("v3", ["call"])
  try {
    await h.send([user("task")])
    if (lost) h.processes[0]!.exit(1)
    else h.settle()
    await Bun.sleep(10)
    await h.send([user("task"), calls("call"), results({ call: content(csv) })])
    expect(h.prompts).toHaveLength(2)
    expect(h.prompts[1].prompt).toHaveLength(1)
    expect(h.prompts[1].prompt[0].text).toContain("[File: text/csv]")
    expect(JSON.stringify(h.prompts)).not.toContain(secret)
  } finally { await h.dispose() }
})
