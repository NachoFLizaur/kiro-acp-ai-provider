import { EventEmitter } from "node:events"
import type { Readable } from "node:stream"
import { KiroACPFrameError } from "./acp-errors"

/** The frame byte budget excludes LF but includes an optional CR. */
export const ACP_MAX_FRAME_BYTES = 8 * 1024 * 1024
const MAX_QUEUED_BYTES = 4 * ACP_MAX_FRAME_BYTES

/** Charge whole buffers before retention so pausing cannot bypass the transport-closing limit. */
export class ACPFrameReader extends EventEmitter {
  private buffer = Buffer.alloc(0)
  private length = 0
  private closed = false
  private frames = 0
  private frameBytes = 0
  private pending?: ReturnType<typeof setImmediate>
  private ending = false
  private readonly chunks: Buffer[] = []
  private offset = 0
  private consuming = false
  private queuedBytes = 0
  private received = false

  constructor(private readonly input: Readable, private readonly onLine: (line: string) => void,
    private readonly onFailure: (error: KiroACPFrameError) => void, private readonly limit = ACP_MAX_FRAME_BYTES,
    private readonly batchSize = Infinity) {
    super()
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("ACP frame limit must be a positive integer")
    input.on("data", this.read)
    input.once("end", this.end)
    input.once("close", this.end)
  }

  get bufferedBytes(): number { return this.length }
  get capacity(): number { return this.buffer.length }
  /** Whether anything arrived since the last call or still waits to be delivered. */
  busy(): boolean { const busy = this.received || this.chunks.length > 0; this.received = false; return busy }

  private readonly read = (value: Buffer | string): void => {
    if (this.closed) return
    const chunk = typeof value === "string" ? Buffer.from(value) : value
    if (this.queuedBytes + chunk.length > MAX_QUEUED_BYTES) {
      this.finish(new KiroACPFrameError(MAX_QUEUED_BYTES)); return
    }
    this.received = true
    this.queuedBytes += chunk.length
    this.chunks.push(chunk)
    this.consume()
  }

  private consume(): void {
    if (this.closed || this.consuming || this.pending) return
    this.consuming = true
    this.frames = 0
    this.frameBytes = 0
    while (this.chunks.length && !this.closed) {
      const chunk = this.chunks[0]!
      const newline = chunk.indexOf(10, this.offset)
      const end = newline === -1 ? chunk.length : newline
      const length = end - this.offset
      // Check bytes before allocation so overflow terminates transport instead of skipping input.
      if (this.length + length > this.limit) { this.finish(new KiroACPFrameError(this.limit)); return }
      const needed = this.length + length
      if (needed > this.buffer.length) {
        const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(4096, this.buffer.length * 2, needed)))
        this.buffer.copy(next, 0, 0, this.length)
        this.buffer = next
      }
      chunk.copy(this.buffer, this.length, this.offset, end)
      this.length = needed
      this.offset = newline === -1 ? end : end + 1
      if (this.offset === chunk.length) { this.chunks.shift(); this.queuedBytes -= chunk.length; this.offset = 0 }
      if (newline === -1) continue
      this.deliver()
      if (
        !this.closed &&
        (++this.frames >= this.batchSize || (this.batchSize !== Infinity && this.frameBytes >= 65536))
      ) {
        this.yield()
        return
      }
    }
    this.consuming = false
    if (this.closed) return
    if (this.ending) {
      if (this.length) this.deliver()
      this.close()
    } else this.input.resume()
  }

  private deliver(): void {
    const end = this.length > 0 && this.buffer[this.length - 1] === 13 ? this.length - 1 : this.length
    const line = this.buffer.toString("utf8", 0, end)
    this.frameBytes += this.length
    this.length = 0
    let delivered = false
    try { this.onLine(line); delivered = true }
    finally { if (!delivered && !this.closed) this.yield() }
  }

  private yield(): void {
    this.input.pause()
    this.pending = setImmediate(() => {
      this.pending = undefined
      this.consume()
    })
    this.consuming = false
  }

  private readonly end = (): void => {
    if (this.closed) return
    this.ending = true
    this.consume()
  }

  close(): void { this.finish() }

  private finish(error?: KiroACPFrameError): void {
    if (this.closed) return
    this.closed = true
    if (this.pending) clearImmediate(this.pending)
    this.pending = undefined
    this.buffer = Buffer.alloc(0)
    this.length = 0
    this.chunks.length = 0
    this.queuedBytes = 0
    this.offset = 0
    this.input.off("data", this.read)
    this.input.off("end", this.end)
    this.input.off("close", this.end)
    this.input.pause()
    try { if (error) this.onFailure(error) }
    finally { this.emit("close") }
  }
}
