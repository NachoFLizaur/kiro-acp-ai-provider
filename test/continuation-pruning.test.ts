import { expect, test } from "bun:test"
import { captureContinuationHistory, compatibleContinuation, continuationIdentityMatches } from "../src/continuation-history"

const user = (text: string): any => ({ role: "user", content: [{ type: "text", text }] })
const answer = (text: string): any => ({ role: "assistant", content: [{ type: "text", text }] })
const call = (id: string): any => ({ type: "tool-call", toolCallId: id, toolName: "echo", input: {} })
const result = (id: string): any => ({ role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "echo", output: { type: "text", value: "r" } }] })
const calls = new Map([["p", { callId: "p", toolName: "echo", args: {} }]])
const pair: any[] = [{ role: "assistant", content: [call("p")] }, result("p")]
const history = [user("q1"), { role: "assistant", content: [{ type: "text", text: "look" }, call("o")] }, result("o"), answer("done"), user("q2")]
const saved = captureContinuationHistory(history)!

for (const [name, prefix] of Object.entries({
  exact: history,
  pruneToolParts: [user("q1"), answer("look"), answer("done"), user("q2")],
  dropOldTools: [user("q1"), answer("done"), user("q2")],
  systemChanged: [{ role: "system", content: "different" }, ...history],
})) test(`anonymous continuation accepts ${name}`, () => expect(compatibleContinuation(saved, [...prefix, ...pair], calls, ["p"])).toBe(true))

for (const [name, prompt] of Object.entries({
  forkNewQuery: [...history.slice(0, 4), user("other q"), ...pair],
  reorderedPair: [...history, pair[1], pair[0]],
  appendedUserAfterQuery: [...history, user("extra"), ...pair],
  editedMiddle: [history[0], answer("edited"), history[3], history[4], ...pair],
  pairFirst: [...pair, ...history],
  summaryThenQuery: [user("summary of earlier"), answer("summary"), user("q2")],
  queryOnlyEdited: [user("q2 edited"), ...pair],
})) test(`anonymous continuation refuses ${name}`, () => expect(compatibleContinuation(saved, prompt, calls, ["p"])).toBe(false))

test("a complete same-history copy and an isolated replacement summary have different dispositions", () => {
  const original = [user("conversation A")], proof = captureContinuationHistory(original)!
  expect(compatibleContinuation(proof, [...structuredClone(original), ...pair], calls, ["p"])).toBe(true)
  expect(compatibleContinuation(proof, [user("summarized conversation"), ...pair], calls, ["p"])).toBe(false)
  expect(compatibleContinuation(proof, pair, calls, ["p"])).toBe(true)
  expect(compatibleContinuation(proof, [result("p")], calls, ["p"])).toBe(true)
  expect(compatibleContinuation(saved, [user("summary"), history[4], ...pair], calls, ["p"])).toBe(false)
})

test("unknown replacement history cannot borrow overlap from a recorded current tool batch", () => {
  const batch: any = { role: "assistant", content: [call("p"), call("sibling")] }
  const original = [user("original query"), batch, result("sibling")], proof = captureContinuationHistory(original)!
  const pending = new Map([...calls, ["sibling", { callId: "sibling", toolName: "echo", args: {} }]])
  for (const replacement of [user("replacement summary"), answer("replacement summary")]) {
    const prompt = [replacement, batch, result("sibling"), result("p")]
    expect(compatibleContinuation(proof, prompt, pending, ["sibling", "p"])).toBe(false)
    expect(continuationIdentityMatches(proof, prompt, pending, ["sibling", "p"])).toBe(true)
  }
  expect(compatibleContinuation(proof, [...structuredClone(original), result("p")], pending, ["sibling", "p"])).toBe(true)
})

test("anonymous continuation refuses a pruned copy of earlier history after the pair", () => {
  const pruned = [user("q1"), answer("look"), answer("done"), user("q2")]
  expect(compatibleContinuation(saved, [...pruned, ...pair], calls, ["p"])).toBe(true)
  expect(compatibleContinuation(saved, [...pruned, ...pair, answer("look")], calls, ["p"])).toBe(false)
})

test("assistant-only pruning preserves the tool-role identity fingerprint", () => {
  expect(saved.prunedHashes[2]).toBe(saved.hashes[2])
  expect(saved.prunedHashes[1]).not.toBe(saved.hashes[1])
  expect(saved.resultNames).toHaveLength(1)
})

for (const [name, prefix] of Object.entries({
  firstEdited: [user("edited q1"), ...history.slice(1)],
  firstTwoReplaced: [user("replacement"), answer("replacement"), ...history.slice(2)],
  equalLengthSummary: [user("summary"), answer("summary"), user("summary"), answer("summary"), history[4]],
})) test(`anonymous continuation refuses non-shortening leading replacement ${name}`, () => {
  expect(compatibleContinuation(saved, [...prefix, ...pair], calls, ["p"])).toBe(false)
  expect(continuationIdentityMatches(saved, [...prefix, ...pair], calls, ["p"])).toBe(true)
})

for (const value of ["r [truncated]", ""]) test(`changed settled result ${JSON.stringify(value)} resumes by id and name without comparing output`, () => {
  const prefix = [...history]
  prefix[2] = result("o")
  prefix[2].content[0].output.value = value
  const candidate = [...prefix, ...pair]
  expect(compatibleContinuation(saved, candidate, calls, ["p"])).toBe(true)
  expect(continuationIdentityMatches(saved, candidate, calls, ["p"])).toBe(true)
  for (const forged of [
    [...prefix, { role: "assistant", content: [{ ...call("p"), toolName: "other" }] }, result("p")],
    [...prefix, { role: "assistant", content: [{ ...call("p"), input: { forged: true } }] }, result("p")],
  ] as any[]) expect(continuationIdentityMatches(saved, forged, calls, ["p"])).toBe(false)
})

test("settled output pruning preserves tool names, message order and pending recorded results", () => {
  const changed = result("o"); changed.content[0].output.value = ""
  const prefix = [...history]; prefix[2] = changed
  expect(compatibleContinuation(saved, [...prefix, ...pair], calls, ["p"])).toBe(true)
  const renamed = structuredClone(prefix); renamed[2].content[0].toolName = "other"
  expect(compatibleContinuation(saved, [...renamed, ...pair], calls, ["p"])).toBe(false)
  expect(compatibleContinuation(saved, [prefix[0], prefix[2], prefix[1], ...prefix.slice(3), ...pair], calls, ["p"])).toBe(false)
  expect(compatibleContinuation(saved, [...pair, ...prefix], calls, ["p"])).toBe(false)
  expect(compatibleContinuation(saved, [...prefix.slice(0, 2), ...prefix.slice(3), ...pair, changed], calls, ["p"])).toBe(false)
  const pendingSaved = captureContinuationHistory([...history, ...pair])!
  const changedPending = result("p"); changedPending.content[0].output.value = "changed"
  for (const check of [compatibleContinuation, continuationIdentityMatches]) expect(check(pendingSaved, [...prefix, pair[0], changedPending], calls, ["p"])).toBe(false)
})

const reviewerHistory = [user("task"), answer("a1"), user("q1"), answer("a2"), user("q2"), { role: "assistant", content: [{ type: "text", text: "step1" }, call("x")] }, result("x")]
const reviewerSaved = captureContinuationHistory(reviewerHistory as any, 4)!
for (const [name, prefix] of Object.entries({
  windowStartsAtResult: [reviewerHistory[6]],
  windowStartsAtStep: reviewerHistory.slice(5),
  stepTextOnlyPruned: [...reviewerHistory.slice(0, 5), answer("step1")],
  stepCallPrunedResultKept: [...reviewerHistory.slice(0, 5), answer("step1"), result("x")],
})) test(`anonymous continuation accepts reviewer pruning ${name}`, () => {
  expect(compatibleContinuation(reviewerSaved, [...prefix, ...pair] as any, calls, ["p"])).toBe(true)
})
for (const [name, prefix] of Object.entries({
  shorterLeadingSummary: [user("summary"), ...reviewerHistory.slice(4)],
  keepFirstSummaryMiddle: [reviewerHistory[0], user("summary of middle"), ...reviewerHistory.slice(4)],
  keepFirstSummaryAssistant: [reviewerHistory[0], answer("summary"), ...reviewerHistory.slice(4)],
  queryAnnotated: [...reviewerHistory.slice(0, 4), user("q2\n<reminder>time 12:00</reminder>"), ...reviewerHistory.slice(5)],
})) test(`anonymous continuation refuses reviewer changed history ${name}`, () => {
  const candidate = [...prefix, ...pair] as any
  expect(compatibleContinuation(reviewerSaved, candidate, calls, ["p"])).toBe(false)
  expect(continuationIdentityMatches(reviewerSaved, candidate, calls, ["p"])).toBe(true)
})
