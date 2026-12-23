import type { ACPClient, InitializeResult, ACPClientOptions, KiroACPProviderSettings, ListModelsOptions } from "../../src/index"

declare const client: ACPClient
declare const result: InitializeResult
const name: string | undefined = result.agentInfo?.name
void name
// @ts-expect-error A v3 reply may omit agentInfo.
void result.agentInfo.name
const minimal: InitializeResult = { agentCapabilities: {} }
void minimal
void client.start().then(initialized => initialized.agentInfo?.version)
const options: ACPClientOptions = { cwd: "/project", engine: "v3" }
const provider: KiroACPProviderSettings = { engine: "v2" }
const models: ListModelsOptions = { engine: "v3" }
void [options, provider, models]
// @ts-expect-error Only the two supported engines are public options.
const invalid: ACPClientOptions = { cwd: "/project", engine: "v4" }
void invalid
