import type { EngineInterface, On } from 'claude-code'

import { grantsPointer, isGranted } from './boundary'
import { DENY_TEXT, isQuestionEnd, isRoutineAsk, LIVE_MS, STOP_TEXT } from './guard-rules'
import { activity, noteBackgroundWork } from './idle'

// The grant guard: in a session continued from a handoff with a standing
// grant, and with nobody typing for LIVE_MS, a routine ask or a turn that ends
// on a question goes back to the model to decide per AGENTS.md 3a. Main loop
// only; any failure lets the ask through, as it went before the guard.
export function guard(on: On): void {
  // Matched on the tool: register.ts holds the unmatched tool.call hook.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)

    const isDenied = isRoutineAsk(e.questions) && await isArmed($)
    const denied = { deny: DENY_TEXT }
    if (isDenied) return denied

    return next(e)
  })

  // stop_hook_active lets the second stop through, so a turn can still end
  // with a list of what only the person can answer.
  on('classic.Stop', async ($, e, next) => {
    // Not the guard's own: the mod gets one classic.Stop hook, and idle.ts needs this.
    if (e.agent_id === undefined) noteBackgroundWork((e.background_tasks ?? []).length > 0)

    const isMainStop = !e.stop_hook_active && e.agent_id === undefined
    const isBlocked = isMainStop && isQuestionEnd(e.last_assistant_message) && await isArmed($)
    const blocked = { block: STOP_TEXT }
    if (isBlocked) return blocked

    return next(e)
  })
}

// Continued from a granted handoff, and no person prompt for LIVE_MS (or none
// since the process started). A failed read or home lookup → not armed.
async function isArmed($: EngineInterface): Promise<boolean> {
  try {
    const { continuedFrom, lastPersonAt } = activity()
    if (continuedFrom === undefined) return false

    const path = await expandHome($, continuedFrom)
    const text = await $.fs.read(path)
    const pointer = grantsPointer(text)
    const grants = pointer === undefined ? undefined : await $.fs.read(await expandHome($, pointer))
    if (!isGranted(text, grants)) return false

    const now = await $.clock.now()

    return lastPersonAt === undefined || now - lastPersonAt >= LIVE_MS
  } catch {
    return false
  }
}

// A copy of idle.ts's: the loader follows $ only inside the hook's own file.
async function expandHome($: EngineInterface, path: string): Promise<string> {
  if (!path.startsWith('~')) return path

  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))

  if (home === undefined) return path

  return home + path.slice(1)
}
