/** Unwrap a host's queued-user reminder without matching arbitrary substrings. */
export function normalizeUserText(text: string): string {
  const wrapped = text
    .trim()
    .match(/^<system-reminder>\s*The user sent the following message:\s*([\s\S]*?)\s*<\/system-reminder>$/)
  return wrapped
    ? wrapped[1].replace(/\s*Please address this message and continue with your tasks\.$/, "").trim()
    : text
}
