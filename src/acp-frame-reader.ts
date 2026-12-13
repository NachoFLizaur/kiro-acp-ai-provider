import { EventEmitter } from "node:events"
import type { Readable } from "node:stream"
import { KiroACPFrameError } from "./acp-errors"

/** Each ACP input frame is limited to 8 MiB of UTF-8 bytes, excluding LF and including an optional CR. */
export const ACP_MAX_FRAME_BYTES = 8 * 1024 * 1024

export class ACPFrameReader extends EventEmitter {
  private buffer = Buffer.alloc(0)
  private length = 0
  private closed = false

  constructor(private readonly input: Readable, private readonly onLine: (line: string) => void,
    private readonly onFailure: (error: KiroACPFrameError) => void, private readonly limit = ACP_MAX_FRAME_BYTES) {
    super()
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("ACP frame limit must be a positive integer")
    input.on("data", this.read)
    input.once("end", this.end)
    input.once("close", this.end)
  }

  get bufferedBytes(): number { return this.length }
  get capacity(): number { return this.buffer.length }

  private readonly read = (value: Buffer | string): void => {
    if (this.closed) return
    const chunk = typeof value === "string" ? Buffer.from(value) : value
    let start = 0
    while (start < chunk.length && !this.closed) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      const length = end - start
      // Check raw byte length before allocation or decoding; excess bytes terminate the transport, never skip a line.
      if (this.length + length > this.limit) { this.finish(new KiroACPFrameError(this.limit)); return }
      const needed = this.length + length
      if (needed > this.buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(4096, this.buffer.length * 2, needed)))
        this.buffer.copy(next, 0, 0, this.length)
        this.buffer = next
      }
      chunk.copy(this.buffer, this.length, start, end)
      this.length = needed
      if (newline === -1) return
      start = end + 1
      this.deliver()
    }
  }

  private deliver(): void {
    const end = this.length > 0 && this.buffer[this.length - 1] === 13 ? this.length - 1 : this.length
    const line = this.buffer.toString("utf8", 0, end)
    this.length = 0
    this.onLine(line)
  }

  private readonly end = (): void => {
    if (this.closed) return
    if (this.length) this.deliver()
    this.close()
  }

  close(): void { this.finish() }

  private finish(error?: KiroACPFrameError): void {
    if (this.closed) return
    this.closed = true
    this.buffer = Buffer.alloc(0)
    this.length = 0
    this.input.off("data", this.read)
    this.input.off("end", this.end)
    this.input.off("close", this.end)
    this.input.pause()
    try { if (error) this.onFailure(error) }
    finally { this.emit("close") }
  }
}
