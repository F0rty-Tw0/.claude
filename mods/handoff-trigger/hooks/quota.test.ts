import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, SessionRateLimit } from 'claude-code'

const NOW = Date.parse('2026-12-14T12:00:00Z')
const HOME = '/h'
const HANDOFF = `${HOME}/.claude/handoffs/2026-12-14-1200-task.md`
const GRANTED = 'Commit freely on this branch (2026-12-14)'
const RESETS_AT = '2026-12-14T18:00:00Z'
const AT = String(Date.parse(RESETS_AT) / 1000)
const CR = `${HOME}/.claude/scripts/claude-resume`
const OFF_FILE = `${HOME}/.claude/state/auto-resume.off`
const POLICY_FILE = `${HOME}/.claude/state/quota-policy`
const SESSION = 'abcdef12-3456'
// From the reset until the in-process resume fires (reset + 2 min).
const UNTIL_FIRE = Date.parse(RESETS_AT) + 2 * 60_000 - NOW
const ARM = [CR, 'arm', '--session', SESSION, '--cwd', '/w', '--transcript', '/w/t.jsonl', '--at', AT]
const CANCEL = [CR, 'cancel', '--session', SESSION]
const RESUME = /^The usage limit has reset \(hit at \d\d:\d\d\)\. Check what is still running \(tasks, agents, git status\), then continue the work from where it stopped\. The handoff fires by itself while you work; never park work for it\.$/
const DRAIN = /^Usage window seven_day is at 91% \(resets .+\)\. Drain: start no new agents, workflows or fan-outs;/

// Real limit texts (limit.test.ts has the provenance).
const WEEKLY_DATE = "You've hit your weekly limit · resets Nov 23, 7pm (Europe/Copenhagen)"
const PAYMENT = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead"

type Submit = {
  readonly text: string
  readonly asUser?: true
}

// idle.test.ts's world, trimmed to what idle.ts and quota.ts read: a clock at
// NOW, the home folder, handoff texts by path, the session's rate limits, the
// autoContinueAtUsageLimit setting, the off file, and a claude-resume stub
// that records its argv (`when` prints the reset epoch). Records submits and
// toasts.
function world($: Engine, on: On, env: Readonly<Record<string, string>> = {}) {
  const clock = mock.clock(on, { now: NOW })
  const seen = {
    toasts: [] as string[],
    submits: [] as Submit[],
    texts: new Map<string, string>(),
    runs: [] as string[][],
    rateLimits: [] as SessionRateLimit[],
    autoContinue: true,
    offFile: false,
    armExit: undefined as number | undefined,
    armStderr: undefined as string | undefined,
    isRunRejecting: false,
  }
  mock.env(on, { USERPROFILE: HOME, HOME, ...env })
  on('settings.read', () => ({ value: { autoContinueAtUsageLimit: seen.autoContinue } }) as never)
  on('fs.read', (_$, e) => {
    const text = seen.texts.get(e.path)
    if (text === undefined) return { deny: `ENOENT: ${e.path}` }

    return { value: text }
  })
  on('fs.stat', (_$, e) => ({ deny: `ENOENT: ${e.path}` }))
  on('fs.exists', (_$, e) => ({ value: e.path === OFF_FILE && seen.offFile }) as never)
  on('session.usage', () => ({ value: {
    startedAt: 0,
    rateLimits: seen.rateLimits,
    context: { tokens: 0, window: 1_000_000, breakdown: { autoCompactThreshold: 300_000 } },
  } }) as never)
  on('session.measure', () => ({ changed: [] }) as never)
  on('session.id', () => ({ value: SESSION }))
  on('agent.list', () => ({ value: [] }) as never)
  on('process.run', (_$, e) => {
    seen.runs.push([...e.argv])
    if (seen.isRunRejecting) throw new Error(`ENOENT: ${e.argv[0]}`)
    const stdout = e.argv[1] === 'when' ? `${AT}\n` : ''

    return { value: { exitCode: seen.armExit ?? 0, stdout, stderr: seen.armStderr ?? '' } } as never
  })
  on('ui.toast', (_$, e) => {
    seen.toasts.push(String((e as { text: string }).text))
    return { value: undefined } as never
  })
  on('command.run', () => ({ text: '' }) as never)
  on('prompt.submit', (_$, e) => {
    const asUser = e.origin.kind === 'plugin' ? e.origin.asUser : undefined
    seen.submits.push({ text: e.text, asUser })
    return { text: e.text }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('classic.PostToolUse', () => ({}))
  on('classic.StopFailure', () => ({}))

  async function grant(grants = GRANTED): Promise<void> {
    seen.texts.set(HANDOFF, `# Handoff\n\n## Standing grants\n${grants}\n\n## Next step\nGo on.\n`)
    await $.prompt.submit({ text: `Continue from the handoff in ${HANDOFF}: read it, then go on.`, wait: false, origin: { kind: 'composer' } })
  }

  async function startTurn(): Promise<void> {
    await $.turn.start({ text: '', turnId: 't' })
  }

  const measure = (kind: string, pct: number, resetsAt?: string) =>
    $.session.measure({ context: { tokens: 1, window: 1_000_000 }, rateLimits: [{ kind, percentUsed: pct, resetsAt }] } as never)
  const tool = async () => {
    const result = await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: '', tool_use_id: 'u' } as never)

    return (result as { additionalContext?: string[] }).additionalContext
  }
  const limit = (error: string, text: string) =>
    $.classic.StopFailure({ error, last_assistant_message: text, session_id: SESSION, cwd: '/w', transcript_path: '/w/t.jsonl' } as never)
  // A full window, so the reset comes from the session's own rate limits.
  const full = () => {
    seen.rateLimits = [{ kind: 'seven_day', percentUsed: 100, resetsAt: RESETS_AT }]
  }
  const resumes = () => seen.submits.filter(submit => submit.asUser).map(submit => submit.text)

  return { clock, seen, grant, startTurn, measure, tool, limit, full, resumes }
}

test('a window at 91% toasts once and rides the next tool result only', async ($, on) => {
  const { seen, measure, tool } = world($, on)

  await measure('seven_day', 91, RESETS_AT)
  expect(seen.toasts.length).toBe(1)
  const context = await tool()
  expect(context?.length).toBe(1)
  expect(context?.[0]).toMatch(DRAIN)
  expect(await tool()).toBeUndefined()
})

test('a higher reading warns no more; a drop below DRAIN_AT and back warns again', async ($, on) => {
  const { seen, measure, tool } = world($, on)

  await measure('seven_day', 91, RESETS_AT)
  await tool()
  await measure('seven_day', 93, RESETS_AT)
  expect(seen.toasts.length).toBe(1)
  expect(await tool()).toBeUndefined()
  await measure('seven_day', 10, RESETS_AT)
  await measure('seven_day', 91, RESETS_AT)
  expect(seen.toasts.length).toBe(2)
})

test('the quota policy holds the drain back until it ends', async ($, on) => {
  const { clock, seen, measure, tool } = world($, on)

  seen.texts.set(POLICY_FILE, 'spend until 2026-12-14T13:00:00Z\n')
  await measure('seven_day', 91, RESETS_AT)
  expect(seen.toasts.length).toBe(0)
  expect(await tool()).toBeUndefined()
  await clock.advance(61 * 60_000)
  await measure('seven_day', 91, RESETS_AT)
  expect(seen.toasts.length).toBe(1)
  expect((await tool())?.[0]).toMatch(DRAIN)
})

test('the quota policy takes back a drain that the session was told, once, and the drain comes again after its end', async ($, on) => {
  const { clock, seen, measure, tool } = world($, on)

  await measure('seven_day', 91, RESETS_AT)
  await tool()
  seen.texts.set(POLICY_FILE, 'spend until 2026-12-14T13:00:00Z\n')
  await measure('seven_day', 92, RESETS_AT)
  expect((await tool())?.[0]).toMatch(/^The user wants the usage window used up, until \d\d:\d\d\. The drain no longer holds: /)
  await measure('seven_day', 93, RESETS_AT)
  expect(await tool()).toBeUndefined()
  await clock.advance(61 * 60_000)
  await measure('seven_day', 94, RESETS_AT)
  expect((await tool())?.[0]).toMatch(/Drain: start no new agents/)
})

test('the quota policy takes back a told drain also while the text of a second window waits', async ($, on) => {
  const { seen, measure, tool } = world($, on)

  await measure('seven_day', 91, RESETS_AT)
  await tool()
  await measure('seven_day_opus', 91, RESETS_AT)
  seen.texts.set(POLICY_FILE, 'spend until 2026-12-14T13:00:00Z\n')
  await measure('seven_day_opus', 92, RESETS_AT)
  expect((await tool())?.[0]).toMatch(/The drain no longer holds: /)
  await measure('seven_day_opus', 93, RESETS_AT)
  expect(await tool()).toBeUndefined()
})

test('the quota policy removes a drain text that has not gone out yet', async ($, on) => {
  const { seen, measure, tool } = world($, on)

  await measure('seven_day', 91, RESETS_AT)
  seen.texts.set(POLICY_FILE, 'spend until 2026-12-14T13:00:00Z\n')
  await measure('seven_day', 92, RESETS_AT)
  expect(await tool()).toBeUndefined()
})

test('granted: a rate limit arms the durable resume at the full window reset', async ($, on) => {
  const { seen, grant, full, limit } = world($, on)

  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([ARM])
})

test('a reset with milliseconds arms --at with whole seconds, rounded up', async ($, on) => {
  const { seen, grant, limit } = world($, on)

  await grant()
  seen.rateLimits = [{ kind: 'seven_day', percentUsed: 100, resetsAt: '2026-12-14T18:00:00.500Z' }]
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([[...ARM.slice(0, -1), String(Number(AT) + 1)]])
})

test('a Grants file pointer arms only when the file it names holds a grant', async ($, on) => {
  const { seen, grant, full, limit } = world($, on)
  const grantsFile = `${HOME}/.claude/handoffs/grants/chain.md`
  const pointer = 'Grants file: ~/.claude/handoffs/grants/chain.md (read it before acting)'

  // Each limit carries a new reset: the same reset is armed only once.
  const fullAt = (resetsAt: string) => {
    seen.rateLimits = [{ kind: 'seven_day', percentUsed: 100, resetsAt }]
  }

  await grant(pointer)
  fullAt('2026-12-14T16:00:00Z')
  await limit('rate_limit', WEEKLY_DATE)
  seen.texts.set(grantsFile, '\n  \n')
  fullAt('2026-12-14T17:00:00Z')
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([])
  seen.texts.set(grantsFile, `- "${GRANTED}"\n`)
  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([ARM])
})

test('ungranted, or with the off file: no durable arm, the in-process resume still lands', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on)

  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([])
  await clock.advance(UNTIL_FIRE)
  // Nothing durable was armed, so there is nothing to cancel either.
  expect(seen.runs).toEqual([])
  expect(resumes().length).toBe(1)
  expect(resumes()[0]).toMatch(RESUME)

  await grant()
  seen.offFile = true
  seen.rateLimits = [{ kind: 'seven_day', percentUsed: 100, resetsAt: '2026-12-21T18:00:00Z' }]
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs.filter(argv => argv[1] === 'arm')).toEqual([])
})

test('granted with DURABLE_RESUME=off in the environment: no durable arm, the in-process resume still lands', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on, { DURABLE_RESUME: 'off' })

  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  await clock.advance(UNTIL_FIRE)
  expect(seen.runs).toEqual([])
  expect(resumes().length).toBe(1)
})

test('a payment error runs nothing and never resumes', async ($, on) => {
  const { clock, seen, grant, full, limit } = world($, on)

  await grant()
  full()
  await limit('oauth_org_not_allowed', PAYMENT)
  expect(seen.runs).toEqual([])
  await clock.advance(7 * 24 * 60 * 60_000)
  expect(seen.submits.filter(submit => submit.asUser)).toEqual([])
})

test('with no turn since the limit: cancel the durable unit, then submit the resume as the user', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on)

  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  await clock.advance(UNTIL_FIRE)
  expect(seen.runs).toEqual([ARM, CANCEL])
  expect(resumes().length).toBe(1)
  expect(resumes()[0]).toMatch(RESUME)
})

test('a turn started since the limit: cancel only, no resume', async ($, on) => {
  const { clock, seen, grant, full, limit, startTurn, resumes } = world($, on)

  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  await startTurn()
  await clock.advance(UNTIL_FIRE)
  expect(seen.runs).toEqual([ARM, CANCEL])
  expect(resumes()).toEqual([])
})

test('autoContinueAtUsageLimit off: the durable arm still runs, no in-process resume', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on)

  seen.autoContinue = false
  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([ARM])
  await clock.advance(UNTIL_FIRE)
  expect(resumes()).toEqual([])
})

test('no full window in the usage: the reset time comes from claude-resume when', async ($, on) => {
  const { seen, grant, limit } = world($, on)

  await grant()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.runs).toEqual([[CR, 'when', '--reset-text', 'resets Nov 23, 7pm (Europe/Copenhagen)'], ARM])
})

test('a failed durable arm toasts its first stderr line; the in-process resume still lands', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on)

  seen.armExit = 3
  seen.armStderr = 'claude-resume: no systemd-run\n'
  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.toasts).toContain('Durable resume not armed: claude-resume: no systemd-run')
  await clock.advance(UNTIL_FIRE)
  expect(resumes().length).toBe(1)
})

test('claude-resume missing (the run throws): a toast, and the in-process resume still lands', async ($, on) => {
  const { clock, seen, grant, full, limit, resumes } = world($, on)

  seen.isRunRejecting = true
  await grant()
  full()
  await limit('rate_limit', WEEKLY_DATE)
  expect(seen.toasts.some(toast => toast.startsWith('Durable resume not armed: '))).toBe(true)
  await clock.advance(UNTIL_FIRE)
  expect(resumes().length).toBe(1)
})
