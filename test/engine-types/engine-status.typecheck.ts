import type { ACPClient, KiroACPProvider, KiroEngineStatus } from "../../src/index"

declare const client: ACPClient
declare const provider: KiroACPProvider
const status: KiroEngineStatus = client.getEngineStatus()
const engine: "v2" | "v3" = status.engine
const selection: "default" | "explicit" = status.selection
const ready: boolean = status.ready
const reason: string | undefined = provider.getClient().getEngineStatus().fallbackReason
void [engine, selection, ready, reason]
// @ts-expect-error Status snapshots cannot select an engine.
status.engine = "v2"
// @ts-expect-error Engine names remain closed.
const invalid: KiroEngineStatus = { engine: "v4", selection: "default", ready: false }
void invalid
