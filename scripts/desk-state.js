// State of a desk request, derived from its stored state, its session, the worker's report and git.
//   queued     not started yet                    cancelled  dropped by the user
//   waiting    needs an answer from the user      working    the session's turn is running
//   ready      reported done, commit is good      check      reported done, commit is not good
//   failed     crashed, gone or reported failed   stalled    the turn ended without a usable report
//   parked     has nothing to do until another request has left the board; the desk then wakes it
// An open prompt always reads waiting. A session that lists as blocked without one has ended its turn: its report decides,
// and without a usable report it reads waiting, not stalled.
// A session that lists as idle and working reads by its report when it has one, see toTurnState.
// The checks in deriveState are ordered: the first match wins.
'use strict';

const DONE_LINE = /^done (\S+)@([0-9a-f]{40})$/;
const TEXT_LINE = /^(blocked|failed) (.*\S.*)$/;
const PARKED_LINE = /^parked ([a-z0-9-]{3,40}) (.*\S.*)$/;
const DEAD_SESSIONS = ['failed', 'stopped', undefined];
const BUSY_STATES = ['working', 'stalled', 'check'];
const ENDED_KINDS = ['done', 'parked']; // reports after which the session has nothing left to do for now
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

  const parkedMatch = PARKED_LINE.exec(line);

  if (parkedMatch) {
    const [, slug, reason] = parkedMatch;
    const parkedReport = { kind: 'parked', slug, text: `waits for ${slug}: ${reason.trim()}` };

    return parkedReport;
  }

  const textMatch = TEXT_LINE.exec(line);

  if (!textMatch) return undefined;

  const [, kind, detail] = textMatch;
  const textReport = { kind, text: detail.trim() };

  return textReport;
}

// Claude Code guesses the state from the last words of a turn, and can guess `working` for one that has ended, for good. An
// idle session with a report, usable or not, counts as ended: a report is the worker's last action, and `desk answer` moves
// the old one away. Without a report the session may have just started, or be about to go on.
function toTurnState(session, report) {
  const { status, state } = session ?? {};
  const hasEnded = status === 'idle' && state === 'working' && report !== undefined;

  return hasEnded ? 'done' : state;
}

// Whether the session of a started request can be closed. Its status is `busy` for as long as a turn, a background command or
// a background subagent runs, and `waiting` while a prompt is open. A closed session has no process id.
function isFinished(session, report) {
  const isRunning = Boolean(session?.pid);

  return isRunning && session.status === 'idle' && ENDED_KINDS.includes(report?.kind);
}

function deriveState({ stored, session, isPromptOpen, report, isCommitGood }) {
  if (stored !== 'started') return stored;
  if (isPromptOpen) return 'waiting';
  if (session === 'working') return 'working';
  if (report?.kind === 'done') return isCommitGood ? 'ready' : 'check';

  if (report?.kind === 'parked' && session !== undefined) return 'parked'; // the desk has closed its process, so it lists as stopped

  const isSessionDead = DEAD_SESSIONS.includes(session);

  if (isSessionDead) return 'failed';
  if (report?.kind === 'blocked') return 'waiting';
  if (report?.kind === 'failed') return 'failed';
  if (session === 'blocked') return 'waiting';

  return 'stalled';
}

function countSlots(states) {
  const busy = states.filter((state) => BUSY_STATES.includes(state)).length;
  const open = states.filter((state) => !CLOSED_STATES.includes(state)).length;
  const slots = { busy, open };

  return slots;
}

module.exports = { countSlots, deriveState, isFinished, parseReport, toTurnState };
