import { KiroACPError, KIRO_MODE_REASON, KIRO_SESSION_RESTORE_REASON, KIRO_BRIDGE_REASON } from "../../src/index"

const reasons: readonly string[] = [KIRO_MODE_REASON, KIRO_SESSION_RESTORE_REASON, KIRO_BRIDGE_REASON]
const error: Error = new KiroACPError("policy", -1, { reason: reasons[0] })
void error
