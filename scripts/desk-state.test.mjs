import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { countSlots, deriveState, parseReport } from './desk-state.js';

const SHA = 'a'.repeat(40);
const done = { kind: 'done', branch: 'b', sha: SHA };
const ROWS = [
  // [stored, session, report, isCommitGood, expected]
  ['queued', undefined, undefined, false, 'queued'],
  ['cancelled', 'working', done, true, 'cancelled'],
  ['started', 'blocked', done, true, 'waiting'],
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
  for (const [stored, session, report, isCommitGood, expected] of ROWS) {
    it(`${stored} / session ${session} / report ${report?.kind} / good ${isCommitGood} -> ${expected}`, () => {
      assert.equal(deriveState({ stored, session, report, isCommitGood }), expected);
    });
  }
});

describe('parseReport', () => {
  it('parses the three first lines, with CRLF and BOM, and nothing else', () => {
    assert.deepEqual(parseReport(`done worktree-desk-x@${SHA}\r\nsummary`), { kind: 'done', branch: 'worktree-desk-x', sha: SHA });
    assert.deepEqual(parseReport('\uFEFFblocked Which provider?\n'), { kind: 'blocked', text: 'Which provider?' });
    assert.deepEqual(parseReport('failed tests red'), { kind: 'failed', text: 'tests red' });
    for (const bad of ['', 'done', 'done b@abc', `done b@${SHA} extra`, 'blocked', 'Done b', ` done b@${SHA}`, 'All good!']) {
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
