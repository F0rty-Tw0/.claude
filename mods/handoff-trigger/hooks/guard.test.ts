import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, PromptSubmitResult, TurnCompleteInput } from 'claude-code'

import { DENY_TEXT, LIVE_MS, STOP_TEXT } from './guard-rules'

// TTL_MS − LEAD_MS in idle.ts: how long an armed idle timer waits.
const WAKE_MS = 55 * 60_000
const HOME = '/h'
const HANDOFF = `${HOME}/.claude/handoffs/2026-12-13-1200-task.md`
const GRANTED = 'Commit freely on this branch (2026-12-13)'

const q = (label: string) => ({ question: 'Which?', header: 'h', options: [{ label }, { label: 'Other' }] })

// idle.test.ts's world, trimmed to what idle.ts and guard.ts read: a clock,
// the home folder, handoff texts by path (a missing one is denied), a session
// at `tokens`, and a bottom tool.call that answers every call it reaches.
// Records submits, toasts and the tools that reached the bottom.
function world($: Engine, on: On) {
  const clock = mock.clock(on, { now: 1_000_000_000 })
  const seen = {
    tokens: 0,
    toasts: [] as string[],
    submits: [] as string[],
    texts: new Map<string, string>(),
    tools: [] as string[],
  }
  mock.env(on, { USERPROFILE: HOME })
  on('settings.read', () => ({ value: {} }) as never)
  on('fs.read', (_$, e) => {
    const text = seen.texts.get(e.path)
    if (text === undefined) return { deny: `ENOENT: ${e.path}` }

    return { value: text }
  })
  on('fs.stat', (_$, e) => ({ deny: `ENOENT: ${e.path}` }))
  on('session.usage', () => ({ value: {
    startedAt: 0,
    rateLimits: [],
    context: { tokens: seen.tokens, window: 1_000_000, breakdown: { autoCompactThreshold: 300_000 } },
  } }) as never)
  on('session.id', () => ({ value: 'session-0' }))
  on('agent.list', () => ({ value: [] }) as never)
  on('ui.toast', (_$, e) => {
    seen.toasts.push(String((e as { text: string }).text))
    return { value: undefined } as never
  })
  on('command.run', () => ({ text: '' }) as never)
  on('prompt.submit', (_$, e) => {
    seen.submits.push(e.text)
    return { text: e.text }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('tool.call', (_$, e) => {
    seen.tools.push(e.tool)
    return { result: 'answered' } as never
  })
  on('classic.Stop', () => ({}))

  async function endTurn(extra: Partial<TurnCompleteInput> = {}) {
    await $.turn.start({ text: '', turnId: 't' })
    await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...extra } as TurnCompleteInput)
    await clock.settle()
  }

  async function type(text: string): Promise<PromptSubmitResult> {
    return $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
  }

  async function idle() {
    await clock.advance(WAKE_MS)
  }

  // A handoff at `path` whose Standing grants start with `grants`, and the
  // person's continue prompt naming it: the session is continued from it.
  async function grant(path = HANDOFF, grants = GRANTED): Promise<void> {
    seen.texts.set(path, `# Handoff\n\n## Standing grants\n${grants}\n\n## Next step\nGo on.\n`)
    await type(`Continue from the handoff in ${path}: read it, then go on.`)
  }

  const ask = (agentId?: string) => $.tool.call({ tool: 'AskUserQuestion', questions: [q('A (Recommended)')], agentId } as never)
  const stop = (text: string, active = false) => $.classic.Stop({ stop_hook_active: active, last_assistant_message: text } as never)

  return { clock, seen, endTurn, type, idle, grant, ask, stop }
}

test('granted and nobody typing for LIVE_MS: a routine ask is denied with DENY_TEXT', async ($, on) => {
  const { clock, seen, grant, ask } = world($, on)

  await grant()
  await clock.advance(LIVE_MS)
  expect(await ask()).toEqual({ deny: DENY_TEXT })
  expect(seen.tools).toEqual([])
})

test('a person prompt 14 min ago keeps the ask; at 15 min it is denied', async ($, on) => {
  const { clock, seen, grant, ask } = world($, on)

  await grant()
  await clock.advance(14 * 60_000)
  expect(await ask()).toEqual({ result: 'answered' })
  expect(seen.tools).toEqual(['AskUserQuestion'])
  await clock.advance(60_000)
  expect(await ask()).toEqual({ deny: DENY_TEXT })
})

test('an ungranted handoff never arms the guard', async ($, on) => {
  const { clock, seen, grant, ask } = world($, on)

  await grant(HANDOFF, 'nothing')
  await clock.advance(20 * 60_000)
  expect(await ask()).toEqual({ result: 'answered' })
  expect(seen.tools).toEqual(['AskUserQuestion'])
})

test('a Grants file pointer arms the guard only when the file it names holds a grant', async ($, on) => {
  const { clock, seen, grant, ask } = world($, on)
  const grantsFile = `${HOME}/.claude/handoffs/grants/chain.md`

  await grant(HANDOFF, 'Grants file: ~/.claude/handoffs/grants/chain.md (read it before acting)')
  await clock.advance(20 * 60_000)
  expect(await ask()).toEqual({ result: 'answered' })
  seen.texts.set(grantsFile, '  \n')
  expect(await ask()).toEqual({ result: 'answered' })
  seen.texts.set(grantsFile, `- "${GRANTED}"\n`)
  expect(await ask()).toEqual({ deny: DENY_TEXT })
})

test('an unreadable handoff fails open: the ask goes through', async ($, on) => {
  const { clock, seen, type, ask } = world($, on)

  await type(`Continue from the handoff in ${HANDOFF}: read it, then go on.`)
  await clock.advance(20 * 60_000)
  expect(await ask()).toEqual({ result: 'answered' })
  expect(seen.tools).toEqual(['AskUserQuestion'])
})

test("a subagent's ask passes while the guard is armed", async ($, on) => {
  const { clock, seen, grant, ask } = world($, on)

  await grant()
  await clock.advance(LIVE_MS)
  expect(await ask('sub-1')).toEqual({ result: 'answered' })
  expect(seen.tools).toEqual(['AskUserQuestion'])
})

test('armed: a stop on a question is blocked once; with stop_hook_active it passes', async ($, on) => {
  const { clock, grant, stop } = world($, on)
  const text = 'Next: rename it?\n❓ Which name?'

  await grant()
  await clock.advance(LIVE_MS)
  expect(await stop(text)).toEqual({ block: STOP_TEXT })
  expect(await stop(text, true)).not.toHaveProperty('block')
})

// The kit hands the mod's own ping only to the hooks beneath it, so a plugin
// prompt from above stands in for one that reaches idle.ts's prompt.submit.
test("the mod's own ping, or any plugin prompt, does not count as the person typing", async ($, on) => {
  const { seen, endTurn, idle, grant, ask } = world($, on)
  const origin = { kind: 'plugin', name: 'handoff-trigger' } as const

  await grant()
  seen.tokens = 100_000
  await endTurn()
  await idle()
  expect(seen.submits.length).toBe(2)
  await $.prompt.submit({ text: 'ping', wait: false, origin })
  expect(await ask()).toEqual({ deny: DENY_TEXT })
})
