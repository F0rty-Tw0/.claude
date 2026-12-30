import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { AgentInfo, FsStat, On, PromptSubmitResult, TurnCompleteInput } from 'claude-code'

import { HANDOFF_ARGS, PING_TEXT, WORK_PING_TEXT } from './idle'

// TTL_MS − LEAD_MS in idle.ts: how long an armed timer waits.
const WAKE_MS = 55 * 60_000
const TTL_MS = 60 * 60_000
const HOME = 'C:\\Users\\me'
const HANDOFF = `${HOME}\\.claude\\handoffs\\2026-10-08-1200-task.md`
const COLD_DROP = 'Cache cold: clearing and continuing from the handoff with your prompt.'
const PENDING_DROP = 'Added to your prompt that is being continued from the handoff.'
const RESENT_DROP = 'Already sent after clearing.'
const CONTINUE = `Continue from the handoff in ${HANDOFF}: read it, run its Verify command, then do its Next step. The handoff fires by itself while you work; never park work for it.`
const CONTINUE_FAILED = `Couldn't continue from the handoff. To continue, paste: ${CONTINUE}`
const GRANTED = 'Commit freely on this branch (2026-11-15)'
const BOUNDARY_TOAST = 'Turn ended at 67% context: handing off'
const ALIVE = 'Alive agents (they survive /clear; their notices arrive in the new session; reach one with SendMessage <id>):'

type Submit = {
  readonly text: string
  readonly origin: string
  readonly asUser?: true
}

// register.test.ts's world, plus what idle.ts reads: a clock past the epoch,
// the home folder, files by path (either slash) with their mtimes, and a
// session id that changes on /clear, which ends the session like the real one
// (`clear` set to 'stuck' keeps the id, 'rejected' throws). Records submits,
// commands (and their args) and toasts; a plugin's submit is dropped with
// `drop` when it is set, rejects when `isRejecting` is, and an `asUser` one
// stays in flight for `holdMs`, as does a /clear after its session.end, and a
// ping for `pingHoldMs`.
// /handoff rejects when `isHandoffRejecting` is, after `holdMs` when that is
// set; otherwise it is queued, as the engine queues a command until the
// session is idle, and the next startTurn() enters its prompt (with
// `command`) before its turn starts; a notice turn gets in ahead of it.
// `isSettingsRejecting` and `isEnvRejecting` make settings.read and
// env.get throw. holdUsage() parks every session.usage call until the
// function it returns is called. agent.list returns `agents`, rejects when
// `isListRejecting` is, and holdList() parks it as holdUsage() does.
function world($: Engine, on: On) {
  const clock = mock.clock(on, { now: 1_000_000_000 })
  const seen = {
    tokens: 100_000,
    toasts: [] as string[],
    commands: [] as string[],
    args: [] as string[],
    submits: [] as Submit[],
    files: new Map<string, number>(),
    drop: undefined as string | undefined,
    isRejecting: false,
    isHandoffRejecting: false,
    clear: 'new' as 'new' | 'stuck' | 'rejected',
    holdMs: 0,
    pingHoldMs: 0,
    reads: [] as string[],
    texts: new Map<string, string>(),
    setting: undefined as unknown,
    isSettingsRejecting: false,
    isEnvRejecting: false,
    agents: [] as AgentInfo[],
    isListRejecting: false,
  }
  let isInTurn = false
  let sessions = 0
  let queuedHandoff: string | undefined
  let usageGate: Promise<void> | undefined
  let listGate: Promise<void> | undefined
  let readGate: Promise<void> | undefined
  // Before mock.env: the hook registered first answers first. USERPROFILE is
  // the mod's first lookup.
  on('env.get', { name: 'USERPROFILE' }, (_$, e, next) => {
    if (seen.isEnvRejecting) throw new Error('env rejected')

    return next(e)
  })
  mock.env(on, { USERPROFILE: HOME })
  on('settings.read', () => {
    seen.reads.push('settings')
    if (seen.isSettingsRejecting) throw new Error('settings rejected')

    return { value: seen.setting === undefined ? {} : { autoCompactWindow: seen.setting } } as never
  })
  on('fs.read', async (_$, e) => {
    await readGate
    // As fs.stat below: on Linux the engine resolves C:\… against the cwd.
    const path = slashed(e.path).replace(/^.*?(?=[A-Za-z]:\/)/, '')
    seen.reads.push(path)
    const text = seen.texts.get(path)
    if (text === undefined) return { deny: `ENOENT: ${e.path}` }

    return { value: text }
  })
  on('session.usage', async () => {
    await usageGate

    return { value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        tokens: seen.tokens,
        window: 1_000_000,
        breakdown: { autoCompactThreshold: 300_000 },
      },
    } } as never
  })
  on('agent.list', async () => {
    if (seen.isListRejecting) throw new Error('agent.list rejected')
    await listGate

    return { value: seen.agents } as never
  })
  on('session.id', () => ({ value: `session-${sessions}` }))
  on('fs.stat', (_$, e) => {
    // The engine resolves a path that isn't absolute on this host against the cwd; on Linux, C:\… is one.
    const mtimeMs = seen.files.get(slashed(e.path).replace(/^.*?(?=[A-Za-z]:\/)/, ''))
    if (mtimeMs === undefined) return { deny: `ENOENT: ${e.path}` }

    const stat: FsStat = { kind: 'file', size: 1, mtimeMs, isLink: false }

    return { value: stat }
  })
  on('ui.toast', (_$, e) => {
    seen.toasts.push(String((e as { text: string }).text))
    return { value: undefined } as never
  })
  on('command.run', async (_$, e) => {
    if (isInTurn) {
      throw new Error('command.run inside a hook the turn is waiting on')
    }
    seen.commands.push(e.command)
    seen.args.push(e.args)
    if (e.command === 'clear' && seen.clear === 'rejected') throw new Error('clear rejected')
    if (e.command === 'handoff' && seen.isHandoffRejecting) {
      if (seen.holdMs > 0) await clock.sleep(seen.holdMs)
      throw new Error('handoff rejected')
    }
    if (e.command === 'handoff') queuedHandoff = e.args
    if (e.command === 'clear' && seen.clear === 'new') {
      const sessionId = `session-${sessions}`
      sessions += 1
      await $.session.end({ reason: 'clear', sessionId, resume: { id: sessionId } })
      if (seen.holdMs > 0) await clock.sleep(seen.holdMs)
    }
    return { text: '' } as never
  })
  on('prompt.submit', async (_$, e) => {
    // A queued /handoff's own prompt: not a submit the tests count.
    const unchanged = { text: e.text }
    if (e.command) return unchanged

    const isPlugin = e.origin.kind === 'plugin'
    const asUser = e.origin.kind === 'plugin' ? e.origin.asUser : undefined
    seen.submits.push({ text: e.text, origin: e.origin.kind, asUser })
    if (asUser && seen.holdMs > 0) await clock.sleep(seen.holdMs)
    if (isPlugin && !asUser && seen.pingHoldMs > 0) await clock.sleep(seen.pingHoldMs)
    if (isPlugin && seen.isRejecting) throw new Error('submit rejected')
    if (isPlugin && seen.drop !== undefined) return { drop: seen.drop }

    return unchanged
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('classic.Stop', () => ({}))

  // The Stop event before a turn's end, with the background work it reports.
  async function stop(tasks: readonly object[], agentId?: string): Promise<void> {
    await $.classic.Stop({ stop_hook_active: false, background_tasks: tasks, agent_id: agentId } as never)
  }

  // A file written now, during the turn about to run, or `ageMs` before it.
  function write(path: string, ageMs = 0) {
    seen.files.set(slashed(path), clock.now() - ageMs)
  }

  // The queued /handoff's prompt entering, as the engine runs it once idle.
  async function enterQueuedHandoff(): Promise<void> {
    const args = queuedHandoff
    queuedHandoff = undefined
    if (args === undefined) return

    const command = { name: 'handoff', args }
    const origin = { kind: 'plugin', name: 'handoff-trigger' } as const
    await $.prompt.submit({ text: `/handoff ${args}`, wait: false, origin, command })
  }

  async function startTurn() {
    await enterQueuedHandoff()
    await $.turn.start({ text: '', turnId: 't' })
  }

  // An agent's notice that starts a turn of its own ahead of a queued /handoff.
  async function noticeTurn(answer = 'ok'): Promise<void> {
    const origin = { kind: 'task-notification' } as const
    await $.prompt.submit({ text: 'Agent finished.', wait: false, origin })
    await $.turn.start({ text: 'Agent finished.', turnId: 'n' })
    await completeTurn({ turnId: 'n', answer })
  }

  async function completeTurn(extra: Partial<TurnCompleteInput> = {}) {
    isInTurn = true
    try {
      await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer', ...extra } as TurnCompleteInput)
    } finally {
      isInTurn = false
    }
    await clock.settle()
  }

  async function endTurn(extra: Partial<TurnCompleteInput> = {}) {
    await startTurn()
    await completeTurn(extra)
  }

  async function type(text: string, turnId?: string): Promise<PromptSubmitResult> {
    return $.prompt.submit({ text, wait: false, origin: { kind: 'composer' }, turnId })
  }

  async function idle() {
    await clock.advance(WAKE_MS)
  }

  // A handoff turn (which does not arm), then a full TTL with nobody there.
  async function goCold() {
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
    await clock.advance(TTL_MS)
  }

  // Composer submits that reached the world: prompts the mod passed.
  function passed() {
    return seen.submits.filter(submit => submit.origin === 'composer').map(submit => submit.text)
  }

  function resubmits() {
    return seen.submits.filter(submit => submit.asUser).map(submit => submit.text)
  }

  // PINGS (2) wakes that ping, each ping answered by its turn, then the
  // handoff wake.
  async function idleUntilHandoff() {
    for (let wake = 0; wake < 3; wake += 1) {
      await endTurn()
      await idle()
    }
  }

  // Framed submits of PING_TEXT: how many wakes pinged.
  function pings() {
    return seen.submits.filter(isPing).length
  }

  function holdUsage() {
    let release = () => {}
    usageGate = new Promise<void>(resolve => {
      release = resolve
    })

    return release
  }

  function holdList(): () => void {
    let release = () => {}
    listGate = new Promise<void>(resolve => {
      release = resolve
    })

    return release
  }

  function holdReads(): () => void {
    let release = () => {}
    readGate = new Promise<void>(resolve => {
      release = resolve
    })

    return release
  }

  // A handoff at `path` whose Standing grants start with `grants`, and the
  // person's continue prompt naming it: the session is continued from it.
  async function grant(path = HANDOFF, grants = GRANTED): Promise<void> {
    seen.texts.set(slashed(path), handoffText(grants))
    await type(`Continue from the handoff in ${path}: read it, then go on.`)
  }

  // 0.67 of a 300,000 compaction window: past BOUNDARY_SHARE (0.6), under
  // register.ts's 80% nudge, whose toast would join the mod's.
  function full(): void {
    seen.setting = 300_000
    seen.tokens = 200_000
  }

  return { clock, seen, write, startTurn, completeTurn, endTurn, noticeTurn, stop, type, idle, idleUntilHandoff, pings, goCold, passed, resubmits, holdUsage, holdList, holdReads, grant, full }
}

function agent(id: string, status: AgentInfo['status']): AgentInfo {
  return { id, status, type: 'general-purpose', description: `task ${id}` }
}

// The idle and boundary /handoff args: the agent lines, HANDOFF_ARGS last, no marker.
function args(...lines: string[]): string {
  return [...lines, HANDOFF_ARGS].join('\n')
}

function handoffText(grants: string): string {
  return `# Handoff\n\n## Standing grants\n${grants}\n\n## Next step\nGo on.\n`
}

// What continueFresh submits for a prompt the cold path dropped.
function resubmit(text: string) {
  return `Continue from the handoff in ${HANDOFF}: read it and run its Verify command, then\n`
    + `act on my new request below. It overrides the handoff's Next step.\n\n${text}`
}

function failed(text: string) {
  return `Couldn't continue from the handoff. Your prompt: ${text}`
}

function slashed(path: string) {
  return path.replaceAll('\\', '/')
}

function isPing(submit: Submit) {
  const isPingText = submit.text === PING_TEXT || submit.text === WORK_PING_TEXT
  return isPingText && submit.origin === 'plugin' && submit.asUser === undefined
}

test('an answer turn at MIN_TOKENS arms the idle wake; below it, nothing', async ($, on) => {
  const { seen, endTurn, idle, pings } = world($, on)

  seen.tokens = 49_999
  await endTurn()
  await idle()
  expect(pings()).toBe(0)

  seen.tokens = 50_000
  await endTurn()
  await idle()
  expect(pings()).toBe(1)
})

test('a reply naming a handoff written before the turn is not a handoff', async ($, on) => {
  const { write, endTurn, idle, pings } = world($, on)

  write(HANDOFF, 1)
  await endTurn({ answer: `Continue from ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(1)
})

test('a fresh handoff counts in its ~/ and C:\\ spellings, and the turn does not arm', async ($, on) => {
  const { write, endTurn, idle, pings } = world($, on)

  write(`${HOME}/.claude/handoffs/a.md`)
  await endTurn({ answer: 'Handoff written to ~/.claude/handoffs/a.md' })
  await idle()
  expect(pings()).toBe(0)

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(0)
})

test('a /clear (session.end) cancels the armed wake', async ($, on) => {
  const { endTurn, idle, pings } = world($, on)

  await endTurn()
  await $.session.end({ reason: 'clear', sessionId: 'session-0', resume: { id: 'session-0' } })
  await idle()
  expect(pings()).toBe(0)
})

test('turn.start cancels the armed wake', async ($, on) => {
  const { endTurn, startTurn, idle, pings } = world($, on)

  await endTurn()
  await startTurn()
  await idle()
  expect(pings()).toBe(0)
})

test('a prompt typed into the handoff turn: no handoff recorded, the turn arms', async ($, on) => {
  const { write, startTurn, completeTurn, type, idle, pings } = world($, on)

  await startTurn()
  write(HANDOFF)
  await type('also check the tests', 't')
  await completeTurn({ answer: `Handoff written to ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(1)
})

test('a /handoff turn naming a fresh path does not arm', async ($, on) => {
  const { seen, write, endTurn, idle, pings } = world($, on)

  seen.tokens = 273_000 // 91%: register.ts only nudges now
  await endTurn()
  expect(seen.commands).toEqual([])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(0)
})

test('a path in **…**, (…) or a markdown link is found without the markup', async ($, on) => {
  const { write, endTurn, idle, pings } = world($, on)
  const replies = [
    `Handoff: **${HANDOFF}**`,
    `Handoff written (${HANDOFF}).`,
    `See [the handoff](~/.claude/handoffs/2026-10-08-1200-task.md).`,
  ]

  for (const answer of replies) {
    write(HANDOFF)
    await endTurn({ answer })
    await idle()
  }
  expect(pings()).toBe(0)
})

test('idle wakes ping, ping, then run /handoff once; each ping turn re-arms, the handoff turn clears and continues hands-free', async ($, on) => {
  const { seen, write, endTurn, idle, pings, resubmits } = world($, on)

  await endTurn()
  await idle()
  expect(pings()).toBe(1)

  await endTurn() // the ping's own turn
  await idle()
  expect(pings()).toBe(2)
  expect(seen.commands).toEqual([])

  await endTurn()
  await idle()
  expect(seen.commands).toEqual(['handoff'])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(2)
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])
})

test('a prompt typed into the idle /handoff turn: no hands-free /clear', async ($, on) => {
  const { seen, write, startTurn, completeTurn, type, idleUntilHandoff } = world($, on)

  await idleUntilHandoff()
  await startTurn()
  write(HANDOFF)
  await type('x', 't')
  await completeTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
})

test('the idle /handoff turn ending aborted or in error: no hands-free /clear', async ($, on) => {
  const { seen, write, endTurn, type, idleUntilHandoff } = world($, on)

  for (const reason of ['aborted', 'error'] as const) {
    await type('back again')
    await idleUntilHandoff()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}`, reason })
  }
  expect(seen.commands).toEqual(['handoff', 'handoff'])
})

test('an idle /clear that keeps the session: toast with the paste line, no submit; a cold prompt then takes the cold path', async ($, on) => {
  const { clock, seen, write, endTurn, type, idleUntilHandoff, resubmits } = world($, on)

  seen.clear = 'stuck'
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(seen.toasts.at(-1)).toBe(CONTINUE_FAILED)
  expect(resubmits()).toEqual([])

  seen.clear = 'new'
  await clock.advance(TTL_MS)
  await type('next')
  await clock.settle()
  expect(resubmits()).toEqual([resubmit('next')])
})

test('a continue prompt dropped after a good clear: toast with the paste line, and the cap stays unused', async ($, on) => {
  const { seen, write, endTurn, idleUntilHandoff, resubmits } = world($, on)

  await idleUntilHandoff()
  seen.drop = 'nope'
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(seen.toasts.at(-1)).toBe(CONTINUE_FAILED)

  // Set, it drops the pings too.
  seen.drop = undefined
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE, CONTINUE])
})

test('the cap: a second idle cycle after a hands-free continue stops at /handoff; a cold prompt then takes the cold path', async ($, on) => {
  const { clock, seen, write, endTurn, type, idleUntilHandoff, resubmits } = world($, on)

  for (let cycle = 0; cycle < 2; cycle += 1) {
    await idleUntilHandoff()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  }
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff'])

  await clock.advance(TTL_MS)
  await type('back')
  await clock.settle()
  expect(resubmits().at(-1)).toBe(resubmit('back'))
})

test('a person prompt between idle cycles resets the cap: the next idle /handoff continues hands-free again', async ($, on) => {
  const { seen, write, endTurn, type, idleUntilHandoff } = world($, on)

  for (let cycle = 0; cycle < 2; cycle += 1) {
    await idleUntilHandoff()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
    await type('hi')
  }
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff', 'clear'])
})

test('a warm person prompt or a / command after the idle /handoff turn, before the tick: no hands-free /clear', async ($, on) => {
  const { clock, seen, write, startTurn, type, idleUntilHandoff } = world($, on)

  for (const text of ['wait', '/cost']) {
    await type('back again')
    await idleUntilHandoff()
    await startTurn()
    write(HANDOFF)
    // Not completeTurn: it settles the clock, and the tick must wait.
    await $.turn.complete({ answer: `Handoff written to ${HANDOFF}`, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
    await type(text)
    await clock.settle()
  }
  expect(seen.commands).toEqual(['handoff', 'handoff'])
})

test('a queued turn starting after the idle /handoff turn, before the tick: no hands-free /clear', async ($, on) => {
  const { clock, seen, write, startTurn, idleUntilHandoff } = world($, on)

  await idleUntilHandoff()
  await startTurn()
  write(HANDOFF)
  await $.turn.complete({ answer: `Handoff written to ${HANDOFF}`, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await startTurn()
  await clock.settle()
  expect(seen.commands).toEqual(['handoff'])
})

test('a person prompt landing during the idle /clear: no continue behind it, a toast with the paste line, and the cap stays unused', async ($, on) => {
  const { clock, seen, write, startTurn, endTurn, type, idleUntilHandoff, passed, resubmits } = world($, on)

  await idleUntilHandoff()
  await startTurn()
  write(HANDOFF)
  seen.holdMs = 1000
  await $.turn.complete({ answer: `Handoff written to ${HANDOFF}`, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await clock.advance(1)
  await type('hello')
  await clock.advance(2000)
  expect(passed()).toEqual(['hello'])
  expect(resubmits()).toEqual([])
  expect(seen.toasts.at(-1)).toBe(CONTINUE_FAILED)

  seen.holdMs = 0
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])
})

test('an idle /handoff that rejects: a later turn naming a fresh handoff runs no /clear', async ($, on) => {
  const { seen, write, endTurn, idleUntilHandoff } = world($, on)

  seen.isHandoffRejecting = true
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
})

test('a person prompt after the idle /handoff ran, before its turn starts: that turn naming a fresh handoff runs no /clear', async ($, on) => {
  const { seen, write, endTurn, type, idleUntilHandoff, resubmits } = world($, on)

  await idleUntilHandoff()
  await type('wait')
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
  expect(resubmits()).toEqual([])
})

test('a person prompt after the boundary /handoff ran, before its turn starts: that turn naming a fresh handoff runs no /clear', async ($, on) => {
  const { seen, write, endTurn, type, resubmits, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  await type('wait')
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
  expect(resubmits()).toEqual([])
})

test('a /clear (session.end) after the idle /handoff ran, before its turn starts: that turn naming a fresh handoff runs no /clear', async ($, on) => {
  const { seen, write, endTurn, idleUntilHandoff, resubmits } = world($, on)

  await idleUntilHandoff()
  await $.session.end({ reason: 'clear', sessionId: 'session-0', resume: { id: 'session-0' } })
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
  expect(resubmits()).toEqual([])
})

test('a handoff whose path is missed does not re-arm; a person prompt clears that', async ($, on) => {
  const { seen, endTurn, type, idle, idleUntilHandoff, pings } = world($, on)

  await idleUntilHandoff()
  await endTurn({ answer: 'Handoff written somewhere' })
  await idle()
  expect(pings()).toBe(2)
  expect(seen.commands).toEqual(['handoff'])

  await type('back again')
  await endTurn()
  await idle()
  expect(pings()).toBe(3)
})

test('a person prompt after one ping resets the count: the next spell pings twice again', async ($, on) => {
  const { seen, endTurn, type, idle, pings } = world($, on)

  await endTurn()
  await idle()
  await endTurn()
  await type('back again')
  for (let wake = 0; wake < 2; wake += 1) {
    await endTurn()
    await idle()
  }
  expect(pings()).toBe(3)
  expect(seen.commands).toEqual([])
})

test('a ping dropped for another reason runs /handoff on the same wake', async ($, on) => {
  const { seen, endTurn, idle, pings } = world($, on)

  seen.drop = 'other'
  await endTurn()
  await idle()
  expect(pings()).toBe(1)
  expect(seen.commands).toEqual(['handoff'])
})

test('a rejected ping runs /handoff with the agent lines and HANDOFF_ARGS on the same wake', async ($, on) => {
  const { seen, endTurn, idle } = world($, on)

  seen.isRejecting = true
  await endTurn()
  await idle()
  expect(seen.submits.length).toBe(1)
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.args).toEqual([args('No agents.')])
})

test('pings are framed PING_TEXT submits and pass the mod without resetting the count', async ($, on) => {
  const { seen, idleUntilHandoff } = world($, on)
  const work: Submit = { text: WORK_PING_TEXT, origin: 'plugin', asUser: undefined }
  const ping: Submit = { text: PING_TEXT, origin: 'plugin', asUser: undefined }

  await idleUntilHandoff()
  expect(seen.submits).toEqual([work, ping])
  expect(seen.commands).toEqual(['handoff'])
})

test('the first wake submits the work ping, the second the keepalive ping', async ($, on) => {
  const { seen, endTurn, idle } = world($, on)
  await endTurn(); await idle()
  expect(seen.submits.map(s => s.text)).toEqual([WORK_PING_TEXT])
  await endTurn(); await idle()
  expect(seen.submits.map(s => s.text)).toEqual([WORK_PING_TEXT, PING_TEXT])
})

test('a ping dropped by cold-cache, bare or prefixed, ends the spell with no /handoff', async ($, on) => {
  const { seen, endTurn, type, idle, pings } = world($, on)

  for (const drop of ['Prompt cache expired: x', 'Hook blocked: Prompt cache expired: x']) {
    seen.drop = drop
    await type('back again')
    await endTurn()
    await idle()
    await endTurn()
    await idle()
  }
  expect(pings()).toBe(2)
  expect(seen.commands).toEqual([])
})

test('a person prompt with no turn.start while armed: the wake sends nothing', async ($, on) => {
  const { seen, endTurn, type, idle, pings } = world($, on)

  await endTurn()
  await type('queued while idle')
  await idle()
  expect(pings()).toBe(0)
  expect(seen.commands).toEqual([])
})

test('the idle /handoff runs with the agent lines and HANDOFF_ARGS', async ($, on) => {
  const { seen, idleUntilHandoff } = world($, on)

  await idleUntilHandoff()
  expect(seen.args).toEqual([args('No agents.')])
})

test('a ping turn ending in error runs /handoff on the next tick; ending aborted, nothing', async ($, on) => {
  const { seen, endTurn, type, idle, pings } = world($, on)

  await endTurn()
  await idle()
  await endTurn({ reason: 'error' }) // the ping's own turn
  expect(pings()).toBe(1)
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.args).toEqual([args('No agents.')])

  await type('back again')
  await endTurn()
  await idle()
  await endTurn({ reason: 'aborted' }) // a person interrupted the ping's turn
  await idle()
  expect(pings()).toBe(2)
  expect(seen.commands).toEqual(['handoff'])
})

test('a ping turn failing after the cache went cold runs no /handoff (the sleep guard)', async ($, on) => {
  const { clock, seen, startTurn, completeTurn, endTurn, idle, pings } = world($, on)

  await endTurn()
  await idle()
  await startTurn() // the ping's own turn, 10 minutes long
  await clock.advance(10 * 60_000)
  await completeTurn({ reason: 'error' })
  await clock.advance(0)
  expect(pings()).toBe(1)
  expect(seen.commands).toEqual([])
})

test('a ping queued behind a person turn re-arms once: one /handoff, no loop', async ($, on) => {
  const { seen, endTurn, type, idle, pings } = world($, on)

  await endTurn()
  await idle()
  await type('typed as the ping went out')
  await endTurn() // the person's turn
  await endTurn() // the queued ping's turn
  for (let wake = 0; wake < 3; wake += 1) {
    await idle()
    await endTurn()
  }
  await idle()
  expect(pings()).toBe(3)
  expect(seen.commands).toEqual(['handoff'])
})

test('a warm prompt passes untouched, even with a handoff', async ($, on) => {
  const { clock, seen, write, endTurn, type, passed } = world($, on)

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await clock.advance(TTL_MS - 1)
  const result = await type('next step')
  await clock.settle()
  expect(result.drop).toBeUndefined()
  expect(passed()).toEqual(['next step'])
  expect(seen.commands).toEqual([])
})

test('a cold prompt with a handoff is dropped, then /clear and an asUser resubmit carry the path and the prompt', async ($, on) => {
  const { clock, seen, type, goCold, passed, resubmits } = world($, on)

  await goCold()
  expect(await type('fix the bug')).toEqual({ drop: COLD_DROP })
  await clock.settle()
  expect(seen.commands).toEqual(['clear'])
  expect(resubmits()).toEqual([resubmit('fix the bug')])
  expect(passed()).toEqual([])
  expect(seen.toasts).toEqual([])
})

test('/ commands, attachments and non-person prompts pass a cold handoff untouched', async ($, on) => {
  const { clock, seen, type, goCold, passed } = world($, on)

  await goCold()
  await type('/context')
  await $.prompt.submit({ text: 'see the image', wait: false, origin: { kind: 'composer' }, attachments: [{ type: 'image' }] })
  await $.prompt.submit({ text: 'from a peer', wait: false, origin: { kind: 'peer' } })
  await clock.settle()
  expect(passed()).toEqual(['/context', 'see the image'])
  expect(seen.submits.map(submit => submit.text)).toContain('from a peer')
  expect(seen.commands).toEqual([])
  expect(await type('fix the bug')).toEqual({ drop: COLD_DROP })
})

test('a turn without a handoff after a handoff turn: a later cold prompt passes', async ($, on) => {
  const { clock, seen, write, endTurn, type, passed } = world($, on)

  seen.tokens = 1_000 // no wake
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await endTurn()
  await clock.advance(TTL_MS)
  await type('back again')
  await clock.settle()
  expect(passed()).toEqual(['back again'])
  expect(seen.commands).toEqual([])
})

test('a manual /handoff 55 min after the answer moves lastResponseAt: a prompt at 70 min is warm', async ($, on) => {
  const { clock, seen, write, endTurn, type, passed } = world($, on)

  seen.tokens = 1_000 // no wake
  await endTurn()
  await clock.advance(55 * 60_000)
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await clock.advance(15 * 60_000)
  await type('back again')
  await clock.settle()
  expect(passed()).toEqual(['back again'])
  expect(seen.commands).toEqual([])
})

test('a user /clear (session.end) forgets the handoff: a later cold prompt passes', async ($, on) => {
  const { clock, seen, write, endTurn, type, passed } = world($, on)

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await $.session.end({ reason: 'clear', sessionId: 'session-0', resume: { id: 'session-0' } })
  await clock.advance(TTL_MS)
  await type('back again')
  await clock.settle()
  expect(passed()).toEqual(['back again'])
  expect(seen.commands).toEqual([])
})

test('re-sends while the cold path is pending are dropped and appended once: one resubmit', async ($, on) => {
  const { clock, seen, type, goCold, passed, resubmits } = world($, on)

  await goCold()
  expect(await type('fix the bug')).toEqual({ drop: COLD_DROP })
  expect(await type('fix the bug')).toEqual({ drop: PENDING_DROP })
  expect(await type('/also the tests')).toEqual({ drop: PENDING_DROP })
  await clock.settle()
  expect(resubmits()).toEqual([resubmit('fix the bug\n\n/also the tests')])
  expect(seen.commands).toEqual(['clear'])
  expect(passed()).toEqual([])
})

test('the same prompt re-sent within DUP_MS of the resubmit is dropped; after it, it passes', async ($, on) => {
  const { clock, type, goCold, passed, resubmits } = world($, on)

  await goCold()
  await type('fix the bug')
  await clock.settle()
  expect(await type(' fix the bug ')).toEqual({ drop: RESENT_DROP })
  await clock.advance(5 * 60_000)
  await type('fix the bug')
  expect(resubmits().length).toBe(1)
  expect(passed()).toEqual(['fix the bug'])
})

test('a /clear that keeps the session id, or rejects: toast with the prompt, no resubmit, pending cleared', async ($, on) => {
  const { clock, seen, type, goCold, passed, resubmits } = world($, on)

  for (const clear of ['stuck', 'rejected'] as const) {
    seen.clear = clear
    await goCold()
    await type('fix the bug')
    await clock.settle()
    await type('again')
  }
  expect(seen.toasts).toEqual([failed('fix the bug'), failed('fix the bug')])
  expect(resubmits()).toEqual([])
  expect(passed()).toEqual(['again', 'again'])
})

test('a resubmit dropped beneath: toast with the prompt, and a re-send is not a duplicate', async ($, on) => {
  const { clock, seen, type, goCold, passed, resubmits } = world($, on)

  seen.drop = 'blocked'
  await goCold()
  await type('fix the bug')
  await clock.settle()
  expect(resubmits()).toEqual([resubmit('fix the bug')])
  expect(seen.toasts).toEqual([failed('fix the bug')])
  await type('fix the bug')
  expect(passed()).toEqual(['fix the bug'])
})

test('a re-send while the resubmit is in flight is a duplicate, not appended', async ($, on) => {
  const { clock, seen, type, goCold, resubmits } = world($, on)

  seen.holdMs = 1_000
  await goCold()
  await type('fix the bug')
  await clock.advance(1_000) // the /clear
  expect(await type('fix the bug')).toEqual({ drop: RESENT_DROP })
  await clock.advance(1_000)
  expect(resubmits()).toEqual([resubmit('fix the bug')])
  expect(seen.toasts).toEqual([])
})

test('a re-send while /clear runs is appended: pending outlives the session.end', async ($, on) => {
  const { clock, seen, type, goCold, resubmits } = world($, on)

  seen.holdMs = 1_000
  await goCold()
  await type('fix the bug')
  await clock.settle()
  expect(await type('and the tests')).toEqual({ drop: PENDING_DROP })
  await clock.advance(2_000)
  expect(resubmits()).toEqual([resubmit('fix the bug\n\nand the tests')])
})

test('a / command typed during an idle wait leaves the wake in place', async ($, on) => {
  const { clock, endTurn, type, pings } = world($, on)

  await endTurn()
  await clock.advance(10 * 60_000)
  await type('/context')
  await clock.advance(WAKE_MS - 10 * 60_000)
  expect(pings()).toBe(1)
})

test('a turn starting while the last one settles cancels that wake: no ping inside the running turn', async ($, on) => {
  const { clock, startTurn, completeTurn, holdUsage, idle, pings } = world($, on)

  await startTurn()
  const release = holdUsage()
  const completing = completeTurn()
  await clock.settle()
  await startTurn() // the next turn, still running at the wake
  release()
  await completing
  await idle()
  expect(pings()).toBe(0)
})

test('two turns settling together arm one wake: one ping on the first wake', async ($, on) => {
  const { clock, startTurn, completeTurn, holdUsage, idle, pings } = world($, on)

  await startTurn()
  const release = holdUsage()
  const first = completeTurn()
  await clock.settle()
  await startTurn()
  const second = completeTurn()
  await clock.settle()
  release()
  await Promise.all([first, second])
  await idle()
  expect(pings()).toBe(1)
})

test('an idle /handoff that rejects shows a toast', async ($, on) => {
  const { seen, idleUntilHandoff } = world($, on)

  seen.isHandoffRejecting = true
  await idleUntilHandoff()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.toasts.at(-1)).toBe('Idle: /handoff could not run')
})

test('the same prompt sent again after the resubmitted turn answered passes', async ($, on) => {
  const { clock, endTurn, type, goCold, passed } = world($, on)

  await goCold()
  await type('continue')
  await clock.settle()
  await endTurn() // the resubmit's turn
  await clock.advance(2 * 60_000)
  expect((await type('continue')).drop).toBeUndefined()
  expect(passed()).toEqual(['continue'])
})

test('the idle /handoff turn ending in error runs no second /handoff', async ($, on) => {
  const { seen, endTurn, idle, idleUntilHandoff } = world($, on)

  await idleUntilHandoff()
  await endTurn({ reason: 'error' }) // the /handoff's own turn
  await idle()
  expect(seen.commands).toEqual(['handoff'])
})

test('a subagent turn leaves the idle state alone: no handoff recorded, no failed ping', async ($, on) => {
  const { seen, write, endTurn, completeTurn, idle, pings } = world($, on)

  await endTurn()
  write(HANDOFF)
  await completeTurn({ answer: `Handoff written to ${HANDOFF}`, agentId: 'sub-1' })
  await idle()
  expect(pings()).toBe(1)

  await completeTurn({ reason: 'error', agentId: 'sub-1' })
  expect(seen.commands).toEqual([])
})

test('a ping turn ending in refusal runs /handoff on the next tick', async ($, on) => {
  const { seen, endTurn, idle } = world($, on)

  await endTurn()
  await idle()
  await endTurn({ reason: 'refusal', refusal: { category: null, explanation: null } }) // the ping's own turn
  expect(seen.commands).toEqual(['handoff'])
})

test('a prompt typed into a turn past the TTL since a handoff passes: no /clear mid-turn', async ($, on) => {
  const { clock, seen, write, startTurn, endTurn, type, passed, resubmits } = world($, on)

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  await clock.advance(50 * 60_000)
  await type('implement the parser')
  await startTurn()
  await clock.advance(11 * 60_000)
  const result = await type('also add a test', 't')
  await clock.settle()
  expect(result.drop).toBeUndefined()
  expect(passed()).toEqual(['implement the parser', 'also add a test'])
  expect(seen.commands).toEqual([])
  expect(resubmits()).toEqual([])
})

test('the same prompt sent again after the resubmitted turn ended in error or aborted passes', async ($, on) => {
  const { clock, type, goCold, endTurn, passed } = world($, on)

  for (const reason of ['error', 'aborted'] as const) {
    await goCold()
    await type('fix the bug')
    await clock.settle()
    await endTurn({ reason }) // the resubmit's turn
    expect((await type('fix the bug')).drop).toBeUndefined()
  }
  expect(passed()).toEqual(['fix the bug', 'fix the bug'])
})

test('a person prompt while the ping is in flight: a ping dropped for another reason runs no /handoff', async ($, on) => {
  const { clock, seen, endTurn, type, idle, pings } = world($, on)

  seen.drop = 'other'
  seen.pingHoldMs = 1_000
  await endTurn()
  await idle()
  await type('back again')
  await clock.advance(1_000)
  expect(pings()).toBe(1)
  expect(seen.commands).toEqual([])
})

test('a cold Remote Control (bridge) prompt with a handoff takes the cold path', async ($, on) => {
  const { clock, seen, goCold, passed, resubmits } = world($, on)

  await goCold()
  const result = await $.prompt.submit({ text: 'from phone', wait: false, origin: { kind: 'bridge' } })
  await clock.settle()
  expect(result).toEqual({ drop: COLD_DROP })
  expect(seen.commands).toEqual(['clear'])
  expect(resubmits()).toEqual([resubmit('from phone')])
  expect(passed()).toEqual([])
})

test('two completions parked together with no turn.start between arm one wake', async ($, on) => {
  const { clock, startTurn, completeTurn, holdUsage, idle, pings } = world($, on)

  await startTurn()
  const release = holdUsage()
  const first = completeTurn()
  await clock.settle()
  const second = completeTurn()
  await clock.settle()
  release()
  await Promise.all([first, second])
  await idle()
  expect(pings()).toBe(1)
})

// --- Handoff at the turn boundary ---

test('(a) a granted turn end past 60% runs /handoff at once, no ping; its turn clears and continues, and the chain counts it', async ($, on) => {
  const { seen, write, endTurn, idleUntilHandoff, pings, resubmits, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.args).toEqual([args('No agents.')])
  expect(seen.toasts).toEqual([BOUNDARY_TOAST])
  expect(pings()).toBe(0)

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])

  // Chain count 1: the idle path's one continue per person prompt is spent.
  seen.tokens = 100_000
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff'])
})

for (const type of ['shell', 'subagent', 'workflow'] as const) {
  test(`a granted turn past 60% that ends while a ${type} runs only waits: no /handoff, the idle wake arms; the turn end after it hands off`, async ($, on) => {
    const { seen, startTurn, completeTurn, idle, pings, stop, grant, full } = world($, on)

    await grant()
    full()
    await startTurn()
    await stop([{ id: 'b1', type, status: 'running', description: 'still going' }])
    await completeTurn()
    expect(seen.commands).toEqual([])
    await idle()
    expect(pings()).toBe(1)

    // The work's notice starts a turn; nothing runs at its end.
    await $.prompt.submit({ text: 'Done.', wait: false, origin: { kind: 'task-notification' } })
    await startTurn()
    await stop([])
    await completeTurn()
    expect(seen.commands).toEqual(['handoff'])
  })
}

for (const { share, tokens, commands } of [
  { share: 'past 60%', tokens: 200_000, commands: ['handoff', 'clear', 'handoff', 'clear'] },
  { share: 'under 60%', tokens: 100_000, commands: ['handoff', 'clear', 'handoff'] },
]) {
  test(`a granted session ${share}, continued once, that waits for work until the idle /handoff: ${commands.join(', ')}`, async ($, on) => {
    const { seen, write, startTurn, completeTurn, endTurn, idle, stop, grant, full } = world($, on)

    await grant()
    full()
    await endTurn()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
    expect(seen.commands).toEqual(['handoff', 'clear'])

    seen.tokens = tokens
    for (let wake = 0; wake < 3; wake += 1) {
      await startTurn()
      await stop([{ id: 'b1', type: 'shell', status: 'running', description: 'still going' }])
      await completeTurn()
      await idle()
    }
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
    expect(seen.commands).toEqual(commands)
  })
}

test('running work is known for its own turn only: a later turn that ends with no Stop report hands off', async ($, on) => {
  const { seen, startTurn, completeTurn, endTurn, stop, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await stop([{ id: 'b1', type: 'shell', status: 'running', description: 'still going' }])
  await completeTurn()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test("a subagent's Stop says nothing about the main turn: its running work holds no /handoff back", async ($, on) => {
  const { seen, startTurn, completeTurn, stop, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await stop([])
  await stop([{ id: 'b1', type: 'shell', status: 'running', description: 'still going' }], 'agent-1')
  await completeTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test('(a2) a Grants file pointer hands off at the boundary only when the file it names holds a grant', async ($, on) => {
  const { seen, endTurn, grant, full } = world($, on)
  const grantsFile = slashed(`${HOME}/.claude/handoffs/grants/chain.md`)

  await grant(HANDOFF, 'Grants file: ~/.claude/handoffs/grants/chain.md (read it before acting)')
  full()
  await endTurn()
  seen.texts.set(grantsFile, '\n')
  await endTurn()
  expect(seen.commands).toEqual([])
  seen.texts.set(grantsFile, `- "${GRANTED}"\n`)
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test('(b) no continuedFrom, grants that read nothing or none, or an unreadable handoff: the idle wake arms, no /handoff', async ($, on) => {
  const { seen, endTurn, type, idle, pings, grant, full } = world($, on)

  full()
  await endTurn()
  await idle()
  expect(pings()).toBe(1)

  const ungranted = ['nothing', '"nothing"', '- "Nothing."', 'none']
  for (const [i, grants] of ungranted.entries()) {
    await grant(HANDOFF, grants)
    await endTurn()
    await idle()
    expect(pings()).toBe(i + 2)
  }

  seen.texts.clear()
  await type(`Continue from the handoff in ${HANDOFF}: read it, then go on.`)
  await endTurn()
  await idle()
  expect(pings()).toBe(6)
  expect(seen.commands).toEqual([])
})

test('(c) a granted turn end under 60%: the idle wake arms, no /handoff', async ($, on) => {
  const { seen, endTurn, idle, pings, grant } = world($, on)

  await grant()
  // 0.57 of the compaction window.
  seen.setting = 300_000
  seen.tokens = 170_000
  await endTurn()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(1)
})

test('(d) six boundary continues in a row, then the seventh turn end arms the idle wake; a person prompt opens the chain again', async ($, on) => {
  const { seen, write, endTurn, type, idle, pings, resubmits, grant, full } = world($, on)

  await grant()
  full()
  for (let link = 0; link < 6; link += 1) {
    await endTurn()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  }
  expect(seen.commands).toEqual(Array(6).fill(['handoff', 'clear']).flat())
  expect(resubmits()).toEqual(Array(6).fill(CONTINUE))

  await endTurn()
  expect(seen.commands.length).toBe(12)
  await idle()
  expect(pings()).toBe(1)

  await type('back')
  await endTurn()
  expect(seen.commands.length).toBe(13)
  expect(seen.commands.at(-1)).toBe('handoff')
})

test('six boundary continues in a row, then the idle /handoff past 60%: it is written, and its turn clears and continues nothing', async ($, on) => {
  const { seen, write, endTurn, idle, resubmits, grant, full } = world($, on)
  const chain = Array(6).fill(['handoff', 'clear']).flat()

  await grant()
  full()
  for (let link = 0; link < 6; link += 1) {
    await endTurn()
    write(HANDOFF)
    await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  }
  for (let wake = 0; wake < 3; wake += 1) {
    await endTurn()
    await idle()
  }
  expect(seen.commands).toEqual([...chain, 'handoff'])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual([...chain, 'handoff'])
  expect(resubmits().length).toBe(6)
})

test('(e) fill is over autoCompactWindow when set: 190,000 tokens hand off at 300,000, not at the 1,000,000 model window', async ($, on) => {
  const { seen, endTurn, type, idle, pings, grant } = world($, on)

  await grant()
  seen.tokens = 190_000
  await endTurn()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(1)

  seen.setting = 300_000
  await type('go on')
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.toasts.at(-1)).toBe('Turn ended at 63% context: handing off')
})

test('a settings read that rejects: fill is over the model window, and the turn end still hands off', async ($, on) => {
  const { seen, endTurn, grant } = world($, on)

  seen.isSettingsRejecting = true
  await grant()
  // 0.67 of the 1,000,000 model window.
  seen.tokens = 670_000
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.toasts).toContain(BOUNDARY_TOAST)
})

test('(f) a person prompt after the boundary /handoff turn, before the tick: no /clear', async ($, on) => {
  const { clock, seen, write, startTurn, endTurn, type, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  await startTurn()
  write(HANDOFF)
  // Not completeTurn: it settles the clock, and the tick must wait.
  await $.turn.complete({ answer: `Handoff written to ${HANDOFF}`, durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await type('wait')
  await clock.settle()
  expect(seen.commands).toEqual(['handoff'])
})

test('(g) a boundary /handoff that rejects: a toast, and the idle wake arms', async ($, on) => {
  const { seen, endTurn, idle, pings, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  await grant()
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.toasts).toEqual([BOUNDARY_TOAST, 'Turn end: /handoff could not run'])
  await idle()
  expect(pings()).toBe(1)
})

test('a boundary /handoff that rejects leaves hasFired false: the ping turn re-arms, the second ping follows', async ($, on) => {
  const { seen, endTurn, idle, pings, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  await grant()
  full()
  await endTurn()
  await idle()
  expect(pings()).toBe(1)
  seen.tokens = 100_000
  await endTurn()
  await idle()
  expect(pings()).toBe(2)
})

test('a boundary /handoff that rejects: a later turn naming a fresh handoff runs no /clear', async ($, on) => {
  const { seen, write, endTurn, resubmits, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  await grant()
  full()
  await endTurn()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff'])
  expect(resubmits()).toEqual([])
})

test('a boundary /handoff that rejects after a turn started: no wake arms inside the running turn', async ($, on) => {
  const { clock, seen, startTurn, endTurn, idle, pings, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  seen.holdMs = 1_000
  await grant()
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  await startTurn()
  await clock.advance(1_000)
  expect(seen.toasts).toEqual([BOUNDARY_TOAST, 'Turn end: /handoff could not run'])
  await idle()
  expect(pings()).toBe(0)
})

test('(h) a person prompt naming ~/.claude/handoffs/x.md sets continuedFrom; session.end clears it', async ($, on) => {
  const { seen, endTurn, type, idle, pings, full } = world($, on)

  const path = slashed(`${HOME}/.claude/handoffs/x.md`)
  seen.texts.set(path, handoffText(GRANTED))
  await type('Continue from the handoff in ~/.claude/handoffs/x.md: read it, then go on.')
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.reads).toEqual(['settings', path])

  await $.session.end({ reason: 'clear', sessionId: 'session-x', resume: { id: 'session-x' } })
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.reads.length).toBe(2)
  await idle()
  expect(pings()).toBe(1)
})

test('a ~/ continue prompt whose home lookup rejects still passes; the granted turn end past 60% runs no /handoff', async ($, on) => {
  const { seen, endTurn, type, idle, pings, passed, full } = world($, on)

  const prompt = 'Continue from the handoff in ~/.claude/handoffs/x.md: read it, then go on.'
  seen.texts.set(slashed(`${HOME}/.claude/handoffs/x.md`), handoffText(GRANTED))
  seen.isEnvRejecting = true
  await type(prompt)
  expect(passed()).toEqual([prompt])
  full()
  await endTurn()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(1)
})

test('a ~/ continue prompt is taken with no home lookup: env.get rejecting only during it, the granted turn end past 60% hands off', async ($, on) => {
  const { seen, endTurn, type, passed, full } = world($, on)

  const prompt = 'Continue from the handoff in ~/.claude/handoffs/x.md: read it, then go on.'
  seen.texts.set(slashed(`${HOME}/.claude/handoffs/x.md`), handoffText(GRANTED))
  seen.isEnvRejecting = true
  await type(prompt)
  expect(passed()).toEqual([prompt])
  seen.isEnvRejecting = false
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test('(j) a keepalive ping\'s own turn ending past 60% in a granted session: no /handoff, the second ping follows', async ($, on) => {
  const { seen, endTurn, idle, pings, grant, full } = world($, on)

  await grant()
  await endTurn()
  await idle()
  expect(pings()).toBe(1)

  full()
  await endTurn() // the ping's own turn
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(2)
})

test('(l) a turn starting between the decision and the tick: no /handoff, hasFired still false, no handoff kind', async ($, on) => {
  const { clock, seen, write, startTurn, completeTurn, endTurn, idle, pings, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await startTurn()
  await clock.settle()
  expect(seen.commands).toEqual([])

  // No handoff kind: this turn names a fresh handoff and continues nothing.
  write(HANDOFF)
  seen.tokens = 100_000
  await completeTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual([])

  // hasFired false: the next answer turn arms the idle wake.
  await endTurn()
  await idle()
  expect(pings()).toBe(1)
})

test('a / command between the boundary decision and the tick: no /handoff, the idle wake arms', async ($, on) => {
  const { clock, seen, startTurn, type, idle, pings, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await type('/cost')
  await clock.settle()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(1)
})

test('two granted turn ends past 60% settling together before the tick: one /handoff', async ($, on) => {
  const { clock, seen, startTurn, holdUsage, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  const release = holdUsage()
  const done = { answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as const
  const first = $.turn.complete(done)
  await clock.settle()
  const second = $.turn.complete(done)
  await clock.settle()
  release()
  await Promise.all([first, second])
  await clock.settle()
  expect(seen.commands).toEqual(['handoff'])
  expect(seen.toasts).toEqual([BOUNDARY_TOAST])
})

test('(m) a session with no continuedFrom reads neither the setting nor a file', async ($, on) => {
  const { seen, endTurn, idle, pings, full } = world($, on)

  full()
  await endTurn()
  expect(seen.reads).toEqual([])
  await idle()
  expect(pings()).toBe(1)
})

test('(k) after the mod\'s own hands-free continue, the new session\'s first turn end past 60% runs a boundary /handoff', async ($, on) => {
  const { seen, write, endTurn, idleUntilHandoff, resubmits, full } = world($, on)

  seen.texts.set(slashed(HANDOFF), handoffText(GRANTED))
  await idleUntilHandoff()
  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(resubmits()).toEqual([CONTINUE])

  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff', 'clear', 'handoff'])
  expect(seen.toasts.at(-1)).toBe(BOUNDARY_TOAST)
})

test('a cold continue prompt that is dropped sets no continuedFrom; the mod\'s own resubmit sets the path it names', async ($, on) => {
  const { clock, seen, endTurn, type, goCold, full } = world($, on)

  const other = `${HOME}\\.claude\\handoffs\\2026-10-08-0900-other.md`
  seen.texts.set(slashed(other), handoffText(GRANTED))
  seen.texts.set(slashed(HANDOFF), handoffText(GRANTED))
  full()

  // A /clear that keeps the session: no resubmit, so only the dropped prompt could set it.
  seen.clear = 'stuck'
  await goCold()
  await type(`Continue from the handoff in ${other}: read it, then go on.`)
  await clock.settle()
  await endTurn()
  expect(seen.commands).toEqual(['clear'])
  expect(seen.reads).toEqual([])

  seen.clear = 'new'
  await goCold()
  await type(`Continue from the handoff in ${other}: read it, then go on.`)
  await clock.settle()
  await endTurn()
  expect(seen.reads).toEqual(['settings', slashed(HANDOFF)])
  expect(seen.commands).toEqual(['clear', 'clear', 'handoff'])
})

test('a granted turn ending aborted, in error or in refusal past 60%: no /handoff', async ($, on) => {
  const { seen, endTurn, grant, full } = world($, on)

  await grant()
  full()
  for (const reason of ['aborted', 'error', 'refusal'] as const) await endTurn({ reason })
  expect(seen.commands).toEqual([])
})

test('a person prompt typed into a granted turn past 60%: no /handoff, the idle wake arms', async ($, on) => {
  const { seen, startTurn, completeTurn, type, idle, pings, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await type('also this', 't')
  await completeTurn()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(1)
})

test('a boundary /handoff turn naming no fresh handoff: no /clear, and the next turn end runs no second /handoff', async ($, on) => {
  const { seen, endTurn, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  await endTurn({ answer: 'I could not write it.' })
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test('a notice turn ending ahead of the boundary /handoff turn leaves the mark: the /handoff turn clears and continues', async ($, on) => {
  const { seen, write, endTurn, noticeTurn, resubmits, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  await noticeTurn()
  expect(seen.commands).toEqual(['handoff'])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])
})

test('a notice turn ending ahead of the idle /handoff turn leaves the mark: the /handoff turn clears and continues', async ($, on) => {
  const { seen, write, endTurn, noticeTurn, idleUntilHandoff, resubmits } = world($, on)

  await idleUntilHandoff()
  await noticeTurn()
  expect(seen.commands).toEqual(['handoff'])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])
})

test('a notice turn naming a fresh handoff ahead of the /handoff turn continues nothing; the /handoff turn does', async ($, on) => {
  const { seen, write, endTurn, noticeTurn, resubmits, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  write(HANDOFF)
  await noticeTurn(`Handoff written to ${HANDOFF}`)
  expect(seen.commands).toEqual(['handoff'])
  expect(resubmits()).toEqual([])

  write(HANDOFF)
  await endTurn({ answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
})

test('a / command between the boundary decision and the tick under MIN_TOKENS: no /handoff, no wake', async ($, on) => {
  const { clock, seen, startTurn, type, idle, pings, grant } = world($, on)

  await grant()
  // 0.75 of a 40,000 compaction window, under MIN_TOKENS (50,000).
  seen.setting = 40_000
  seen.tokens = 30_000
  await startTurn()
  await $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await type('/cost')
  await clock.settle()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(0)
})

test('a boundary /handoff that rejects under MIN_TOKENS: a toast, and no wake', async ($, on) => {
  const { seen, endTurn, idle, pings, grant } = world($, on)

  seen.isHandoffRejecting = true
  await grant()
  seen.setting = 40_000
  seen.tokens = 30_000
  await endTurn()
  expect(seen.toasts).toEqual(['Turn ended at 75% context: handing off', 'Turn end: /handoff could not run'])
  await idle()
  expect(pings()).toBe(0)
})

test('a boundary /handoff that rejects after a notice turn started and ended: the idle wake arms', async ($, on) => {
  const { clock, seen, endTurn, noticeTurn, idle, pings, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  seen.holdMs = 1_000
  await grant()
  full()
  await endTurn()
  await noticeTurn()
  await clock.advance(1_000)
  expect(seen.toasts).toEqual([BOUNDARY_TOAST, 'Turn end: /handoff could not run'])
  await idle()
  expect(pings()).toBe(1)
})

test('a / command landing while a granted turn past 60% settles: no /handoff, and under MIN_TOKENS no wake either', async ($, on) => {
  const { clock, seen, startTurn, type, idle, pings, holdReads, grant } = world($, on)

  await grant()
  seen.setting = 40_000
  seen.tokens = 30_000
  await startTurn()
  const release = holdReads()
  const done = $.turn.complete({ answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' })
  await clock.settle()
  const typed = type('/cost')
  await clock.settle()
  release()
  await Promise.all([done, typed])
  await clock.settle()
  expect(seen.commands).toEqual([])
  await idle()
  expect(pings()).toBe(0)
})

test("a subagent's turn.start between the /handoff prompt and its main turn takes nothing: the /handoff turn clears and continues", async ($, on) => {
  const { seen, write, completeTurn, endTurn, resubmits, grant, full } = world($, on)

  await grant()
  full()
  await endTurn()
  expect(seen.commands).toEqual(['handoff'])
  const origin = { kind: 'plugin', name: 'handoff-trigger' } as const
  const command = { name: 'handoff', args: 'x' }
  await $.prompt.submit({ text: '/handoff x', wait: false, origin, command })
  await $.turn.start({ text: 'sub', turnId: 'a', agentId: 'agent-1' })
  await $.turn.start({ text: '', turnId: 'h' })
  write(HANDOFF)
  await completeTurn({ turnId: 'h', answer: `Handoff written to ${HANDOFF}` })
  expect(seen.commands).toEqual(['handoff', 'clear'])
  expect(resubmits()).toEqual([CONTINUE])
})

test("a subagent's turn.start while the session is idle leaves the armed wake: the ping follows", async ($, on) => {
  const { endTurn, idle, pings } = world($, on)

  await endTurn()
  await $.turn.start({ text: 'sub', turnId: 'a', agentId: 'agent-1' })
  await idle()
  expect(pings()).toBe(1)
})

test("a boundary /handoff that rejects after a subagent's turn.start with no main turn running: the idle wake arms", async ($, on) => {
  const { clock, seen, endTurn, idle, pings, grant, full } = world($, on)

  seen.isHandoffRejecting = true
  seen.holdMs = 1_000
  await grant()
  full()
  await endTurn()
  await $.turn.start({ text: 'sub', turnId: 'a', agentId: 'agent-1' })
  await clock.advance(1_000)
  expect(seen.toasts).toEqual([BOUNDARY_TOAST, 'Turn end: /handoff could not run'])
  await idle()
  expect(pings()).toBe(1)
})

test("a subagent's turn.start inside a main turn leaves that turn's start time: a handoff written before it is fresh, and the turn does not arm", async ($, on) => {
  const { clock, write, startTurn, completeTurn, idle, pings } = world($, on)
  const untilAgentStartMs = 1_000

  await startTurn()
  write(HANDOFF)
  await clock.advance(untilAgentStartMs)
  await $.turn.start({ text: 'sub', turnId: 'a', agentId: 'agent-1' })
  await completeTurn({ answer: `Handoff written to ${HANDOFF}` })
  await idle()
  expect(pings()).toBe(0)
})

// --- Agent lines on the idle and boundary /handoff ---

const DONE = { answer: 'ok', durationMs: 1, isAborted: false, turnId: 't', reason: 'answer' } as const

test('agents (a): the idle /handoff lists a running agent under its header, with no marker', async ($, on) => {
  const { seen, idleUntilHandoff } = world($, on)

  seen.agents = [agent('r1', 'running')]
  await idleUntilHandoff()
  expect(seen.args).toEqual([args(ALIVE, 'r1 · - · general-purpose · running · "task r1" · -', 'Ended agents:', 'none')])
})

test('agents (b): the boundary /handoff lists a running and a completed agent, with no marker', async ($, on) => {
  const { seen, endTurn, grant, full } = world($, on)

  seen.agents = [agent('r1', 'running'), agent('c1', 'completed')]
  await grant()
  full()
  await endTurn()
  expect(seen.args).toEqual([args(ALIVE, 'r1 · - · general-purpose · running · "task r1" · -', 'Ended agents:', 'c1 · general-purpose · completed · "task c1"')])
})

test('agents (c) idle: a rejected list read still runs the idle /handoff, with HANDOFF_ARGS alone', async ($, on) => {
  const { seen, idleUntilHandoff } = world($, on)

  seen.isListRejecting = true
  await idleUntilHandoff()
  expect(seen.args).toEqual([HANDOFF_ARGS])
})

test('agents (c) boundary: a rejected list read still runs the boundary /handoff, with HANDOFF_ARGS alone', async ($, on) => {
  const { seen, endTurn, grant, full } = world($, on)

  seen.isListRejecting = true
  await grant()
  full()
  await endTurn()
  expect(seen.args).toEqual([HANDOFF_ARGS])
})

test('agents (c1): a rejected list read on a wake with pings left still sends the ping', async ($, on) => {
  const { seen, endTurn, idle, pings } = world($, on)

  seen.isListRejecting = true
  await endTurn()
  await idle()
  expect(pings()).toBe(1)
  expect(seen.commands).toEqual([])
})

test('agents (d): a main turn starting during the boundary tick\'s list read: that tick runs nothing, the new turn\'s own tick runs /handoff', async ($, on) => {
  const { clock, seen, startTurn, completeTurn, holdList, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await $.turn.complete(DONE)
  const release = holdList()
  await clock.settle()
  // A turn no person started, as a queued notice's.
  await startTurn()
  release()
  await clock.settle()
  expect(seen.commands).toEqual([])

  await completeTurn()
  expect(seen.commands).toEqual(['handoff'])
})

test('agents (d1): a / command during the boundary tick\'s list read: no /handoff, the idle wake arms', async ($, on) => {
  const { clock, seen, startTurn, type, idle, pings, holdList, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  await $.turn.complete(DONE)
  const release = holdList()
  await clock.settle()
  await type('/cost')
  release()
  await clock.settle()
  await idle()
  expect(seen.commands).toEqual([])
  expect(pings()).toBe(1)
})

test('agents (d2): two boundary ticks of one spell both in their list reads: one /handoff', async ($, on) => {
  const { clock, seen, startTurn, holdList, grant, full } = world($, on)

  await grant()
  full()
  await startTurn()
  const release = holdList()
  await $.turn.complete(DONE)
  await $.turn.complete(DONE)
  await clock.settle()
  release()
  await clock.settle()
  expect(seen.commands).toEqual(['handoff'])
})

test('agents (e): a main turn starting during the idle wake\'s list read, pings used up: no /handoff and no ping', async ($, on) => {
  const { clock, seen, startTurn, endTurn, idle, pings, holdList } = world($, on)

  for (let wake = 0; wake < 2; wake += 1) {
    await endTurn()
    await idle()
  }
  await endTurn()
  const release = holdList()
  await idle()
  await startTurn()
  release()
  await clock.settle()
  expect(seen.commands).toEqual([])
  expect(pings()).toBe(2)
})

test('agents (e1): a / command during the idle wake\'s list read, pings used up: that wake pings, no /handoff', async ($, on) => {
  const { clock, seen, endTurn, type, idle, pings, holdList } = world($, on)

  for (let wake = 0; wake < 2; wake += 1) {
    await endTurn()
    await idle()
  }
  await endTurn()
  const release = holdList()
  await idle()
  await type('/cost')
  release()
  await clock.settle()
  expect(seen.commands).toEqual([])
  expect(pings()).toBe(3)
})

test('agents (f): the machine sleeping through the idle wake\'s list read: the clock is read after the list, so the late wake sends nothing', async ($, on) => {
  const { clock, seen, endTurn, idle, pings, holdList } = world($, on)

  await endTurn()
  const release = holdList()
  await idle()
  await clock.advance(TTL_MS)
  release()
  await clock.settle()
  expect(pings()).toBe(0)
  expect(seen.commands).toEqual([])
})
