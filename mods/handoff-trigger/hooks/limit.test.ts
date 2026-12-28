import { expect, test } from 'claude-code/testing'

import { drainKinds, isResumable, resetText, spendingUntil } from './limit'

// Real limit texts from ~/.claude/projects transcripts (`"isApiErrorMessage":true`
// lines), as the session shows them.
const WEEKLY_DATE = "You've hit your weekly limit · resets Nov 23, 7pm (Europe/Copenhagen)"
const FABLE_DATE = "You've hit your Fable limit · resets Dec 14, 7pm (Europe/Copenhagen). /model to switch models."
const WEEKLY_TIME = "You've hit your weekly limit · resets 7pm (Europe/Copenhagen)"
const PAYMENT = "Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly), or use an Anthropic API key instead"

const NOW = Date.parse('2026-12-14T12:00:00Z')

test('the three real rate-limit texts are resumable', () => {
  for (const text of [WEEKLY_DATE, FABLE_DATE, WEEKLY_TIME]) expect(isResumable('rate_limit', text)).toBe(true)
})

test('the payment text is never resumable', () => expect(isResumable('oauth_org_not_allowed', PAYMENT)).toBe(false))

test('a billing error is never resumable, even with a reset text', () => expect(isResumable('billing_error', WEEKLY_DATE)).toBe(false))

test('a rate limit with no reset time is not resumable', () => expect(isResumable('rate_limit', "You've hit your weekly limit")).toBe(false))

test('resetText takes the resets clause through the closing parenthesis', () => {
  expect(resetText(WEEKLY_DATE)).toBe('resets Nov 23, 7pm (Europe/Copenhagen)')
  expect(resetText(FABLE_DATE)).toBe('resets Dec 14, 7pm (Europe/Copenhagen)')
  expect(resetText(WEEKLY_TIME)).toBe('resets 7pm (Europe/Copenhagen)')
})

test('drainKinds keeps windows at DRAIN_AT or more, never five_hour', () => {
  const limits = [{ kind: 'five_hour', percentUsed: 99 }, { kind: 'seven_day', percentUsed: 90 }, { kind: 'seven_day_opus', percentUsed: 89 }]
  expect(drainKinds(limits, NOW)).toEqual([{ kind: 'seven_day', percentUsed: 90 }])
})

test('drainKinds waits for 97% when the reset is less than 3 hours away', () => {
  const at = (percentUsed: number, resetsAt?: string) => drainKinds([{ kind: 'seven_day', percentUsed, resetsAt }], NOW).length
  expect(at(96, '2026-12-14T14:59:00Z')).toBe(0)
  expect(at(97, '2026-12-14T14:59:00Z')).toBe(1)
  expect(at(90, '2026-12-14T15:00:00Z')).toBe(1)
  expect(at(90, '2026-12-14T11:59:00Z')).toBe(1)
  expect(at(90, 'soon')).toBe(1)
})

test('spendingUntil holds only for the one known line with a time to come', () => {
  expect(spendingUntil('spend until 2026-12-14T12:00:01Z\n', NOW)).toBe(NOW + 1000)
  expect(spendingUntil('spend until 2026-12-14T12:00:01.000Z', NOW)).toBe(NOW + 1000)
  for (const text of [undefined, '', 'spend', 'spend until 2026-12-14T12:00:00Z', 'spend until tomorrow', 'spend until 2026-12-14T19:00', 'do not spend until 2026-12-14T19:00:00Z', 'drain\nspend until 2026-12-14T19:00:00Z']) {
    expect(spendingUntil(text, NOW)).toBeUndefined()
  }
})
