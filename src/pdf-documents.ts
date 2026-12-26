import { createHash } from "node:crypto"
import type { SharedV3Warning } from "@ai-sdk/provider"
import type { ContentBlock } from "./acp-client"
import { KiroACPError } from "./acp-errors"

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
  /** Base64 characters in a session that the PDFs have to share, because the conversation cannot leave it. */
  held?: number
  /** Why Kiro refused the file with this hash before; an empty hash asks about the model. */
  refusal?(hash: string): string | undefined
}

export interface PdfSelection {
  /** The text that stands for each part, whether its PDF is attached or refused. */
  texts: ReadonlyMap<object, string>
  /** The accepted PDFs, each once. */
  documents: ContentBlock[]
  /** The document names of the accepted PDFs by hash. */
  names: ReadonlyMap<string, string>
  /** One for each refused part. */
  warnings: SharedV3Warning[]
  /** Estimated room of the accepted PDFs, in characters of a replay. */
  replayChars: number
}

const MAX_DOCUMENTS = 5
const MAX_DOCUMENT_BYTES = 4_500_000
/** Base64 needs a third more than the bytes; the rest is room for line breaks. */
const MAX_ENCODED_CHARS = MAX_DOCUMENT_BYTES * 1.5
/** Kiro drops all documents when a request gets larger, so this bounds a prompt and also what its session holds. */
const MAX_BASE64_CHARS = 26_000_000
const MAX_NAME_CHARS = 120
const UNKNOWN_PAGES = 10
/** Models that get nothing of a PDF and do not say so. */
const BLIND_MODELS = new Set(["deepseek-3.2", "minimax-m2.1", "glm-5", "qwen3-coder-next"])

const blindReason = (modelId: string) => `the model ${modelId} cannot read PDFs`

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
  const name = baseName(part).replace(/[\p{C}\p{Zl}\p{Zp}<>]/gu, "").replace(/"/g, "'").trim()
  return [...name].slice(0, MAX_NAME_CHARS).join("") || "document.pdf"
}

// Kiro replaces other characters itself and keeps only the newest document of a name.
function documentName(part: PdfPart, hash: string): string {
  const stem = baseName(part).replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-/, "").slice(0, 60).replace(/-$/, "")
  return `${stem || "document"}-${hash.slice(0, 16)}`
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

const TOO_LARGE = "it is larger than 4.5 MB"

/** The bytes of a PDF, or the reason why there are none. */
function readPdf({ data, url }: PdfPart): Buffer | string {
  const source = data ?? url
  let bytes: Buffer
  if (source instanceof Uint8Array) bytes = Buffer.from(source.buffer, source.byteOffset, source.byteLength)
  else {
    const text = String(source), scheme = /^(?:data:[^,]*;base64,|[a-z][a-z0-9+.-]{0,30}:)/i.exec(text)?.[0] ?? ""
    if (scheme.endsWith(":") && !/^data:/i.test(scheme)) return "only a link was given, not the file itself"
    const encoded = scheme.endsWith(",") ? text.slice(scheme.length) : text
    if (encoded.length > MAX_ENCODED_CHARS) return TOO_LARGE
    if (/[^\w+/=\s-]/.test(encoded)) return "its data is not valid base64"
    bytes = Buffer.from(encoded, "base64")
  }
  if (bytes.toString("latin1", 0, 4) !== "%PDF") return "the file is not a PDF"
  return bytes.length > MAX_DOCUMENT_BYTES ? TOO_LARGE : bytes
}

function hashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex")
}

function estimateReplayChars(bytes: Buffer, modelId: string): number {
  const pages = bytes.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g)?.length ?? UNKNOWN_PAGES
  return pages * (modelId.startsWith("claude-") ? 1_600 : 4_500) * 4
}

function pdfWarning(details: string): SharedV3Warning {
  return { type: "unsupported", feature: "PDF input", details }
}

/**
 * Decide once per send which PDFs go along; the others become a text for the model and a warning for the caller.
 * Older ones that a new session gets again come last, and one that no longer fits is only named.
 */
export function selectPdfs(
  parts: PdfPart[], { modelId, engine, supported, images, held = 0, refusal }: PdfTarget, again: PdfPart[] = []
): PdfSelection {
  const texts = new Map<object, string>(), names = new Map<string, string>()
  const documents: ContentBlock[] = [], warnings: SharedV3Warning[] = []
  const blocked = !supported
    ? `${engine === "v2" ? "Kiro v2" : "this Kiro engine"} does not support PDFs`
    : BLIND_MODELS.has(modelId) ? blindReason(modelId) : refusal?.("")
  let chars = parts.length + again.length > 0 ? images.reduce((sum, { data }) => sum + base64Length(data), held) : 0
  let replayChars = 0
  const attach = (part: PdfPart, bytes: Buffer): string | undefined => {
    const hash = hashOf(bytes)
    let name = names.get(hash)
    if (!name) {
      const refused = refusal?.(hash)
      if (refused) return refused
      const size = base64Length(bytes)
      const full = documents.length >= MAX_DOCUMENTS ? `a message can carry at most ${MAX_DOCUMENTS} PDFs`
        : chars + size <= MAX_BASE64_CHARS ? undefined
        : held > 0 ? "this conversation has no room for more PDFs" : "the PDFs and images of this message are too large together"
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
    warnings.push(pdfWarning(`The PDF "${shownName(part)}" was not sent to the model: ${reason}.`))
  }
  return { texts, documents, names, warnings, replayChars }
}

/** What a logical turn sent and what Kiro refused of it; tool results and recoveries keep the same one. */
export interface PdfTurn {
  sessionId?: string
  modelId?: string
  /** The PDFs this turn sent to its session: document names by hash. */
  sent: Map<string, string>
  /** The session held PDFs or images before this turn. */
  earlier?: boolean
  /** Those of them that Kiro has not answered to yet. */
  unproven: Set<string>
  /** Rejections since Kiro last gave output. */
  rejections: number
  /** The last prompt repeated a rejected one without any PDF, so nothing more can be left out. */
  final?: boolean
  refused: Map<string, string>
  /** Refusals to remember for later turns once a replay without the files has worked. */
  candidates: Map<string, string>
  /** What a replay says about PDFs of earlier messages, until Kiro gives output. */
  note?: { text: string; warning: SharedV3Warning }
  rejection?: unknown
  /** What Kiro reported so far for the prompts of this turn. */
  credits?: number
}

/** Base64 characters that a session was sent, as Kiro keeps every copy. */
export interface SessionMedia {
  pdfChars: number
  imageChars: number
  /** Counted from what Kiro replayed, so it may be incomplete. */
  loaded: boolean
}

export const RECOVERY_EXHAUSTED = "session-recovery-exhausted"
const MAX_REJECTIONS = 5
const MAX_MARKS = 1_000
/** Refused files, and with an empty hash refused models, that need no further try. */
const marks = new WeakMap<object, Map<string, string>>()

export function newPdfTurn(): PdfTurn {
  return { sent: new Map(), unproven: new Set(), rejections: 0, refused: new Map(), candidates: new Map() }
}

/** Find the PDFs among older ones, the newest first, that this turn sent and the given ones do not cover. */
export function sentPdfs(turn: PdfTurn, given: PdfPart[], older: PdfPart[]): PdfPart[] {
  const missing = new Set(turn.sent.keys())
  const covers = (part: PdfPart): boolean => {
    if (missing.size === 0) return false
    const bytes = readPdf(part)
    return typeof bytes !== "string" && missing.delete(hashOf(bytes))
  }
  given.forEach(covers)
  return older.filter(covers)
}

export function pdfRefusal(owner: object, modelId: string, turn: PdfTurn): (hash: string) => string | undefined {
  return hash => {
    const key = `${modelId}\0${hash}`
    return turn.refused.get(hash) ?? turn.refused.get(key) ?? marks.get(owner)?.get(key) ??
      (hash && turn.rejections >= MAX_REJECTIONS ? "Kiro rejected several PDFs of this message" : undefined)
  }
}

/** Output shows that the replay worked without the files it left out, and the turn goes on as before. */
export function notePdfAnswer(owner: object, turn: PdfTurn): void {
  turn.unproven.clear()
  Object.assign(turn, { rejections: 0, final: false, note: undefined })
  if (turn.candidates.size === 0) return
  const known = marks.get(owner) ?? new Map<string, string>()
  marks.set(owner, known)
  for (const [key, reason] of turn.candidates) known.set(key, reason)
  turn.candidates.clear()
  while (known.size > MAX_MARKS) known.delete(known.keys().next().value!)
}

interface Rejection { reason: string; name?: string; cause?: "pages" | "model" | "type" | "malformed" }

// The document name is ours, so it can be shown; the rest of the message may repeat the file.
const REJECTED_NAME = /^(?:Document |Unsupported file type: )?['"]([A-Za-z0-9-]{1,60}-[0-9a-f]{16})(?:\.pdf)?['"]/

function readRejection(error: unknown): Rejection | undefined {
  if (!(error instanceof KiroACPError) || error.code !== -32000) return
  const { message } = error, type = (error.data as { errorType?: unknown } | undefined)?.errorType
  if (type === "BedrockValidationError")
    return /^Improperly formed request\.(?: \(Request ID: [^)]*\))?$/.test(message)
      ? { reason: "Kiro could not read it; the file may be damaged", cause: "malformed" } : undefined
  if (type !== "DocumentValidationError" && !(type === "ImageValidationError" && /pdf/i.test(message))) return
  const name = REJECTED_NAME.exec(message)?.[1]
  if (/does not support document/i.test(message)) return { reason: "", cause: "model", name }
  if (/^Unsupported file type/i.test(message)) return { reason: "", cause: "type", name }
  if (/page limit|PDF pages/i.test(message)) return { reason: "it has too many pages", cause: "pages", name }
  if (/exceeds maximum size/i.test(message)) return { reason: "Kiro says that it is too large", name }
  if (/^Password protected/i.test(message)) return { reason: "it is protected with a password", name }
  if (/^Too many documents/i.test(message)) return { reason: "too many PDFs were sent together", name }
  if (/valid pdf file/i.test(message)) return { reason: "Kiro says that it is damaged or not a PDF", name }
  return { reason: "Kiro rejected it", name }
}

/** Choose the next step after an error about a PDF; false when the error is about something else. */
export function rejectPdfs(turn: PdfTurn, error: unknown, media: SessionMedia | undefined): boolean {
  // Every stream of a turn sees the error of its one prompt.
  if (turn.rejection === error) return true
  const found = readRejection(error)
  if (!found || turn.sent.size === 0 && !media?.pdfChars) return false
  turn.rejection = error
  turn.rejections++
  const { sent, unproven, earlier, modelId = "" } = turn
  const named = found.name === undefined ? undefined : [...sent].find(([, name]) => name === found.name)?.[0]
  // A new session has no earlier files, so the same ones are tried again only once.
  if (found.cause === "pages" && !found.name && sent.size > 0 && earlier) return true
  const byModel = found.cause === "model" || found.cause === "type"
  // Without earlier files, an unknown name can only be one of these.
  const older = found.name !== undefined && named === undefined && (earlier || !!media?.loaded)
  const files = named !== undefined && !byModel ? [named] : older && !byModel ? []
    : [...!byModel && unproven.size > 0 ? unproven : sent.keys()]
  const certain = sent.size === 1 && !earlier && !media?.loaded && !media?.imageChars
  // The next request to "auto" can go to another model.
  const lasting = modelId === "auto" ? [] : found.cause === "model" ? [""] : named !== undefined ? [named] : certain ? files : []
  const cause = byModel ? blindReason(modelId) : found.reason
  const reason = lasting.length > 0 && !byModel ? `${cause}; sending the same file again will not help` : cause
  // Another model that takes over the turn may read what this one cannot.
  for (const hash of byModel ? [...files, ...lasting] : files) turn.refused.set(byModel ? `${modelId}\0${hash}` : hash, reason)
  for (const hash of lasting) turn.candidates.set(`${modelId}\0${hash}`, reason)
  if (files.length > 0 && !older) return true
  const subject = found.name ? `The earlier PDF "${found.name}"` : "An earlier PDF"
  turn.note = found.cause === "malformed"
    ? { text: "Kiro refused the conversation with its earlier PDFs. Attach or open them again if they are needed.",
        warning: pdfWarning("Kiro refused the conversation with its earlier PDFs.") }
    : { text: `${subject} in this conversation can no longer be read (${cause}). Attach or open it again if it is needed.`,
        warning: pdfWarning(`${subject} in this conversation can no longer be read: ${cause}.`) }
  return true
}

/** Whether a prompt with these files needs a new session; one that never held a PDF is left alone. */
export function exceedsSession(
  media: SessionMedia | undefined, { documents }: PdfSelection, images: Array<{ data?: unknown }>
): boolean {
  if (!media || documents.length === 0 && (images.length === 0 || media.pdfChars === 0)) return false
  const held = media.pdfChars + media.imageChars
  const added = [...documents.map(({ resource }) => ({ data: resource!.blob })), ...images]
  return held > 0 && added.reduce((sum, { data }) => sum + base64Length(data), held) > MAX_BASE64_CHARS
}

/** Kiro cannot take the whole request, which no other choice of PDFs of this turn would change. */
export function isRequestTooLarge(turn: PdfTurn, error: unknown, media: SessionMedia | undefined): boolean {
  return isKiroReply(error) && (turn.sent.size > 0 || !!media?.pdfChars) &&
    /input is too long|CONTENT_LENGTH_EXCEEDS|(?:request|payload)(?: body| entity)? (?:is )?too large/i.test(error.message)
}

/** Whether Kiro itself answered with this error; the SDK's own errors have no RPC code. */
export function isKiroReply(error: unknown): error is KiroACPError {
  return error instanceof KiroACPError && error.code !== undefined && error.code !== -1
}

/** Kiro's text can repeat the file, so errors about PDFs use only our own. */
export function pdfError(error: KiroACPError, kind: "refused" | "last" | "too-large"): KiroACPError {
  const last = kind === "last", errorType = (error.data as { errorType?: unknown } | undefined)?.errorType
  // Hosts know the start of this message and compact the conversation themselves.
  const message = kind === "too-large" ? "Input is too long for the selected model: this conversation with its PDFs " +
      "does not fit into one request. Compact it or start a new session."
    : !last ? "Kiro refused a PDF of this conversation. Send the message again. If it fails again, remove the message " +
      "with the PDF or start a new session."
    : `Session recovery limit exceeded: ${readRejection(error) ? "Kiro rejected the request again without its PDFs"
      : "Kiro could not answer without the PDFs either. Send the message again."}`
  return new KiroACPError(message, error.code, {
    ...(typeof errorType === "string" ? { errorType } : {}), ...(last ? { reason: RECOVERY_EXHAUSTED } : {}) })
}
