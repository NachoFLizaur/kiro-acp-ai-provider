import { createKiroAcp, type CancelTurnOptions } from "../../src/index"

const provider = createKiroAcp()
const options: CancelTurnOptions = { sessionId: "host-session" }
const cancelled: boolean = provider.cancelTurn(options)
void cancelled

// @ts-expect-error A host session id is required.
provider.cancelTurn({})
// @ts-expect-error Affinity is not a cancellation key.
provider.cancelTurn({ affinityKey: "shared" })
