export const meta = {
  name: 'lane',
  description: 'Run plan tasks as a DAG lane: impl, gate, review and fix per task, needs first, at most maxParallel at once',
  whenToUse: 'Executing plan tasks with Needs lines in any repo; pass the RULES.md text as args.rules',
  phases: [
    { title: 'impl', detail: 'executor implements, runs the Check and commits' },
    { title: 'gate', detail: 'gate.cmd in the folder of the last commit' },
    { title: 'review', detail: 'code-reviewer on the commit and gate log' },
    { title: 'fix', detail: 'executor fixes gate or review findings' },
  ],
};

const ROLES = ['impl', 'gate', 'review', 'fix'];
const BAD = ['failed', 'stopped', 'skipped'];
const STR = { type: 'string' };
const STATUS = { type: 'string', enum: ['DONE', 'PARTIAL', 'BLOCKED'] };
const IMPL_SCHEMA = {
  type: 'object',
  properties: { status: STATUS, branch: STR, commit: STR, tree: STR, workdir: STR, summary: STR },
  required: ['status', 'branch', 'commit', 'tree', 'workdir', 'summary'],
};
const GATE_SCHEMA = {
  type: 'object',
  properties: { exit: { type: 'integer' }, log: STR, tree: STR },
  required: ['exit', 'log', 'tree'],
};
const REVIEW_SCHEMA = {
  type: 'object',
  properties: { verdict: { type: 'string', enum: ['APPROVE', 'CHANGES', 'BLOCK'] }, findings: { type: 'array', items: STR } },
  required: ['verdict', 'findings'],
};
const FIX_SCHEMA = {
  type: 'object',
  properties: { status: STATUS, commit: STR, tree: STR },
  required: ['status', 'commit', 'tree'],
};
const ISOLATED_FIX_SCHEMA = {
  type: 'object',
  properties: { status: STATUS, branch: STR, commit: STR, tree: STR, workdir: STR },
  required: ['status', 'branch', 'commit', 'tree', 'workdir'],
};

function fail(message) {
  throw new Error(`lane: ${message}`);
}

const isPositiveInt = (n) => Number.isInteger(n) && n > 0;

const isText = (s) => typeof s === 'string' && s.trim() !== '';

// Agent-returned branch, workdir and (isolated) commit go into later prompts as `git merge`, `cd` and `git switch` lines: no shell metacharacters, no leading dash.
const SAFE_BRANCH = /^\w[\w./-]*$/;

const SAFE_WORKDIR = /^(?:[A-Za-z]:)?[\\/][\w.\\/-]*$/;

function unsafeImpl(impl) {
  if (!SAFE_BRANCH.test(String(impl.branch))) return `unsafe branch ${JSON.stringify(impl.branch)}`;
  if (!SAFE_WORKDIR.test(String(impl.workdir))) return `unsafe workdir ${JSON.stringify(impl.workdir)}`;
  if (isolated && !SAFE_BRANCH.test(String(impl.commit ?? ''))) return `unsafe commit ${JSON.stringify(impl.commit)}`;

  return null;
}

function validateTask(task, ids) {
  const id = task?.id;
  if (!isText(id)) fail('every task needs a string id');
  if (ids.has(id)) fail(`duplicate id ${id}`);
  ids.add(id);
  if (!isPositiveInt(task.expectedMin)) fail(`task ${id}: expectedMin must be a positive integer`);
  if (!isText(task.brief)) fail(`task ${id}: brief must be a non-empty string`);
  if (!isText(task.check)) fail(`task ${id}: check must be a non-empty string`);
  if (!Array.isArray(task.needs ?? [])) fail(`task ${id}: needs must be an array`);
}

// Depth-first topological order; a grey node met again closes a cycle.
function topoOrder(tasks, byId) {
  const mark = new Map();
  const order = [];
  const visit = (task) => {
    if (mark.get(task.id) === 'black') return;
    if (mark.get(task.id) === 'grey') fail(`cycle at ${task.id}`);
    mark.set(task.id, 'grey');
    for (const need of task.needs ?? []) {
      if (!byId.has(need)) fail(`task ${task.id}: unknown need ${need}`);
      visit(byId.get(need));
    }
    mark.set(task.id, 'black');
    order.push(task);
  };
  tasks.forEach(visit);

  return order;
}

function validate(a) {
  if (a === null || typeof a !== 'object') fail('args must be an object');
  if (!isText(a.rules)) fail('rules must be the non-empty RULES.md text');
  if (a.commit !== true) fail('commit must be true (the run grant authorizes commits)');
  if (!Array.isArray(a.tasks) || a.tasks.length === 0) fail('tasks must be a non-empty array');
  const ids = new Set();
  a.tasks.forEach((task) => validateTask(task, ids));
  const gateOk = a.gate === null || (isText(a.gate?.cmd) && isPositiveInt(a.gate?.expectedMin));
  if (!gateOk) fail('gate must be {cmd, expectedMin} or null');
  const models = Object.values(a.models ?? {});
  if (models.some((m) => /fable/i.test(String(m)))) fail('Fable is not allowed on routine roles');
  if (a.maxParallel !== undefined && !isPositiveInt(a.maxParallel)) fail('maxParallel must be a positive integer');
  const roundsOk = a.maxFixRounds === undefined || (Number.isInteger(a.maxFixRounds) && a.maxFixRounds >= 0);
  if (!roundsOk) fail('maxFixRounds must be an integer >= 0');
  const byId = new Map(a.tasks.map((task) => [task.id, task]));

  return topoOrder(a.tasks, byId);
}

const order = validate(args);
const models = { ...Object.fromEntries(ROLES.map((r) => [r, 'opus'])), ...args.models };
const maxParallel = args.maxParallel ?? 3;
const maxFixRounds = args.maxFixRounds ?? 1;
const isolated = maxParallel > 1;
const gate = args.gate;

const state = new Map(order.map((task) => [task.id, 'pending']));
const branches = new Map();
const running = new Map();
const done = [];
const failed = [];
const stopped = [];
const skipped = [];
// The first task that returned BLOCKED. What blocks one agent (a folder it may not enter) mostly blocks the next too, so
// nothing new starts after it (on 31 Dec 2026 ten agents were refused the same way, one after the other).
let blockedId;

const scratchName = (id, role, round) => `${id.replace(/[^A-Za-z0-9._-]/g, '-')}-${role}-${round}`;

const prompt = (minutes, scratch, text) => `${args.rules}\nExpected: ${minutes} min\nScratch folder name: ${scratch}\n${text}`;

const cdLines = (workdir) => `cd ${workdir}\nRun every command from there (\`cd ${workdir} && …\`): the shell may reset between calls.`;

// unsafeImpl refuses a parallel commit with a space or a shell character, so the prompt names the format.
const commitAsk = isolated ? 'commit (`git rev-parse HEAD`, the hash only)' : 'commit';

const lanes = (task) => `Gate: lane\nCommit: yes\nCheck: ${task.check}`;

function mergeLines(task) {
  const needs = task.needs ?? [];
  if (!isolated || needs.length === 0) return '';
  const merges = needs.map((need) => `git merge --no-edit ${branches.get(need)}`);

  return `First run these merges, in this order:\n${merges.join('\n')}\nA conflict → abort the merge and return BLOCKED.\n\n`;
}

function implText(task) {
  const ask = `Return status, branch (\`git branch --show-current\`), ${commitAsk}, tree (\`git rev-parse HEAD^{tree}\`), workdir (absolute path of the checkout you committed in) and a one-line summary.`;

  return `${mergeLines(task)}Task ${task.id}: ${task.title ?? ''}\n${task.brief}\n\n${lanes(task)}\n${ask}`;
}

function gateText(task, head) {
  const launch = `Launch \`${gate.cmd}\` alone (no cpu-lock) with run_in_background as \`(${gate.cmd}) > <log> 2>&1; echo "EXIT=$?" >> <log>\`, <log> a new file in your scratch folder, and wait with await-exit per the rules.`;
  const ask = 'EXIT=75 means that the gate was stopped to free memory, not that a test failed: launch it again with a new log, at most twice. Fix nothing. Return exit (the last EXIT= value), log (the log= path of the last GATE line, else <log>) and tree (`git rev-parse HEAD^{tree}`).';

  return `${cdLines(head.workdir)}\nGate for task ${task.id} at commit ${head.commit} (tree ${head.tree}).\n${launch}\n${ask}`;
}

// The first step may have made several commits and returns only its last one, so the list starts where the task's branch did.
// Every round reads the whole task: second rounds that read only the fix found 4 real faults where full ones found 7 (28 Dec 2026, 4 pairs).
// --full-history: with a path, git log else leaves out the side of a merge that did not win.
// quotePath: git else lists a name with Greek or Russian letters as escapes, and that spelling matches no file.
// Both paths of a moved file: with the new one alone git shows a new file and hides the lines deleted in the move.
function commitLines(task, head) {
  const others = ['HEAD', ...(task.needs ?? []).map((need) => branches.get(need))];
  const range = `${head.commit} --not ${others.join(' ')}`;

  return `\`git -c core.quotePath=false log --cc --name-status -M --reverse --format='%h %s' ${range}\` lists every commit of this task with its files (the range below can leave earlier ones out). Then read one file at a time: \`git log -p --cc -M --full-history --reverse ${range} -- ':/<file>'\`. A row with an R is a moved file: give both paths, \`':/<old>' ':/<new>'\`, else the lines deleted in the move stay hidden.`;
}

function reviewText(task, impl, head, gated) {
  const place = isolated
    ? `Read the branch with \`git show\` and \`git diff\` from the folder you start in; don't change into another folder. ${commitLines(task, head)} Run no gate or test there: that folder holds other code. Judge from the diff and the gate log, if one is named. This replaces the gate rule for reviewers above, and a missing gate log is no proof gap here: the gate runs after the merges.`
    : cdLines(head.workdir);
  const gateLine = gated ? `Gate: exit ${gated.exit}, log ${gated.log}` : 'Gate: none';
  const scope = `Review task ${task.id}: ${task.title ?? ''} on branch ${head.branch}, commits from ${impl.commit} to ${head.commit} (tree ${head.tree}).`;
  const ask = 'Return verdict APPROVE, CHANGES or BLOCK and findings (one string each, file:line first). BLOCK only when no small follow-up commit can fix it.';

  return `${place}\n${scope}\nBrief:\n${task.brief}\n${gateLine}\n${ask}`;
}

const fixBranch = (head, round) => `${head.branch}-fix${round}`;

// A dependent merges the returned branch, so a fix that names its start instead would be lost. A red gate may
// have failed for a passing reason: then the commit can stay, because the gate runs again.
function lostFix(fixed, head, round, stage) {
  const isNew = fixed.branch === fixBranch(head, round) && (stage === 'gate' || fixed.commit !== head.commit);

  return isNew ? null : `fix is not on a new commit of ${fixBranch(head, round)}: ${fixed.branch} at ${fixed.commit}`;
}

function fixText(task, head, trouble, round) {
  const place = isolated
    ? `First run \`git switch -c ${fixBranch(head, round)} ${head.commit}\`. When it fails, return BLOCKED.`
    : cdLines(head.workdir);
  const scope = isolated
    ? `Fix task ${task.id}: ${task.title ?? ''}, from branch ${head.branch} at ${head.commit}. Commit on the new branch.`
    : `Fix task ${task.id}: ${task.title ?? ''} on branch ${head.branch} (now at ${head.commit}). Commit on that branch.`;
  const ask = isolated
    ? `Return status, branch (\`git branch --show-current\`), ${commitAsk}, tree (\`git rev-parse HEAD^{tree}\`) and workdir (absolute path of the checkout you committed in).`
    : 'Return status, commit and tree (`git rev-parse HEAD^{tree}`).';

  return `${place}\n${scope}\nBrief:\n${task.brief}\n\n${trouble}\n\n${lanes(task)}\n${ask}`;
}

function gateTrouble(gated) {
  return `Gate red (exit ${gated.exit}): read the tail of ${gated.log} (\`tail -n 80 ${gated.log}\`) and fix the cause.`;
}

function reviewTrouble(review) {
  const items = review.findings.map((f) => `- ${f}`);

  return `Review said CHANGES; fix each finding:\n${items.join('\n')}`;
}

const tagOf = (id, round) => (round === 0 ? id : `${id}#${round}`);

const stop = (stage) => ({ kind: 'stopped', stage });

const failure = (stage, reason, log) => ({ kind: 'failed', stage, reason, log });

const unfinished = (stage, status, reason) => ({ ...failure(stage, reason, null), isBlocked: status === 'BLOCKED' });

async function runTask(task, at) {
  const id = task.id;
  at.stage = 'impl';
  const implOpts = { label: `impl:${id}`, phase: 'impl', schema: IMPL_SCHEMA, model: models.impl, agentType: 'executor' };
  if (isolated) implOpts.isolation = 'worktree';
  const impl = await agent(prompt(task.expectedMin, scratchName(id, 'impl', 0), implText(task)), implOpts);
  if (impl === null) return stop('impl');
  if (impl.status !== 'DONE') return unfinished('impl', impl.status, `impl returned ${impl.status}: ${impl.summary}`);
  const unsafe = unsafeImpl(impl);
  if (unsafe) return failure('impl', unsafe, null);
  let head = impl;
  let gated = null;
  for (let round = 0; ; round++) {
    const tag = tagOf(id, round);
    let trouble;
    if (gate) {
      at.stage = 'gate';
      const gateOpts = { label: `gate:${tag}`, phase: 'gate', schema: GATE_SCHEMA, model: models.gate, effort: 'low' };
      gated = await agent(prompt(gate.expectedMin, scratchName(id, 'gate', round), gateText(task, head)), gateOpts);
      if (gated === null) return stop('gate');
      // No fix round: there is no fault in the code to fix.
      if (gated.exit === 75) return failure('gate', 'gate stopped to free memory (exit 75), not a test failure', gated.log);
      if (gated.exit !== 0) trouble = { stage: 'gate', reason: `gate exit ${gated.exit}`, text: gateTrouble(gated) };
    }
    if (!trouble) {
      at.stage = 'review';
      const reviewOpts = { label: `review:${tag}`, phase: 'review', schema: REVIEW_SCHEMA, model: models.review, agentType: 'code-reviewer' };
      const review = await agent(prompt(task.expectedMin, scratchName(id, 'review', round), reviewText(task, impl, head, gated)), reviewOpts);
      if (review === null) return stop('review');
      if (review.verdict === 'APPROVE') return { kind: 'done', branch: head.branch, commit: head.commit, tree: head.tree };
      const reason = `review ${review.verdict}: ${review.findings.join('; ')}`;
      if (review.verdict !== 'CHANGES') return failure('review', reason, gated?.log ?? null);
      trouble = { stage: 'review', reason, text: reviewTrouble(review) };
    }
    if (round >= maxFixRounds) return failure(trouble.stage, `${trouble.reason} (no fix rounds left)`, gated?.log ?? null);
    at.stage = 'fix';
    const fixSchema = isolated ? ISOLATED_FIX_SCHEMA : FIX_SCHEMA;
    const fixOpts = { label: `fix:${id}#${round + 1}`, phase: 'fix', schema: fixSchema, model: models.fix, agentType: 'executor' };
    if (isolated) fixOpts.isolation = 'worktree';
    const fixed = await agent(prompt(task.expectedMin, scratchName(id, 'fix', round + 1), fixText(task, head, trouble.text, round + 1)), fixOpts);
    if (fixed === null) return stop('fix');
    if (fixed.status !== 'DONE') return unfinished('fix', fixed.status, `fix returned ${fixed.status}`);
    const next = isolated ? fixed : { ...fixed, branch: head.branch, workdir: head.workdir };
    const badFix = unsafeImpl(next) ?? (isolated ? lostFix(next, head, round + 1, trouble.stage) : null);
    if (badFix) return failure('fix', badFix, null);
    head = next;
  }
}

function settle(task, outcome) {
  const id = task.id;
  running.delete(id);
  state.set(id, outcome.kind);
  if (outcome.kind === 'done') {
    branches.set(id, outcome.branch);
    done.push({ id, branch: outcome.branch, commit: outcome.commit, tree: outcome.tree });
  } else if (outcome.kind === 'stopped') {
    stopped.push(id);
    log(`lane: stopped ${id} at ${outcome.stage} (agent returned null)`);
  } else {
    if (outcome.isBlocked) blockedId ??= id;
    failed.push({ id, stage: outcome.stage, reason: outcome.reason, log: outcome.log });
    log(`lane: failed ${id} at ${outcome.stage}: ${outcome.reason}`);
  }
}

function start(task) {
  const at = { stage: 'impl' };
  state.set(task.id, 'running');
  const outcome = runTask(task, at).catch((error) => failure(at.stage, `agent error: ${error?.message ?? error}`, null));
  running.set(task.id, outcome.then((o) => settle(task, o)));
}

function skipBlocked() {
  for (const task of order) {
    if (state.get(task.id) !== 'pending') continue;
    const because = (task.needs ?? []).find((need) => BAD.includes(state.get(need))) ?? blockedId;
    if (because === undefined) continue;
    state.set(task.id, 'skipped');
    skipped.push({ id: task.id, because });
    log(`lane: skipped ${task.id} because ${because} is ${state.get(because)}`);
  }
}

function startReady() {
  for (const task of order) {
    if (running.size >= maxParallel) return;
    const ready = state.get(task.id) === 'pending' && (task.needs ?? []).every((need) => state.get(need) === 'done');
    if (ready) start(task);
  }
}

for (;;) {
  skipBlocked();
  startReady();
  if (running.size === 0) break;
  await Promise.race(running.values());
}

return { done, failed, stopped, skipped };
