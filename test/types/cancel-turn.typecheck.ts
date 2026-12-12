import { createKiroAcp, type CancelTurnOptions, type KiroACPModelConfig, type TurnRegistry } from "../../src/index"

declare const config: KiroACPModelConfig
const registry: TurnRegistry | undefined = config.turns
void registry

const provider = createKiroAcp()
const options: CancelTurnOptions = { sessionId: "host-session" }
const cancelled: boolean = provider.cancelTurn(options)
void cancelled

// @ts-expect-error A host session id is required.
provider.cancelTurn({})
// @ts-expect-error Affinity is not a cancellation key.
provider.cancelTurn({ affinityKey: "shared" })
