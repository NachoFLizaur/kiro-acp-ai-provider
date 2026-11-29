import type { PermissionRequest } from "../../src/index"

// Compile-only type assertions checked with tsc -p test/types/tsconfig.json, not bun test.
const liveKiroOptions = [
  { optionId: "allow_once", name: "Yes", kind: "allow_once" },
  { optionId: "allow_always", name: "Always", kind: "allow_always" },
  { optionId: "reject_once", name: "No", kind: "reject_once" },
]

const minimalToolCall = {
  sessionId: "session-1",
  toolCall: { toolCallId: "tc-1" },
  options: liveKiroOptions,
} satisfies PermissionRequest

const nullableName = {
  toolCall: { toolCallId: "tc-2", name: null },
  options: liveKiroOptions,
} satisfies PermissionRequest

const titleAndStatusWithoutName = {
  toolCall: { toolCallId: "tc-3", title: "Read a file", status: "pending" },
  options: liveKiroOptions,
} satisfies PermissionRequest

const toolCallUpdate = {
  toolCall: {
    toolCallId: "tc-4",
    title: null,
    kind: null,
    status: null,
    rawInput: ["arbitrary", "JSON"],
    content: [],
  },
  options: [{ optionId: "future-choice", kind: "future-kind" }],
} satisfies PermissionRequest

const legacyRequest = {
  toolCall: { toolCallId: "tc-5", name: "bash", rawInput: { command: "ls" } },
  options: [{ id: "allow_once", label: "Allow Once" }],
} satisfies PermissionRequest

const missingToolCallId: PermissionRequest = {
  // @ts-expect-error toolCallId remains required even when display fields are absent.
  toolCall: { title: "Read a file" },
  options: liveKiroOptions,
}

const invalidToolCallId: PermissionRequest = {
  // @ts-expect-error toolCallId must be a string.
  toolCall: { toolCallId: 1 },
  options: liveKiroOptions,
}

const invalidName: PermissionRequest = {
  // @ts-expect-error name can be absent or null, but not numeric.
  toolCall: { toolCallId: "tc-6", name: 1 },
  options: liveKiroOptions,
}

const invalidOptionId: PermissionRequest = {
  toolCall: { toolCallId: "tc-7" },
  // @ts-expect-error offered identifiers must be strings.
  options: [{ optionId: 1 }],
}

void [minimalToolCall, nullableName, titleAndStatusWithoutName, toolCallUpdate,
  legacyRequest, missingToolCallId, invalidToolCallId, invalidName, invalidOptionId]
