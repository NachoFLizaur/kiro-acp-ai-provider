import type { ACPClient, InitializeResult } from "../../src/index"

declare const client: ACPClient
declare const result: InitializeResult
const name: string = result.agentInfo.name
void name
void client.start().then(initialized => initialized.agentInfo.version)
