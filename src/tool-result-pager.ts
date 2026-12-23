import { randomBytes } from "node:crypto"

export const PAGE_CHARS = 20000
export const RESULT_CHARS = 500000
const CACHE_CHARS = 2000000
const CACHE_ENTRIES = 8
const TTL_MS = 300000

/** Bound bridge-local pages so idle retention stays limited without access-triggered eviction. */
export class ToolResultPager {
  private generation?: string
  private readonly entries = new Map<string, { pages: string[]; size: number; expires: number; truncated: boolean }>()
  private size = 0
  constructor(private readonly toolName: string, private readonly now: () => number = Date.now) {}

  setGeneration(generation?: string): void {
    if (generation === this.generation) return
    this.generation = generation
    this.entries.clear()
    this.size = 0
  }

  private drop(id: string): void {
    const entry = this.entries.get(id)
    if (entry) this.size -= entry.size
    this.entries.delete(id)
  }

  first(text: string, generation?: string): string {
    if (text.length <= PAGE_CHARS) return text
    if (generation !== this.generation)
      return text.slice(0, PAGE_CHARS) + "\n\n[Earlier-turn output truncated; paging expired.]"
    this.expire()
    let length = Math.min(text.length, RESULT_CHARS)
    if (length < text.length && /[\uD800-\uDBFF]/.test(text[length - 1]) && /[\uDC00-\uDFFF]/.test(text[length]))
      length--
    const pages: string[] = []
    for (let start = 0; start < length;) {
      let end = Math.min(start + PAGE_CHARS, length)
      if (end < length && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--
      // Copy each page so cached slices cannot retain the full original result.
      pages.push(Buffer.from(text.slice(start, end), "utf16le").toString("utf16le")); start = end
    }
    while (this.entries.size >= CACHE_ENTRIES || this.size + length > CACHE_CHARS)
      this.drop(this.entries.keys().next().value!)
    const id = randomBytes(16).toString("hex")
    this.entries.set(id, { pages, size: length, expires: this.now() + TTL_MS, truncated: length < text.length })
    this.size += length
    return this.read(id, 1).text
  }

  read(id: unknown, page: unknown): { text: string; isError: boolean } {
    this.expire()
    const entry = typeof id === "string" ? this.entries.get(id) : undefined
    if (!entry) return { text: "Unknown or expired tool result", isError: true }
    if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > entry.pages.length)
      return { text: "Invalid tool result page", isError: true }
    const next =
      page < entry.pages.length
        ? `Call ${this.toolName} with {"id":"${id}","page":${page + 1}} for the next page.`
        : "End of stored result."
    const truncated = entry.truncated ? ` Output beyond ${entry.size} characters was discarded.` : ""
    return {
      text: `${entry.pages[page - 1]}\n\n[Tool result page ${page}/${entry.pages.length}; id="${id}". ${next}${truncated}]`,
      isError: false
    }
  }

  private expire(): void {
    for (const [id, entry] of this.entries) if (entry.expires <= this.now()) this.drop(id)
  }
}
