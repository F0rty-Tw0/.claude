// State of a desk request, derived from its stored state, its session, the worker's report and git.
//   queued     not started yet                    cancelled  dropped by the user
//   waiting    needs an answer from the user      working    the session's turn is running
//   ready      reported done, commit is good      check      reported done, commit is not good
//   failed     crashed, gone or reported failed   stalled    the turn ended without a usable report
// The checks in deriveState are ordered: the first match wins.
'use strict';

const DONE_LINE = /^done (\S+)@([0-9a-f]{40})$/;
const TEXT_LINE = /^(blocked|failed) (.*\S.*)$/;
const DEAD_SESSIONS = ['failed', 'stopped', undefined];
const BUSY_STATES = ['working', 'stalled', 'check'];
const CLOSED_STATES = ['ready', 'failed'];

function parseReport(text) {
  const [rawLine] = text.replace(/^\uFEFF/, '').split('\n', 1);
  const line = rawLine.trimEnd();
  const doneMatch = DONE_LINE.exec(line);

  if (doneMatch) {
    const [, branch, sha] = doneMatch;
    const doneReport = { kind: 'done', branch, sha };

    return doneReport;
  }

  const textMatch = TEXT_LINE.exec(line);

  if (!textMatch) return undefined;

  const [, kind, detail] = textMatch;
  const textReport = { kind, text: detail.trim() };

  return textReport;
}

function deriveState({ stored, session, report, isCommitGood }) {
  if (stored !== 'started') return stored;
  if (session === 'blocked') return 'waiting';
  if (session === 'working') return 'working';
  if (report?.kind === 'done') return isCommitGood ? 'ready' : 'check';

  const isSessionDead = DEAD_SESSIONS.includes(session);

  if (isSessionDead) return 'failed';
  if (report?.kind === 'blocked') return 'waiting';
  if (report?.kind === 'failed') return 'failed';

  return 'stalled';
}

function countSlots(states) {
  const busy = states.filter((state) => BUSY_STATES.includes(state)).length;
  const open = states.filter((state) => !CLOSED_STATES.includes(state)).length;
  const slots = { busy, open };

  return slots;
}

module.exports = { countSlots, deriveState, parseReport };
