import { createHash } from "node:crypto"
import type { SharedV3Warning } from "@ai-sdk/provider"
import type { ContentBlock } from "./acp-client"

/** A part of a host message or tool result; the part itself is the key of its document. */
export interface PdfPart {
  mediaType?: string
  data?: unknown
  url?: unknown
  filename?: string
}

/** What a prompt is sent to, and the images that go with it. */
export interface PdfTarget {
  modelId: string
  engine: "v2" | "v3"
  /** Whether the running Kiro takes documents. */
  supported: boolean
  images: Array<{ data?: unknown }>
}

export interface PdfSelection {
  /** The text that stands for each part, whether its PDF is attached or refused. */
  texts: ReadonlyMap<object, string>
  /** The accepted PDFs, each once. */
  documents: ContentBlock[]
  /** One for each refused part. */
  warnings: SharedV3Warning[]
  /** Estimated room of the accepted PDFs, in characters of a replay. */
  replayChars: number
}

const MAX_DOCUMENTS = 5
const MAX_DOCUMENT_BYTES = 4_500_000
const MAX_PROMPT_BASE64_CHARS = 26_000_000
const MAX_NAME_CHARS = 120
const UNKNOWN_PAGES = 10
/** Models that get nothing of a PDF and do not say so. */
const BLIND_MODELS = new Set(["deepseek-3.2", "minimax-m2.1", "glm-5", "qwen3-coder-next"])

/** Check only the declared type, as this runs several times per request. */
export function isPdf({ mediaType, url }: PdfPart): boolean {
  const type = mediaType ?? /^data:([^,]*)/i.exec(String(url))?.[1]
  return type?.split(";")[0].trim().toLowerCase() === "application/pdf"
}

export function isPdfLink({ url }: PdfPart): boolean {
  return /^https?:\/\/[^/?#]+\/[^?#]*\.pdf(?:[?#]|$)/i.test(String(url))
}

function baseName({ filename, data, url }: PdfPart): string {
  if (filename) return filename.split(/[\\/]/).at(-1)!
  const source = data ?? url
  return source instanceof Uint8Array ? "" : /^https?:\/\/[^?#]*\/([^/?#]+)/i.exec(String(source))?.[1] ?? ""
}

function shownName(part: PdfPart): string {
  const name = baseName(part).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/"/g, "'").trim()
  return [...name].slice(0, MAX_NAME_CHARS).join("") || "document.pdf"
}

// Kiro replaces other characters itself and keeps only the newest document of a name.
function documentName(part: PdfPart, hash: string): string {
  const stem = baseName(part).replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-/, "").slice(0, 60).replace(/-$/, "")
  return `${stem || "document"}-${hash.slice(0, 8)}`
}

/** The text for a PDF that the model does not get. */
export function refusedPdf(part: PdfPart, reason: string): string {
  return `The PDF "${shownName(part)}" was not delivered to you: ${reason}. Tell the user that you can't read it, and why.`
}

/** The text for a PDF of an earlier message. */
export function unavailablePdf(part: PdfPart): string {
  return `[PDF "${shownName(part)}": no longer attached; open or attach it again to read it]`
}

function base64Length(data: unknown): number {
  return data instanceof Uint8Array ? Math.ceil(data.length / 3) * 4 : String(data).length
}

/** The bytes of a PDF, or the reason why there are none. */
function readPdf({ data, url }: PdfPart): Buffer | string {
  const source = data ?? url
  let bytes: Buffer
  if (source instanceof Uint8Array) bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
  else {
    const text = String(source), scheme = /^(?:data:[^,]*;base64,|[a-z][a-z0-9+.-]{0,30}:)/i.exec(text)?.[0] ?? ""
    if (scheme.endsWith(":") && !/^data:/i.test(scheme)) return "only a link was given, not the file itself"
    const encoded = scheme.endsWith(",") ? text.slice(scheme.length) : text
    if (/[^\w+/=\s-]/.test(encoded)) return "its data is not valid base64"
    bytes = Buffer.from(encoded, "base64")
  }
  if (bytes.toString("latin1", 0, 4) !== "%PDF") return "the file is not a PDF"
  return bytes.length > MAX_DOCUMENT_BYTES ? "it is larger than 4.5 MB" : bytes
}

function estimateReplayChars(bytes: Buffer, modelId: string): number {
  const pages = bytes.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? UNKNOWN_PAGES
  return pages * (modelId.startsWith("claude-") ? 1_600 : 4_500) * 4
}

/**
 * Decide once per send which PDFs go along; the others become a text for the model and a warning for the caller.
 * Those that a new session needs again come last, and one that no longer fits is only named.
 */
export function selectPdfs(
  parts: PdfPart[], { modelId, engine, supported, images }: PdfTarget, again: PdfPart[] = []
): PdfSelection {
  const texts = new Map<object, string>(), names = new Map<string, string>()
  const documents: ContentBlock[] = [], warnings: SharedV3Warning[] = []
  const blocked = !supported
    ? `${engine === "v2" ? "Kiro v2" : "this Kiro engine"} does not support PDFs`
    : BLIND_MODELS.has(modelId) ? `the model ${modelId} cannot read PDFs` : undefined
  let chars = parts.length + again.length > 0 ? images.reduce((sum, { data }) => sum + base64Length(data), 0) : 0
  let replayChars = 0
  const attach = (part: PdfPart, bytes: Buffer): string | undefined => {
    const hash = createHash("sha256").update(bytes).digest("hex")
    let name = names.get(hash)
    if (!name) {
      const size = base64Length(bytes)
      const full = documents.length >= MAX_DOCUMENTS ? `a message can carry at most ${MAX_DOCUMENTS} PDFs`
        : chars + size > MAX_PROMPT_BASE64_CHARS ? "the PDFs and images of this message are too large together" : undefined
      if (full && !again.includes(part)) return full
      if (full) { texts.set(part, unavailablePdf(part)); return }
      name = documentName(part, hash)
      names.set(hash, name)
      documents.push({ type: "resource", resource: {
        uri: `attachment:///${name}.pdf`, mimeType: "application/pdf", blob: bytes.toString("base64") } })
      chars += size
      replayChars += estimateReplayChars(bytes, modelId)
    }
    texts.set(part, `PDF "${shownName(part)}" is attached as document "${name}".`)
  }
  for (const part of [...parts, ...again]) {
    if (texts.has(part)) continue
    const read = blocked ?? readPdf(part)
    const reason = typeof read === "string" ? read : attach(part, read)
    if (reason === undefined) continue
    texts.set(part, refusedPdf(part, reason))
    warnings.push({ type: "unsupported", feature: "PDF input",
      details: `The PDF "${shownName(part)}" was not sent to the model: ${reason}.` })
  }
  return { texts, documents, warnings, replayChars }
}
