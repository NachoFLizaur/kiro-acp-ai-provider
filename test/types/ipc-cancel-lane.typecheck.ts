import type { IPCServer } from "../../src/ipc"

const cancelLane: NonNullable<IPCServer["cancelLane"]> = (laneId: string): void => { void laneId }
void cancelLane
