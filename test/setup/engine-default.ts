import { engineDefaults } from "../../src/kiro-engine"

export const productionDefault = engineDefaults.value
export const testDefaultMode = process.env.KIRO_ACP_TEST_ENGINE_DEFAULT ?? "v2"
if (testDefaultMode !== "v2" && testDefaultMode !== "real") throw new Error("Invalid test engine-default mode")
if (testDefaultMode === "v2") engineDefaults.value = "v2"
