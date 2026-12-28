import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countSlots, deriveState, isFinished, parseReport, toTurnState } from './desk-state.js';

const SHA = 'a'.repeat(40);
const done = { kind: 'done', branch: 'b', sha: SHA };
const ROWS = [
  // [stored, session, report, isCommitGood, expected, isPromptOpen]; isPromptOpen is false when missing
  ['queued', undefined, undefined, false, 'queued'],
  ['cancelled', 'working', done, true, 'cancelled'],
  ['started', 'blocked', done, true, 'waiting', true], // a prompt is open, whatever the report says
  ['started', 'blocked', done, true, 'ready'], // the turn has ended, although the session lists as blocked
  ['started', 'blocked', done, false, 'check'],
  ['started', 'blocked', { kind: 'failed', text: 'r' }, false, 'failed'],
  ['started', 'blocked', { kind: 'blocked', text: 'q' }, false, 'waiting'],
  ['started', 'blocked', undefined, false, 'waiting'], // it asked without writing a report
  ['started', 'working', { kind: 'blocked', text: 'q' }, false, 'working'], // an answered question does not hide the work
  ['started', 'working', done, true, 'working'], // the turn has not ended
  ['started', 'done', done, true, 'ready'],
  ['started', undefined, done, true, 'ready'], // finished, session gone
  ['started', 'done', done, false, 'check'],
  ['started', 'failed', { kind: 'blocked', text: 'q' }, false, 'failed'], // a crash is not a question
  ['started', 'failed', done, false, 'check'], // a wrong report is named before the crash
  ['started', 'stopped', undefined, false, 'failed'],
  ['started', undefined, undefined, false, 'failed'],
  ['started', 'done', { kind: 'blocked', text: 'q' }, false, 'waiting'],
  ['started', 'done', { kind: 'failed', text: 'r' }, false, 'failed'],
  ['started', 'done', undefined, false, 'stalled'],
];

describe('deriveState', () => {
  for (const [stored, session, report, isCommitGood, expected, isPromptOpen = false] of ROWS) {
    it(`${stored} / session ${session} / report ${report?.kind} / good ${isCommitGood} / prompt ${isPromptOpen} -> ${expected}`, () => {
      assert.equal(deriveState({ stored, session, isPromptOpen, report, isCommitGood }), expected);
    });
  }
});

describe('parked', () => {
  const report = { kind: 'parked', slug: 'abc', text: 't' };
  const read = (session, more = {}) => deriveState({ stored: 'started', session, isPromptOpen: false, report, isCommitGood: false, ...more });

  it('reads parked once the turn has ended, also after the desk has closed the process', () => {
    assert.deepEqual(['done', 'stopped', 'blocked'].map((session) => read(session)), ['parked', 'parked', 'parked']);
    assert.deepEqual([read('working'), read(undefined), read('done', { isPromptOpen: true })], ['working', 'failed', 'waiting']);
  });
  it('takes no working slot, but counts as open', () => {
    assert.deepEqual(countSlots(['parked', 'working']), { busy: 1, open: 2 });
  });
});

describe('toTurnState', () => {
  const question = { kind: 'blocked', text: 'q' };

  for (const [status, state, report, expected] of [
    ['idle', 'working', question, 'done'], // Claude Code guessed that more follows, for example after a handoff
    ['idle', 'working', undefined, 'working'], // a session that has just started also lists like this
    ['busy', 'working', question, 'working'],
    ['idle', 'blocked', question, 'blocked'],
    [undefined, 'stopped', question, 'stopped'],
  ]) {
    it(`${status} ${state} / report ${report?.kind} -> ${expected}`, () => {
      assert.equal(toTurnState({ status, state }, report), expected);
    });
  }

  it('has no state for a session that is not listed', () => {
    assert.equal(toTurnState(undefined, question), undefined);
  });
});

describe('isFinished', () => {
  const idle = { status: 'idle', state: 'done', pid: 1 };

  for (const [session, report, expected] of [
    [idle, done, true],
    [{ ...idle, state: 'working' }, done, true], // Claude Code guessed that more follows
    [{ ...idle, status: 'busy' }, done, false], // a background command still runs
    [{ ...idle, status: 'waiting', state: 'blocked' }, done, false], // an open prompt
    [{ state: 'done' }, done, false], // closed already
    [{ status: 'idle', state: 'done' }, done, false],
    [undefined, done, false],
    [idle, { kind: 'parked', slug: 'abc', text: 't' }, true], // nothing to do until the desk wakes it
    [idle, { kind: 'blocked', text: 'q' }, false],
    [idle, { kind: 'failed', text: 'r' }, false],
    [idle, { kind: 'unusable' }, false],
    [idle, undefined, false],
  ]) {
    it(`${JSON.stringify(session)} / report ${report?.kind} -> ${expected}`, () => {
      assert.equal(isFinished(session, report), expected);
    });
  }
});

describe('parseReport', () => {
  it('parses the three first lines, with CRLF and BOM, and nothing else', () => {
    assert.deepEqual(parseReport(`done worktree-desk-x@${SHA}\r\nsummary`), { kind: 'done', branch: 'worktree-desk-x', sha: SHA });
    assert.deepEqual(parseReport('\uFEFFblocked Which provider?\n'), { kind: 'blocked', text: 'Which provider?' });
    assert.deepEqual(parseReport('failed tests red'), { kind: 'failed', text: 'tests red' });
    assert.deepEqual(parseReport('parked login-fix needs its new form'), { kind: 'parked', slug: 'login-fix', text: 'waits for login-fix: needs its new form' });
    for (const bad of ['', 'parked', 'parked login-fix', 'parked Login needs it', 'done', 'done b@abc', `done b@${SHA} extra`, 'blocked', 'Done b', ` done b@${SHA}`, 'All good!']) {
      assert.equal(parseReport(bad), undefined, JSON.stringify(bad));
    }
  });
  it('ignores white space at the end of the first line, but not a missing text', () => {
    for (const end of [' ', '\t', '  \r\nsummary']) {
      assert.deepEqual(parseReport(`done b@${SHA}${end}`), done, JSON.stringify(end));
    }
    assert.equal(parseReport('blocked  \n'), undefined);
  });
});

describe('countSlots', () => {
  it('counts slots: waiting is open but not busy, ready and failed are neither', () => {
    assert.deepEqual(countSlots(['working', 'stalled', 'check', 'waiting', 'ready', 'failed']), { busy: 3, open: 4 });
  });
});
