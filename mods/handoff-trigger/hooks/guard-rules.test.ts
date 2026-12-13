import { expect, test } from 'claude-code/testing'

import { isQuestionEnd, isRoutineAsk } from './guard-rules'

const q = (label: string) => ({ question: 'Which?', header: 'h', options: [{ label }, { label: 'Other' }] })

test('every question has a Recommended option → routine', () => expect(isRoutineAsk([q('A (Recommended)'), q('B (Recommended)')])).toBe(true))
test('one question without Recommended → not routine', () => expect(isRoutineAsk([q('A (Recommended)'), q('B')])).toBe(false))
test('a Recommended push is outward → not routine', () => expect(isRoutineAsk([q('push the branch (Recommended)')])).toBe(false))
test('opening a PR is outward → not routine', () => expect(isRoutineAsk([q('Open a PR (Recommended)')])).toBe(false))
test('non-array or empty → not routine', () => { for (const bad of [undefined, 'x', {}, []]) expect(isRoutineAsk(bad)).toBe(false) })
test('a tail with ❓ ends on a question', () => expect(isQuestionEnd('Done the parser.\n❓ Which name do you want?')).toBe(true))
test('"say go" ends on a question', () => expect(isQuestionEnd('Plan ready. Say go and I start.')).toBe(true))
test('❓ beside "release" is outward → not a routine question end', () => expect(isQuestionEnd('❓ Cut the release now?')).toBe(false))
test('❓ only before the last 800 chars → no', () => expect(isQuestionEnd('❓ old\n' + 'x'.repeat(900))).toBe(false))
