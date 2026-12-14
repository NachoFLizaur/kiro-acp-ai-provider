import { createKiroAcp } from "../../src/index"
import type { IPCServer, IPCServerOptions } from "../../src/ipc"

const cancelLane: NonNullable<IPCServer["cancelLane"]> = (laneId: string, generation?: string): void => { void [laneId, generation] }
const predicate: NonNullable<IPCServerOptions["canDeliverResult"]> = call => typeof call.laneGeneration === "string"
const provider = createKiroAcp()
const unsubscribe: (() => void) | undefined = provider.onToolCallCancelled?.((callId: string) => { void callId })
void [cancelLane, predicate, unsubscribe]
// @ts-expect-error Admission is synchronous and cannot await repair.
const invalid: IPCServerOptions = { canDeliverResult: async () => true }
void invalid
