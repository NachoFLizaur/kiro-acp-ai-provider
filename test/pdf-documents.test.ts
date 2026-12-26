import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { boundMissed } from "../src/replay-budget"
import { isPdf, isPdfLink, selectPdfs, unavailablePdf } from "../src/pdf-documents"

const pdf = (content = "content", size = 0): Buffer => Buffer.concat([Buffer.from(`%PDF-1.7\n${content}\n`), Buffer.alloc(size)])
const part = (data: unknown, filename?: string) => ({ type: "file", mediaType: "application/pdf", data, filename })
const select = (parts: any[], target: Partial<Parameters<typeof selectPdfs>[1]> = {}) =>
  selectPdfs(parts, { modelId: "claude-haiku-5.5", engine: "v3", supported: true, images: [], ...target })
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex").slice(0, 16)
const names = (selection: ReturnType<typeof select>) => selection.documents.map(({ resource }) => resource!.uri)

test("PDFs are recognised by their media type or by the type of their data URL", () => {
  for (const mediaType of ["application/pdf", "Application/PDF", "application/pdf; charset=binary"]) expect(isPdf({ mediaType })).toBe(true)
  for (const url of ["data:application/pdf;base64,JVBERg==", "DATA:Application/PDF;name=a.pdf;base64,JVBERg=="]) expect(isPdf({ url })).toBe(true)
  for (const other of [{ mediaType: "text/plain" }, { mediaType: "image/png" }, { url: "https://example.invalid/a.pdf" }, { url: "data:text/csv;base64,YQ==" }, {}])
    expect(isPdf(other)).toBe(false)
})

test("a link to a PDF is known by its path and gives the name", () => {
  for (const url of ["https://example.invalid/a/b.pdf", "HTTP://example.invalid/b.PDF?x=1", "https://example.invalid/b.pdf#page=2"]) {
    expect(isPdfLink({ url })).toBe(true)
    expect(unavailablePdf({ url })).toMatch(/"b\.pdf"/i)
  }
  for (const url of ["https://example.invalid/b.zip?x=.pdf", "data:application/pdf;base64,JVBERg==", "https://example.pdf", undefined]) expect(isPdfLink({ url })).toBe(false)
  expect(unavailablePdf({ url: "https://example.invalid" })).toContain('"document.pdf"')
  expect(unavailablePdf(part(new URL("https://example.invalid/b.pdf")))).toContain('"b.pdf"')
})

test("every form of the data gives the same document", () => {
  const bytes = pdf("ÿ>?"), base64 = bytes.toString("base64"), uri = `attachment:///a-${hash(bytes)}.pdf`
  const padded = new Uint8Array(bytes.length + 6)
  padded.set(bytes, 3)
  for (const data of [bytes, new Uint8Array(bytes), padded.subarray(3, bytes.length + 3), base64, bytes.toString("base64url"), base64.replace(/(.{10})/g, "$1\r\n"),
    `data:application/pdf;base64,${base64}`, new URL(`data:application/pdf;name=x;base64,${base64}`)]) {
    const only = part(data, "a.pdf"), selection = select([only])
    expect(selection.documents).toEqual([{ type: "resource", resource: { uri, mimeType: "application/pdf", blob: base64 } }])
    expect(selection.texts.get(only)).toBe(`PDF "a.pdf" is attached as document "a-${hash(bytes)}".`)
    expect(selection.warnings).toEqual([])
  }
  expect(select([{ type: "file-url", url: `data:application/pdf;base64,${base64}` }]).documents[0]!.resource!.blob).toBe(base64)
})

test("document names keep only letters, digits and single hyphens", () => {
  const bytes = pdf(), end = `-${hash(bytes)}.pdf`
  for (const [filename, stem] of [
    ["Invoice Büro.pdf", "Invoice-B-ro"], ["résumé (final) -- v2.PDF", "r-sum-final-v2"], ["日本語.pdf", "document"], [undefined, "document"], [".pdf", "document"],
    ["-_.a%20b._-.pdf", "a-20b"], ["C:\\files\\report.pdf", "report"], ["../../etc/plain", "plain"],
    [`${"a".repeat(59)}  b.pdf`, "a".repeat(59)], [`${"b".repeat(200)}.pdf`, "b".repeat(60)],
  ] as const) expect(names(select([part(bytes, filename)]))).toEqual([`attachment:///${stem}${end}`])
})

test("file names in texts are short, on one line and cannot close the quotes", () => {
  const text = (filename?: string) => unavailablePdf(part("", filename))
  expect(text("dir/a \"b\"\r\n\u2028\u202e\u0000c.pdf")).toBe("[PDF \"a 'b'c.pdf\": no longer attached; open or attach it again to read it]")
  expect(text("a <b> <<c>>.pdf")).toStartWith('[PDF "a b c.pdf": ')
  expect(text()).toStartWith('[PDF "document.pdf": ')
  expect(text("\n")).toStartWith('[PDF "document.pdf": ')
  expect(text("😀".repeat(500)).match(/"(.*)"/)![1]).toBe("😀".repeat(120))
})

test("equal bytes are sent once, equal names stay apart", () => {
  const first = part(pdf("one"), "a.pdf"), again = part(pdf("one").toString("base64"), "copy.pdf"), other = part(pdf("two"), "a.pdf")
  const selection = select([first, again, other, first])
  expect(names(selection)).toEqual([`attachment:///a-${hash(pdf("one"))}.pdf`, `attachment:///a-${hash(pdf("two"))}.pdf`])
  expect(selection.texts.get(again)).toBe(`PDF "copy.pdf" is attached as document "a-${hash(pdf("one"))}".`)
  expect(selection.warnings).toEqual([])
})

const refused: Array<[string, any, Partial<Parameters<typeof selectPdfs>[1]>, string]> = [
  ["on v2", part(pdf(), "x.pdf"), { engine: "v2", supported: false }, "Kiro v2 does not support PDFs"],
  ["without document support", part(pdf(), "x.pdf"), { supported: false }, "this Kiro engine does not support PDFs"],
  ...["deepseek-3.2", "minimax-m2.1", "glm-5", "qwen3-coder-next"].map((modelId): any =>
    [`for ${modelId}`, part(pdf(), "x.pdf"), { modelId }, `the model ${modelId} cannot read PDFs`]),
  ["given as a link", part(new URL("https://example.invalid/x.pdf"), "x.pdf"), {}, "only a link was given, not the file itself"],
  ["given as a link in a string", part("https://example.invalid/x.pdf", "x.pdf"), {}, "only a link was given, not the file itself"],
  ["that is not base64", part("JVBE*", "x.pdf"), {}, "its data is not valid base64"],
  ["in a data URL without base64", part("data:application/pdf,%25PDF-1.7", "x.pdf"), {}, "its data is not valid base64"],
  ["that is empty", part(new Uint8Array(), "x.pdf"), {}, "the file is not a PDF"],
  ["with other content", part(Buffer.from(" %PDF-1.7"), "x.pdf"), {}, "the file is not a PDF"],
  ["that is too large", part(pdf("", 4_500_000), "x.pdf"), {}, "it is larger than 4.5 MB"],
]
for (const [name, only, target, reason] of refused) test(`a PDF ${name} becomes a note and one warning`, () => {
  const selection = select([only], target)
  expect(selection.documents).toEqual([])
  expect(selection.replayChars).toBe(0)
  expect(selection.texts.get(only)).toBe(`The PDF "x.pdf" was not delivered to you: ${reason}. Tell the user that you can't read it, and why.`)
  expect(selection.warnings).toEqual([{ type: "unsupported", feature: "PDF input", details: `The PDF "x.pdf" was not sent to the model: ${reason}.` }])
})

test("the encoded length is compared with the limit before anything is decoded", () => {
  const largest = Buffer.concat([pdf(), Buffer.alloc(4_500_000 - pdf().length)]).toString("base64"), lines = largest.replace(/(.{64})/g, "$1\r\n")
  for (const data of [lines, `data:application/pdf;name=a.pdf;base64,${lines}`]) expect(select([part(data)]).documents).toHaveLength(1)
  const decode = spyOn(Buffer, "from")
  try {
    const only = part("A".repeat(7_000_000))
    expect(select([only]).texts.get(only)).toContain("it is larger than 4.5 MB")
    expect(decode).not.toHaveBeenCalled()
  } finally { decode.mockRestore() }
})

test("the largest file passes, five fit into a prompt and copies do not count", () => {
  const largest = pdf()
  expect(select([part(Buffer.concat([largest, Buffer.alloc(4_500_000 - largest.length)]))]).documents).toHaveLength(1)
  const parts = [1, 2, 3, 3, 4, 5, 6].map(id => part(pdf(String(id)), `${id}.pdf`)), selection = select(parts)
  expect(selection.documents).toHaveLength(5)
  expect(selection.warnings).toHaveLength(1)
  expect(selection.texts.get(parts.at(-1)!)).toContain('"6.pdf" was not delivered to you: a message can carry at most 5 PDFs.')
})

test("PDFs and images share the room of a prompt, and only PDFs are held back", () => {
  const large = (id: number) => part(pdf(String(id), 4_400_000), `${id}.pdf`), small = part(pdf("small"), "small.pdf")
  const reason = "the PDFs and images of this message are too large together"
  const five = select([1, 2, 3, 4, 5].map(large))
  expect(five.documents).toHaveLength(4)
  expect(five.warnings.map(warning => (warning as any).details)).toEqual([`The PDF "5.pdf" was not sent to the model: ${reason}.`])
  for (const data of ["a".repeat(24_000_000), new Uint8Array(18_000_000)]) {
    const mixed = select([large(1), small], { images: [{ data }] })
    expect(names(mixed)).toEqual([`attachment:///small-${hash(pdf("small"))}.pdf`])
    expect(mixed.warnings).toHaveLength(1)
  }
})

test("the room for a replay follows the pages and the model", () => {
  const pages = part(pdf("/Type /Pages /Type /Page /Type/Page\n/Type\n/Page>>"))
  expect(select([pages]).replayChars).toBe(3 * 1600 * 4)
  expect(select([pages, part(pdf())], { modelId: "gpt-6-luna" }).replayChars).toBe((3 + 10) * 4500 * 4)
})

test("attached PDFs take room from missed messages", () => {
  const entries = [{ index: 0, end: 0, protected: false, parts: [{ head: "User:", body: " missed" }] }]
  expect(boundMissed(entries, "", { contextWindow: 10_000, documentChars: 30_000 })).toContain("User: missed")
  expect(boundMissed(entries, "x".repeat(9_000), { contextWindow: 10_000, documentChars: 30_000 })).toContain("User: missed")
  expect(boundMissed(entries, "x".repeat(10_000), { contextWindow: 10_000, documentChars: 30_000 })).toBeUndefined()
  // The count of pages comes from the file, so no number of them may push out everything else.
  for (const window of [{}, { contextWindow: 10_000 }]) expect(boundMissed(entries, "", { ...window, documentChars: 10_000_000 })).toContain("User: missed")
})
