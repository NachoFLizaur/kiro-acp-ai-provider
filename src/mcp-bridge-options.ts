import { deriveToolTimeLimits } from "./tool-time-limit"

/** Parse bridge arguments, retaining the default for invalid timeout values. */
export function parseBridgeOptions(args: readonly string[], cwd = process.cwd()): {
  toolsPath: string; cwd: string; timeoutMs: number
} {
  let toolsPath = ""
  let timeoutMs = deriveToolTimeLimits().bridgeMs
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--tools":
        toolsPath = args[++i] ?? ""
        break
      case "--cwd":
        cwd = args[++i] ?? cwd
        break
      case "--timeout-ms": {
        const value = Number(args[++i])
        if (Number.isInteger(value) && value > 0 && value <= 2_147_483_647) timeoutMs = value
        break
      }
    }
  }
  return { toolsPath, cwd, timeoutMs }
}
