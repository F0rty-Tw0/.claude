import type { EngineInterface, On, SessionRateLimit } from 'claude-code'

import { grantsPointer, isGranted } from './boundary'
import { activity } from './idle'
import { DRAIN_AT, drainKinds, drainText, isResumable, resetText, resumeText, spendingUntil, spendText } from './limit'

// After the reset, so the window has refilled when the resume lands.
const RESUME_DELAY_MS = 2 * 60_000
const SCRIPT = '/.claude/scripts/claude-resume'
const OFF_FILE = '~/.claude/state/auto-resume.off'
const POLICY_FILE = '~/.claude/state/quota-policy'

// The session's state at the limit: a later turn or person prompt means the
// engine's own continue or the person got there first.
type Limited = {
  readonly spell: number
  readonly personSeen: number
  readonly hitAt: number
  readonly sessionId: string
  readonly isDurable: boolean
}

// One per Claude Code process, reset when the mod loads.
// The resetsAt each drained kind was warned for.
let warned = new Map<string, string | undefined>()
// The text waiting for the next main tool result: a drain, or the one that takes it back.
let queued: { readonly text: string; readonly isDrain: boolean } | undefined
// Whether the last text that went out was a drain. A second window can queue its own while the first one is told.
let isDrainTold = false
// The reset (epoch s) the resume is armed for: one resume per distinct reset.
let armedReset: number | undefined
let limited: Limited | undefined
let cancelTimer: (() => void) | undefined

// Usage windows: at DRAIN_AT, later when the reset is near, the main session is told
// to drain (start no new fan-out), unless the quota-policy file says to spend; at the limit, a rate limit with a reset time is resumed in process
// after the reset, and under a standing grant also by a durable systemd timer
// (claude-resume) that outlives this process. The timer resumes without the
// session's --settings, so scripts/desk sets DURABLE_RESUME=off for its workers.
export function quota(on: On): void {
  warned = new Map()
  queued = undefined
  isDrainTold = false
  armedReset = undefined
  limited = undefined
  cancelTimer = undefined

  on('session.measure', async ($, e, next) => {
    forgetRefilled(e.rateLimits)
    const now = await $.clock.now()
    const draining = drainKinds(e.rateLimits, now)
    const isConcerned = draining.length > 0 || warned.size > 0
    const spendUntil = isConcerned ? spendingUntil(await readPolicy($), now) : undefined
    if (spendUntil !== undefined) {
      takeDrainBack(spendUntil, now)
      return next(e)
    }

    const unwarned = draining.filter((window) => !warned.has(window.kind))

    for (const window of unwarned) {
      warned.set(window.kind, window.resetsAt)
      const text = drainText(window.kind, window.percentUsed, window.resetsAt, now)
      $.ui.toast(text)
      queued = { text, isDrain: true }
    }

    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    const result = await next(e)
    const waiting = queued
    const isMainWithText = e.agent_id === undefined && waiting !== undefined
    if (!isMainWithText) return result

    queued = undefined
    isDrainTold = waiting.isDrain
    const additionalContext = [...(result.additionalContext ?? []), waiting.text]
    const withDrain = { ...result, additionalContext }

    return withDrain
  })

  on('classic.StopFailure', async ($, e, next) => {
    const isMainLimit = e.agent_id === undefined && isResumable(e.error, e.last_assistant_message)
    if (!isMainLimit) return next(e)

    try {
      await armResume($, e.last_assistant_message ?? '', e.session_id, e.cwd, e.transcript_path)
    } catch (error) {
      $.ui.toast(`Usage-limit resume not armed: ${String(error)}`)
    }

    return next(e)
  })
}

// The user wants the quota used up, so a drain text that has gone out or still waits no longer holds. No kind stays marked as
// warned: the drain comes again once the policy has ended.
function takeDrainBack(untilMs: number, nowMs: number): void {
  if (warned.size > 0) queued = isDrainTold ? { text: spendText(untilMs, nowMs), isDrain: false } : undefined

  warned.clear()
}

// A file that is missing or cannot be read is no policy.
async function readPolicy($: EngineInterface): Promise<string | undefined> {
  try {
    return await $.fs.read(await expandHome($, POLICY_FILE))
  } catch {
    return undefined
  }
}

// A window back under DRAIN_AT, or one with a new reset, may warn again.
function forgetRefilled(limits: SessionRateLimit[]): void {
  for (const window of limits) {
    const isRefilled = window.percentUsed < DRAIN_AT
    const isNewReset = warned.has(window.kind) && warned.get(window.kind) !== window.resetsAt
    if (isRefilled || isNewReset) warned.delete(window.kind)
  }
}

async function armResume($: EngineInterface, text: string, sessionId: string, cwd: string, transcript: string): Promise<void> {
  const reset = await resetEpoch($, text)
  const isKnown = reset !== undefined && reset !== armedReset
  if (!isKnown) return

  armedReset = reset
  const now = await $.clock.now()
  const { spell, personSeen, handoffPath } = activity()
  const autoContinue = await $.settings.read({ key: 'autoContinueAtUsageLimit' }).catch(() => undefined)
  const isDurable = await armDurable($, sessionId, cwd, transcript, reset, handoffPath)
  limited = { spell, personSeen, hitAt: now, sessionId, isDurable }
  cancelTimer?.()
  cancelTimer = undefined
  if (autoContinue !== true) return

  const timer = $.clock.after(reset * 1000 + RESUME_DELAY_MS - now, () => fire($))
  cancelTimer = () => timer.cancel()
}

// The latest reset of a full window in the session's usage, else the one the
// limit text names, parsed by claude-resume. Epoch seconds.
async function resetEpoch($: EngineInterface, text: string): Promise<number | undefined> {
  const { rateLimits } = await $.session.usage()
  const resets = rateLimits
    .filter((window) => window.percentUsed >= 100 && window.resetsAt !== undefined)
    .map((window) => Date.parse(window.resetsAt ?? ''))
    .filter((ms) => !Number.isNaN(ms))
  // Whole seconds: claude-resume arm takes only digits for --at.
  if (resets.length > 0) return Math.ceil(Math.max(...resets) / 1000)

  const clause = resetText(text)
  if (clause === undefined) return undefined

  const ran = await $.process.run([await scriptPath($), 'when', '--reset-text', clause])
  const epoch = Number.parseInt(ran.stdout.trim(), 10)
  const isEpoch = ran.exitCode === 0 && Number.isFinite(epoch)

  return isEpoch ? epoch : undefined
}

// Only under a standing grant, and never with the off file or
// DURABLE_RESUME=off in the environment: a systemd timer
// that resumes the session even after this process is gone. True when armed.
async function armDurable($: EngineInterface, sessionId: string, cwd: string, transcript: string, reset: number, handoffPath: string | undefined): Promise<boolean> {
  // An off file that cannot be checked counts as present.
  const isOff = await $.fs.exists(await expandHome($, OFF_FILE)).catch(() => true)
  const isOffHere = await $.env.get('DURABLE_RESUME') === 'off'
  const isAllowed = await isGrantedSession($) && !isOff && !isOffHere
  if (!isAllowed) return false

  const handoff = handoffPath === undefined ? [] : ['--handoff', handoffPath]
  const argv = [await scriptPath($), 'arm', '--session', sessionId, '--cwd', cwd, '--transcript', transcript, '--at', String(reset), ...handoff]
  // A run that throws (the script missing) fails as a non-zero exit does: the
  // in-process resume, armed after this, must still stand.
  const thrown = (error: unknown) => ({ exitCode: -1, stdout: '', stderr: String(error) })
  const ran = await $.process.run(argv).catch(thrown)
  if (ran.exitCode === 0) return true

  const firstLine = ran.stderr.split('\n')[0]
  $.ui.toast(`Durable resume not armed: ${firstLine}`)

  return false
}

// The in-process resume, two minutes after the reset.
async function fire($: EngineInterface): Promise<void> {
  cancelTimer = undefined
  const at = limited
  if (at === undefined) return

  limited = undefined
  const { spell, personSeen } = activity()
  if (at.isDurable) await $.process.run([await scriptPath($), 'cancel', '--session', at.sessionId]).catch(() => undefined)
  const isMoved = spell !== at.spell || personSeen !== at.personSeen
  if (isMoved) return

  await $.prompt.submit({ asUser: true, text: resumeText(at.hitAt) })
}

// Continued from a handoff with a standing grant; a failed read → not granted.
async function isGrantedSession($: EngineInterface): Promise<boolean> {
  const { continuedFrom } = activity()
  if (continuedFrom === undefined) return false

  try {
    const text = await $.fs.read(await expandHome($, continuedFrom))
    const pointer = grantsPointer(text)
    const grants = pointer === undefined ? undefined : await $.fs.read(await expandHome($, pointer))

    return isGranted(text, grants)
  } catch {
    return false
  }
}

async function scriptPath($: EngineInterface): Promise<string> {
  const home = await expandHome($, '~')

  return home + SCRIPT
}

// A copy of idle.ts's: the loader follows $ only inside the hook's own file.
async function expandHome($: EngineInterface, path: string): Promise<string> {
  if (!path.startsWith('~')) return path

  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))

  if (home === undefined) return path

  return home + path.slice(1)
}
