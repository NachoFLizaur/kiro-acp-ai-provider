import type { ACPClient, SessionMetadata } from "./acp-client"

export interface QuotaInfo {
  sessionCredits: number
  contextUsagePercentage?: number
  metering?: Array<{ unit: string; unitPlural: string; value: number }>
}

export interface GetQuotaOptions {
  client?: ACPClient
  cwd?: string
}

/** Kiro 2 reports one entry per model request of a turn. One invalid entry leaves the credits unknown. */
export function sumCredits(metering: SessionMetadata["meteringUsage"]): number | undefined {
  const values = Array.isArray(metering) ? metering.filter(entry => entry?.unit === "credit").map(entry => entry.value) : []
  if (!values.length || !values.every(value => Number.isFinite(value) && value >= 0)) return
  const total = values.reduce((sum, value) => sum + value, 0)
  return Number.isFinite(total) ? total : undefined
}

/** Retained-session snapshots are not an account balance, plan limit or lifetime total. */
export async function getQuota(options?: GetQuotaOptions): Promise<QuotaInfo> {
  const client = options?.client
  if (!client) {
    return {
      sessionCredits: 0,
      contextUsagePercentage: undefined,
      metering: undefined,
    }
  }

  const allMetadata = client.getAllMetadata()

  let totalCredits = 0
  let lastContext: number | undefined
  let lastMetering: QuotaInfo["metering"]

  for (const meta of allMetadata) {
    totalCredits += sumCredits(meta.meteringUsage) ?? 0
    lastContext = meta.contextUsagePercentage
    lastMetering = meta.meteringUsage
  }

  return {
    sessionCredits: totalCredits,
    contextUsagePercentage: lastContext,
    metering: lastMetering,
  }
}
