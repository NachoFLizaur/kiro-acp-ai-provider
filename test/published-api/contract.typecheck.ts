import type { ACPClient, ACPClientOptions, KiroACPProvider } from "../../dist/index"
import type { LanguageModelV3 } from "@ai-sdk/provider"

type InternalMethods = "sessionUsable"
  | "assertSessionMode"
  | "assertSessionAction"
  | "assertSessionIdle"
  | "bindBridgeGeneration"
  | "setClearPrefix"
  | "cacheToolsFile"
  | "getResidentSession"
  | "hasRetiredToolCall"
  | "getSessionToolsFilePath"
const hiddenMethods: Extract<keyof ACPClient, InternalMethods> extends never ? true : false = true
const hiddenOptions: Extract<keyof ACPClientOptions, "privateSessionCwd" | "onSessionReplaced"> extends never ? true : false = true
declare const model: LanguageModelV3
declare const client: ACPClient
const legacy: KiroACPProvider = Object.assign((_id: string) => model, {
  languageModel: (_id: string) => model,
  shutdown: async () => {},
  getClient: () => client,
  getSessionId: () => null,
  injectContext: async (_text: string) => {},
  getTotalCredits: () => 0,
  cancelTurn: () => false,
})
legacy.onToolCallCancelled?.(() => {})
const deleted: Promise<boolean> | undefined = legacy.deleteConversation?.({ sessionId: "host" })
void deleted
void [hiddenMethods, hiddenOptions, client.getEngineStatus()]
