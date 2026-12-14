import { KiroACPError } from "./acp-errors"

/** Fixed retained-announcement limits, checked before retaining tool identities or argument correlations. */
export const TOOL_ANNOUNCEMENT_LIMITS = Object.freeze({ count: 4096, bytes: 64 * 1024 * 1024, callBytes: 10 * 1024 * 1024 + 32 * 1024, idBytes: 1024 })

/** Check serialized identity/argument charges before retention; invalid input or overflow fails closed without bypass.
 * Settlement releases only that identity's accumulated charges; replacement alone never evicts a charge. */
export class ToolAnnouncements {
  private count = 0
  private bytes = 0
  private readonly charges = new Map<string, { count: number; bytes: number }>()

  accept(id: unknown, toolName: string, args: Record<string, unknown>, serverName?: string): void {
    if (typeof id !== "string" || !id || Buffer.byteLength(id) > TOOL_ANNOUNCEMENT_LIMITS.idBytes ||
      Buffer.byteLength(toolName) > TOOL_ANNOUNCEMENT_LIMITS.idBytes || (serverName !== undefined && Buffer.byteLength(serverName) > TOOL_ANNOUNCEMENT_LIMITS.idBytes)) {
      throw new KiroACPError("Invalid tool announcement identity", -1, { reason: "invalid-tool-announcement" })
    }
    let bytes: number
    try { bytes = Buffer.byteLength(JSON.stringify({ id, toolName, args, serverName })) }
    catch { throw new KiroACPError("Invalid tool announcement arguments", -1, { reason: "invalid-tool-announcement" }) }
    if (this.count >= TOOL_ANNOUNCEMENT_LIMITS.count || bytes > TOOL_ANNOUNCEMENT_LIMITS.callBytes || this.bytes + bytes > TOOL_ANNOUNCEMENT_LIMITS.bytes) {
      throw new KiroACPError("Tool announcement budget exceeded", -1, { reason: "tool-announcement-overflow" })
    }
    this.count++
    this.bytes += bytes
    const previous = this.charges.get(id)
    this.charges.set(id, { count: (previous?.count ?? 0) + 1, bytes: (previous?.bytes ?? 0) + bytes })
  }

  release(id: string): void {
    const charge = this.charges.get(id)
    if (!charge) return
    this.charges.delete(id)
    this.count -= charge.count
    this.bytes -= charge.bytes
  }
}
