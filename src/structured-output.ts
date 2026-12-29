import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart, SharedV3ProviderMetadata } from "@ai-sdk/provider"

/** The response format of a request that wants JSON. */
export type JsonFormat = Extract<NonNullable<LanguageModelV3CallOptions["responseFormat"]>, { type: "json" }>

/** The instruction for one prompt, as Kiro has no option for an output format. */
export function formatInstruction({ schema, name, description }: JsonFormat, tools: boolean): string {
  return [
    "<response_format>",
    "This applies only to your answer to this message, not to later messages.",
    `${tools ? "Use tools first if you need them. " : ""}Your final answer must be exactly one JSON value${
      schema ? ` that matches this JSON Schema:\n${JSON.stringify(schema)}` : "."}`,
    ...(name ? [`Name: ${name}`] : []),
    ...(description ? [`Description: ${description}`] : []),
    "Write only that JSON, with no text before or after it, and do not wrap it in a Markdown code fence; " +
      "Markdown inside JSON strings is fine. Leave out optional properties that you have no value for.",
    "</response_format>",
  ].join("\n")
}

// What can follow a bracket in JSON; it tells `{name}` and `[a link]` from a value.
const OPENING = String.raw`(?:\{\s*["}]|\[\s*(?:["{[\]\-\d]|true|false|null))`
const JSON_START = new RegExp(`^${OPENING}$`)
const MAYBE_START = /^(?:\{|\[ ?(?:tr?|tru|fa?|fals?|nu?|nul)?)$/
const JSON_BRACKET = new RegExp(OPENING, "y")
// Also the start of a broken or cut-off value; an array inside other text needs its own lines, as `[1]` can be a citation.
const BEGUN_OBJECT = /\{\s*(?:["}]|[^\s"{}[\]:,]+\s*:|$)/
const BEGUN_ARRAY = new RegExp(String.raw`^[^\S\n]*(?:${OPENING}|\[\s*(?![^]))`, "m")
const LINE_START = /(?<=^[^\S\n]*)\[/my
const LINE_END = /[^\S\n]*$/my

function matchesAt(pattern: RegExp, text: string, index: number): boolean {
  pattern.lastIndex = index
  return pattern.test(text)
}

function isJson(text: string): boolean {
  try { JSON.parse(text); return true } catch { return false }
}

/**
 * The complete objects, and arrays unless only objects count, that are not part of something larger.
 * Undefined if another one is begun but broken or cut off. One pass.
 */
function jsonValues(text: string, objectOnly: boolean): string[] | undefined {
  const open: number[] = [], closed: Array<{ start: number; end: number }> = []
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) {
      if (char === "\\") index++
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = open.length > 0
    else if (char === "{" || char === "[") open.push(index)
    else if ((char === "}" || char === "]") && open.length > 0) {
      const start = open.pop()!
      while (closed.length > 0 && closed.at(-1)!.start > start) closed.pop()
      closed.push({ start, end: index + 1 })
    }
  }
  // Behind a value that was cut off there are only parts of it; other open brackets are prose.
  const cut = open.find(start => matchesAt(JSON_BRACKET, text, start)) ?? text.length
  const values: string[] = []
  let rest = "", from = 0
  for (const { start, end } of closed) {
    const value = text.slice(start, end)
    if (start >= cut || !isJson(value)) continue
    rest += `${text.slice(from, start)},`
    from = end
    if (text[start] === "{" || !objectOnly && matchesAt(LINE_START, text, start) && matchesAt(LINE_END, text, end)) values.push(value)
  }
  rest += text.slice(from)
  return BEGUN_OBJECT.test(rest) || !objectOnly && BEGUN_ARRAY.test(rest) ? undefined : values
}

function findAnswer(text: string, objectOnly: boolean): string {
  if (!objectOnly) {
    const whole = text.trim().replace(/^```(?:json(?=\s))?([^]*)```$/i, "$1").trim()
    if (isJson(whole)) return whole
  }
  const values = jsonValues(text, objectOnly)
  return values?.length === 1 ? values[0]! : text
}

/**
 * Pass on only the JSON of an answer, without a code fence or text around it, and as one text part.
 * An answer that begins with an object or array is streamed up to its end. Any other one, also in a code fence,
 * waits for the end of the text. The characters stay Kiro's: without exactly one value, or with another one begun,
 * and before a tool call, an error or a failure of the stream, all text is passed on. Only white space before
 * a streamed value is left out.
 */
export function jsonAnswer(
  source: ReadableStream<LanguageModelV3StreamPart>, format: JsonFormat
): ReadableStream<LanguageModelV3StreamPart> {
  const objectOnly = format.schema?.type === "object"
  let id: string | undefined, metadata: SharedV3ProviderMetadata | undefined, ended = false
  let state: "start" | "json" | "after" | "prose" | "unchanged" = "start"
  let held = "", read = 0, bracket = 0
  // The beginning of the text with its white space shortened, so that it stays short.
  let beginning = ""
  let value = "", depth = 0, quoted = false, escaped = false

  const findStart = (): boolean => {
    for (; read < held.length; read++) {
      const char = held[read]!
      if (/\s/.test(char)) {
        if (beginning && !beginning.endsWith(" ")) beginning += " "
        continue
      }
      beginning += char
      if (JSON_START.test(beginning)) { state = "json"; return true }
      if (!MAYBE_START.test(beginning) || char === "[" && objectOnly) { state = "prose"; return false }
      if (char === "{" || char === "[") bracket = read
    }
    return false
  }

  const followJson = (text: string): string => {
    for (let index = 0; index < text.length; index++) {
      const char = text[index]
      if (escaped) escaped = false
      else if (quoted) {
        if (char === "\\") escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === "{" || char === "[") depth++
      else if ((char === "}" || char === "]") && --depth === 0) {
        const last = text.slice(0, index + 1)
        if (!isJson(value + last)) { state = "unchanged"; return text }
        state = "after"
        held = text.slice(index + 1)
        return last
      }
    }
    value += text
    return text
  }

  const takeText = (text: string): string => {
    if (state === "unchanged") return text
    if (state === "json") return followJson(text)
    held += text
    if (state !== "start" || !findStart()) return ""
    const json = held.slice(bracket)
    held = ""
    return followJson(json)
  }

  const delta = (text: string): LanguageModelV3StreamPart[] => text ? [{ type: "text-delta", id: id!, delta: text }] : []

  const endText = (complete: boolean): LanguageModelV3StreamPart[] => {
    ended = true
    if (id === undefined) return []
    const rest = !complete ? held
      : state === "after" ? (jsonValues(`,${held}`, objectOnly)?.length === 0 ? "" : held)
      : findAnswer(held, objectOnly)
    return [...delta(rest), { type: "text-end", id, ...(metadata ? { providerMetadata: metadata } : {}) }]
  }

  const take = (part: LanguageModelV3StreamPart): LanguageModelV3StreamPart[] => {
    if (ended) return [part]
    if (part.type === "text-start") {
      if (id !== undefined) return []
      id = part.id
      return [part]
    }
    if (part.type === "text-delta") return delta(takeText(part.delta))
    if (part.type === "text-end") { metadata = part.providerMetadata ?? metadata; return [] }
    if (part.type === "finish" || part.type === "error" || part.type.startsWith("tool-"))
      return [...endText(part.type === "finish"), part]
    return [part]
  }

  const reader = source.getReader()
  let failure: { error: unknown } | undefined
  return new ReadableStream<LanguageModelV3StreamPart>({
    async pull(controller) {
      if (failure) throw failure.error
      for (;;) {
        let parts: LanguageModelV3StreamPart[], done = true
        try {
          const next = await reader.read()
          done = next.done
          parts = !next.done ? take(next.value) : ended ? [] : endText(false)
        } catch (error) {
          parts = ended ? [] : endText(false)
          if (parts.length === 0) throw error
          // An error drops what is still queued, so it follows with the next read.
          failure = { error }
        }
        for (const part of parts) controller.enqueue(part)
        if (done && !failure) controller.close()
        if (done || parts.length > 0) return
      }
    },
    cancel: reason => reader.cancel(reason),
  }, { highWaterMark: 0 }) // No prefetch, so the source still sees when its output is read.
}
