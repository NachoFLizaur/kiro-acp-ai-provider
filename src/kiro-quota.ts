import type { ACPClient } from "./acp-client"

export interface QuotaInfo {
  /** Sum of latest retained-session credit reports, not an account balance or lifetime total. */
  sessionCredits: number
  contextUsagePercentage?: number
  metering?: Array<{ unit: string; unitPlural: string; value: number }>
}

export interface GetQuotaOptions {
  client?: ACPClient
  cwd?: string
}

/** Sum the client's latest retained-session credit reports.
 * V3 reports cumulative session snapshots; v2 reports its latest turn values.
 * Subscription balance and lifetime totals are unavailable through ACP. */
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

  let reportedCredits = 0
  let lastContext: number | undefined
  let lastMetering: QuotaInfo["metering"]

  for (const meta of allMetadata) {
    const credits = meta.meteringUsage?.find((m) => m.unit === "credit")?.value ?? 0
    reportedCredits += credits
    lastContext = meta.contextUsagePercentage
    lastMetering = meta.meteringUsage
  }

  return {
    sessionCredits: reportedCredits,
    contextUsagePercentage: lastContext,
    metering: lastMetering,
  }
}
