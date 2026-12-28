import type { SessionRateLimit } from 'claude-code'

// Pure rules for the usage-limit drain and resume (quota.ts). No $ in this
// file: the loader follows $ only inside the hook's own file.

// At or past this share of a usage window, new fan-out stops.
export const DRAIN_AT = 90
// Usage that is left at the reset is lost, so shortly before it the drain starts later.
const LATE_DRAIN_AT = 97
const LATE_MS = 3 * 60 * 60_000
// The one line of the quota-policy file, written by `desk quota` when the user wants to use the quota up.
const SPEND = /^spend until (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s*$/
// The 5 h window resets within hours: only the longer windows drain.
const SHORT_KIND = 'five_hour'
const RESETS = /· resets /
// `resets Nov 23, 7pm (Europe/Copenhagen)` or `resets 7pm (Europe/Copenhagen)`.
const RESET_CLAUSE = /resets [^)]*\)/
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// Only a rate limit that names its reset time resumes. A payment, billing or
// account error never does: the person has to fix it.
export function isResumable(error: string, text: string | undefined): boolean {
  const hasReset = RESETS.test(text ?? '')

  return error === 'rate_limit' && hasReset
}

export function resetText(text: string): string | undefined {
  const match = RESET_CLAUSE.exec(text)

  return match?.[0]
}

export function drainKinds(limits: SessionRateLimit[], nowMs: number): SessionRateLimit[] {
  return limits.filter((limit) => limit.kind !== SHORT_KIND && limit.percentUsed >= drainAt(limit.resetsAt, nowMs))
}

function drainAt(resetsAt: string | undefined, nowMs: number): number {
  const leftMs = resetsAt === undefined ? NaN : Date.parse(resetsAt) - nowMs
  const isLate = leftMs > 0 && leftMs < LATE_MS

  return isLate ? LATE_DRAIN_AT : DRAIN_AT
}

// Until when the user's word to use the quota up holds, undefined when it does not hold. A text of any other form is no such word.
export function spendingUntil(policy: string | undefined, nowMs: number): number | undefined {
  const match = SPEND.exec(policy ?? '')
  const untilMs = match === null ? NaN : Date.parse(match[1] ?? '')

  return untilMs > nowMs ? untilMs : undefined
}

// Local 24 h `HH:MM`.
export function hhmm(ms: number): string {
  const date = new Date(ms)
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')

  return `${hours}:${minutes}`
}

// The reset in local time: `HH:MM` today, `Mon D HH:MM` on another day.
function localReset(resetsAt: string | undefined, nowMs: number): string {
  const resetMs = resetsAt === undefined ? NaN : Date.parse(resetsAt)
  if (Number.isNaN(resetMs)) return 'unknown'

  const reset = new Date(resetMs)
  const isToday = reset.toDateString() === new Date(nowMs).toDateString()
  const time = hhmm(resetMs)
  const day = `${MONTHS[reset.getMonth()]} ${reset.getDate()}`

  return isToday ? time : `${day} ${time}`
}

export function drainText(kind: string, percent: number, resetsAt: string | undefined, nowMs: number): string {
  const reset = localReset(resetsAt, nowMs)

  return `Usage window ${kind} is at ${percent}% (resets ${reset}). Drain: start no new agents, workflows or fan-outs; let in-flight work finish and merge; keep resume state in files (plan ledger, decisions.md). If the limit hits, the handoff-trigger mod resumes after the reset.`
}

// For a session that was told to drain before the user wanted the quota used up.
export function spendText(untilMs: number, nowMs: number): string {
  const until = localReset(new Date(untilMs).toISOString(), nowMs)

  return `The user wants the usage window used up, until ${until}. The drain no longer holds: start agents, workflows and fan-outs as usual.`
}

export function resumeText(hitAtMs: number): string {
  const hitAt = hhmm(hitAtMs)

  return `The usage limit has reset (hit at ${hitAt}). Check what is still running (tasks, agents, git status), then continue the work from where it stopped. The handoff fires by itself while you work; never park work for it.`
}
