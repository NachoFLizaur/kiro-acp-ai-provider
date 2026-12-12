import type { KiroACPModelConfig } from "../../src/kiro-acp-model"

const steeringIsInternal: "steeringLedger" extends keyof KiroACPModelConfig ? never : true = true
void steeringIsInternal
