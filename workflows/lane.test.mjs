import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const LANE = join(import.meta.dirname, 'lane.js');
const RULES = join(import.meta.dirname, 'RULES.md');
const LIBRARY = join(import.meta.dirname, '..', 'skills', 'workflow-library');
const AsyncFunction = (async () => {}).constructor;
const GATE = { cmd: '~/.claude/scripts/gate task', expectedMin: 10 };

const t = (id, needs = []) => ({ id, title: `title ${id}`, brief: `brief ${id}`, needs, expectedMin: 5, check: `check ${id}` });

const base = (patch = {}) => ({ rules: 'RULES-TEXT', commit: true, gate: GATE, tasks: [t('A')], ...patch });

function defaults(label) {
  const [role, rest] = label.split(':');
  const id = rest.split('#')[0];
  const answers = {
    impl: { status: 'DONE', branch: `b-${id}`, commit: `c-${id}`, tree: `t-${id}`, workdir: `/w/${id}`, summary: 'ok' },
    gate: { exit: 0, log: `/logs/${id}.log`, tree: `t-${id}` },
    review: { verdict: 'APPROVE', findings: [] },
    fix: { status: 'DONE', branch: `b-${id}-fix1`, commit: `c2-${id}`, tree: `t2-${id}`, workdir: `/w/${id}-fix1` },
  };

  return answers[role];
}

function answerFor(answers, prompt, opts) {
  const given = answers[opts.label];
  if (!(opts.label in answers)) return defaults(opts.label);
  if (typeof given === 'function') return given(prompt, opts);

  return given;
}

// load() runs inside each test, so a missing lane.js fails every case on its own.
async function runLane(args, answers = {}, { delay = 1 } = {}) {
  const body = readFileSync(LANE, 'utf8').replace('export const meta', 'const meta');
  const calls = [];
  const logs = [];
  let open = 0;
  let maxOpen = 0;
  const agent = async (prompt, opts) => {
    calls.push({ prompt, opts });
    const impl = opts.label.startsWith('impl:');
    if (impl) maxOpen = Math.max(maxOpen, ++open);
    await new Promise((r) => setTimeout(r, delay));
    if (impl) open--;

    return answerFor(answers, prompt, opts);
  };
  const fn = new AsyncFunction('agent', 'log', 'phase', 'args', 'parallel', 'pipeline', 'workflow', 'budget', body);
  const run = fn(agent, (m) => logs.push(String(m)), () => {}, args, null, null, null, null);
  const settled = await run.then((result) => ({ result }), (error) => ({ error }));

  return { ...settled, calls, logs, maxOpen };
}

const labels = (calls) => calls.map((c) => c.opts.label);

const call = (calls, label) => calls.find((c) => c.opts.label === label);

// The first three lines are the rules, the budget and the scratch folder name.
const roleText = (calls, label) => call(calls, label).prompt.split('\n').slice(3).join('\n');

const scratchName = (calls, label) => /^Scratch folder name: (.*)$/m.exec(call(calls, label).prompt)?.[1];

const CHANGES = { verdict: 'CHANGES', findings: ['x'] };

const red = (log = '/logs/A.log') => ({ exit: 1, log, tree: 't-A' });

describe('FEATURE: lane.js', () => {
  for (const [name, patch, msg] of [
    ['models.impl fable', { models: { impl: 'fable' } }, /lane: Fable is not allowed on routine roles/],
    ['a cycle', { tasks: [t('A', ['B']), t('B', ['A'])] }, /lane: .*cycle/],
    ['an unknown need', { tasks: [t('A', ['Z'])] }, /lane: .*unknown need Z/],
    ['empty rules', { rules: '' }, /lane: .*rules/],
    ['commit not true', { commit: 'yes' }, /lane: .*commit/],
    ['duplicate ids', { tasks: [t('A'), t('A')] }, /lane: .*duplicate/],
    ['expectedMin 0', { tasks: [{ ...t('A'), expectedMin: 0 }] }, /lane: .*expectedMin/],
  ]) {
    it(`1. WHEN ${name} THEN it throws before any agent call`, async () => {
      const { error, calls } = await runLane(base(patch));

      assert.match(error?.message ?? 'no throw', msg);
      assert.equal(calls.length, 0);
    });
  }

  it('2. WHEN T2 needs T1 THEN impl:T2 starts only after T1 is done', async () => {
    const { result, calls } = await runLane(base({ tasks: [t('T2', ['T1']), t('T1')] }));
    const order = labels(calls);

    assert.ok(order.indexOf('impl:T2') > order.indexOf('review:T1'), order.join(' '));
    assert.deepEqual(result.done.map((d) => d.id).sort(), ['T1', 'T2']);
  });

  it('3. WHEN a task is done THEN done carries the last branch, commit and tree', async () => {
    const plain = await runLane(base());
    const fixed = await runLane(base(), { 'review:A': { verdict: 'CHANGES', findings: ['x'] } });

    assert.deepEqual(plain.result.done, [{ id: 'A', branch: 'b-A', commit: 'c-A', tree: 't-A' }]);
    assert.deepEqual(fixed.result.done, [{ id: 'A', branch: 'b-A-fix1', commit: 'c2-A', tree: 't2-A' }]);
  });

  it('4. WHEN 5 independent tasks run with maxParallel 2 THEN at most 2 impl agents are open', async () => {
    const tasks = ['A', 'B', 'C', 'D', 'E'].map((id) => t(id));
    const { result, maxOpen } = await runLane(base({ tasks, maxParallel: 2 }));

    assert.equal(maxOpen, 2);
    assert.equal(result.done.length, 5);
  });

  it('5. WHEN a step returns BLOCKED THEN running tasks end, nothing new starts, and each skip is logged; after another failure independents still start', async () => {
    const needy = [t('A'), t('B', ['A']), t('C', ['B']), t('D')];
    const loose = [t('A'), t('D'), t('E'), t('F', ['E'])];
    const impl = (status) => ({ 'impl:A': { status, branch: 'b-A', commit: '', tree: '', workdir: '/w/A', summary: 'stuck' } });
    const blockedFix = {
      'review:A': { verdict: 'CHANGES', findings: ['a.js:1 wrong'] },
      'fix:A#1': { status: 'BLOCKED', branch: '', commit: '', tree: '', workdir: '' },
      'impl:D': async () => {
        await new Promise((r) => setTimeout(r, 100));
        return defaults('impl:D');
      },
    };
    const looseSkips = [['E', 'A'], ['F', 'E']];
    const cases = [
      { name: 'a need is blocked', tasks: needy, maxParallel: 3, answers: impl('BLOCKED'), stage: 'impl', done: ['D'], skipped: [['B', 'A'], ['C', 'B']] },
      { name: 'an independent task waits for a place', tasks: loose, maxParallel: 2, answers: impl('BLOCKED'), stage: 'impl', done: ['D'], skipped: looseSkips },
      { name: 'the fix is blocked', tasks: loose, maxParallel: 2, answers: blockedFix, stage: 'fix', done: ['D'], skipped: looseSkips },
      { name: 'PARTIAL', tasks: loose, maxParallel: 2, answers: impl('PARTIAL'), stage: 'impl', done: ['D', 'E', 'F'], skipped: [] },
    ];

    for (const { name, tasks, maxParallel, answers, stage, done, skipped } of cases) {
      const { result, logs } = await runLane(base({ tasks, maxParallel }), answers);

      assert.deepEqual(result.done.map((d) => d.id), done, name);
      assert.deepEqual(result.failed.map((f) => [f.id, f.stage]), [['A', stage]], name);
      assert.deepEqual(result.skipped.map((s) => [s.id, s.because]), skipped, name);
      for (const [id, because] of skipped) assert.ok(logs.some((l) => l.includes(`skipped ${id} because ${because}`)), `${name}: ${logs.join('\n')}`);
      assert.ok(logs.some((l) => l.includes(`failed A at ${stage}`)), name);
    }
  });

  it('6. WHEN the gate is red once THEN one fix, a green gate and done; red twice THEN failed at stage gate', async () => {
    const once = await runLane(base(), { 'gate:A': red() });
    const twice = await runLane(base(), { 'gate:A': red(), 'gate:A#1': red('/logs/A-1.log') });

    assert.deepEqual(labels(once.calls), ['impl:A', 'gate:A', 'fix:A#1', 'gate:A#1', 'review:A#1']);
    assert.equal(once.result.done.length, 1);
    assert.deepEqual(labels(twice.calls), ['impl:A', 'gate:A', 'fix:A#1', 'gate:A#1']);
    assert.deepEqual(twice.result.failed.map((f) => [f.id, f.stage, f.log]), [['A', 'gate', '/logs/A-1.log']]);
    assert.ok(twice.logs.some((l) => /failed A at gate/.test(l)), twice.logs.join('\n'));
  });

  it('6b. WHEN the gate was stopped to free memory THEN its agent runs it again, and a last 75 fails at stage gate with no fix agent', async () => {
    const { result, calls } = await runLane(base(), { 'gate:A': { exit: 75, log: '/logs/A.log', tree: 't-A' } });

    assert.ok(call(calls, 'gate:A').prompt.includes('EXIT=75 means that the gate was stopped to free memory'), call(calls, 'gate:A').prompt);
    assert.deepEqual(labels(calls), ['impl:A', 'gate:A']);
    assert.deepEqual(result.failed.map((f) => [f.id, f.stage, f.log]), [['A', 'gate', '/logs/A.log']]);
    assert.match(result.failed[0].reason, /not a test failure/);
  });

  it('7. WHEN review says CHANGES THEN fix then APPROVE is done; BLOCK THEN failed with no fix agent', async () => {
    const changes = await runLane(base(), { 'review:A': { verdict: 'CHANGES', findings: ['rename x'] } });
    const block = await runLane(base(), { 'review:A': { verdict: 'BLOCK', findings: ['wrong design'] } });

    assert.deepEqual(labels(changes.calls), ['impl:A', 'gate:A', 'review:A', 'fix:A#1', 'gate:A#1', 'review:A#1']);
    assert.match(call(changes.calls, 'fix:A#1').prompt, /rename x/);
    assert.equal(changes.result.done.length, 1);
    assert.deepEqual(labels(block.calls), ['impl:A', 'gate:A', 'review:A']);
    assert.deepEqual(block.result.failed.map((f) => [f.id, f.stage]), [['A', 'review']]);
    assert.match(block.result.failed[0].reason, /wrong design/);
  });

  it('8. WHEN any stage returns null THEN the task is stopped and its dependents skipped', async () => {
    const tasks = [t('A'), t('B', ['A'])];
    for (const stage of ['impl:A', 'gate:A', 'review:A', 'fix:A#1']) {
      const answers = stage === 'fix:A#1' ? { 'gate:A': red(), [stage]: null } : { [stage]: null };
      const { result } = await runLane(base({ tasks }), answers);

      assert.deepEqual(result.stopped, ['A'], stage);
      assert.deepEqual(result.skipped, [{ id: 'B', because: 'A' }], stage);
      assert.deepEqual(result.done, [], stage);
    }
  });

  it('9. WHEN prompts are built THEN each starts with rules and has Expected: <n> min; impl and fix carry Gate: lane, Commit: yes, Check: <check>; review has the gate log path and exit', async () => {
    const { calls } = await runLane(base(), { 'gate:A': red(), 'gate:A#1': { exit: 0, log: '/logs/A-1.log', tree: 't2-A' } });

    for (const c of calls) {
      const n = c.opts.label.startsWith('gate:') ? 10 : 5;
      assert.ok(c.prompt.startsWith(`RULES-TEXT\nExpected: ${n} min\n`), c.opts.label);
    }
    for (const label of ['impl:A', 'fix:A#1']) {
      const prompt = call(calls, label).prompt;
      for (const key of ['Gate: lane', 'Commit: yes', 'Check: check A']) assert.ok(prompt.includes(key), `${label} ${key}`);
    }
    assert.ok(call(calls, 'impl:A').prompt.includes('brief A'));
    assert.ok(call(calls, 'fix:A#1').prompt.includes('/logs/A.log'));
    assert.ok(call(calls, 'gate:A').prompt.includes(GATE.cmd));
    const review = call(calls, 'review:A#1').prompt;
    assert.ok(review.includes('/logs/A-1.log'), review);
    assert.match(review, /exit 0/);
    assert.ok(review.includes('c2-A') && review.includes('t2-A') && review.includes('brief A'), review);
  });

  it('10. WHEN maxParallel > 1 THEN impl uses isolation worktree and a task with needs merges each need branch in needs order; maxParallel 1 THEN no isolation and no merge lines', async () => {
    const tasks = [t('A'), t('B'), t('C', ['A', 'B']), t('D', ['B', 'A'])];
    const wide = await runLane(base({ tasks, maxParallel: 3 }));
    const narrow = await runLane(base({ tasks, maxParallel: 1 }));
    const promptC = call(wide.calls, 'impl:C').prompt;
    const promptD = call(wide.calls, 'impl:D').prompt;

    assert.equal(call(wide.calls, 'impl:A').opts.isolation, 'worktree');
    assert.ok(promptC.indexOf('git merge --no-edit b-A') > -1, promptC);
    assert.ok(promptC.indexOf('git merge --no-edit b-A') < promptC.indexOf('git merge --no-edit b-B'), promptC);
    assert.ok(promptD.indexOf('git merge --no-edit b-B') < promptD.indexOf('git merge --no-edit b-A'), promptD);
    assert.match(promptC, /conflict.*abort the merge and return BLOCKED/i);
    assert.ok(!call(wide.calls, 'impl:A').prompt.includes('git merge'));
    assert.equal(narrow.result.done.length, 4);
    assert.ok(narrow.calls.every((c) => !('isolation' in c.opts)));
    assert.ok(narrow.calls.every((c) => !c.prompt.includes('git merge')));
  });

  it('11. WHEN maxParallel is 1 THEN gate, fix and review start with cd <impl workdir>, none is isolated and the fix is not asked for a branch', async () => {
    const { result, calls } = await runLane(base({ maxParallel: 1 }), { 'gate:A': red() });
    const later = labels(calls).filter((label) => !label.startsWith('impl:'));

    assert.deepEqual(later, ['gate:A', 'fix:A#1', 'gate:A#1', 'review:A#1']);
    for (const label of later) {
      assert.ok(roleText(calls, label).startsWith('cd /w/A\n'), `${label}: ${roleText(calls, label)}`);
      assert.ok(!('isolation' in call(calls, label).opts), label);
    }
    assert.deepEqual(call(calls, 'fix:A#1').opts.schema.required, ['status', 'commit', 'tree']);
    assert.deepEqual(Object.keys(call(calls, 'fix:A#1').opts.schema.properties), ['status', 'commit', 'tree']);
    assert.deepEqual(result.done, [{ id: 'A', branch: 'b-A', commit: 'c2-A', tree: 't2-A' }]);
  });

  it('11. WHEN maxParallel is 3 THEN the gate starts with cd into the last folder, the fix is isolated on a new branch from the last commit and the review stays in its own folder', async () => {
    const { calls } = await runLane(base({ maxParallel: 3 }), { 'gate:A': red() });
    const fix = call(calls, 'fix:A#1');
    const fixRole = roleText(calls, 'fix:A#1');
    const review = roleText(calls, 'review:A#1');

    assert.ok(roleText(calls, 'gate:A').startsWith('cd /w/A\n'), roleText(calls, 'gate:A'));
    assert.ok(roleText(calls, 'gate:A#1').startsWith('cd /w/A-fix1\n'), roleText(calls, 'gate:A#1'));
    assert.equal(fix.opts.isolation, 'worktree');
    assert.deepEqual(fix.opts.schema.required, ['status', 'branch', 'commit', 'tree', 'workdir']);
    assert.ok(fixRole.startsWith('First run `git switch -c b-A-fix1 c-A`. When it fails, return BLOCKED.\n'), fixRole);
    assert.ok(fixRole.includes('Fix task A: title A, from branch b-A at c-A. Commit on the new branch.'), fixRole);
    assert.match(fixRole, /Return status, branch \(.*workdir \(/);
    assert.doesNotMatch(fixRole, /^cd /m);
    assert.ok(!('isolation' in call(calls, 'review:A#1').opts));
    assert.doesNotMatch(review, /^cd /m);
    assert.ok(review.includes('`git show`') && review.includes('`git diff`'), review);
    assert.match(review, /Run no gate or test there/);
  });

  it('11. WHEN a parallel review has no gate log THEN its prompt and RULES.md both say that it runs no gate', async () => {
    const { calls } = await runLane(base({ maxParallel: 3, gate: null }));
    const review = roleText(calls, 'review:A');

    assert.ok(review.includes('This replaces the gate rule for reviewers above, and a missing gate log is no proof gap here: the gate runs after the merges.'), review);
    assert.match(readFileSync(RULES, 'utf8'), /Reviewers, unless your prompt says to run no gate: with `\.claude\/gate\.json`/);
  });

  it('11. WHEN a parallel lane asks for a review or a commit THEN the review gets every commit of the task and the commit is asked for as a hash only', async () => {
    const tasks = [t('A'), t('B', ['A'])];
    const { calls } = await runLane(base({ tasks, maxParallel: 3 }), { 'review:A': CHANGES });
    const lists = (label) => [...roleText(calls, label).matchAll(/`(git (?:-c \S+ )?log [^`]*)`/g)].map((m) => m[1]);
    const both = (range) => [`git -c core.quotePath=false log --cc --name-status -M --reverse --format='%h %s' ${range}`, `git log -p --cc -M --full-history --reverse ${range} -- ':/<file>'`];

    assert.deepEqual(lists('review:A'), both('c-A --not HEAD'));
    assert.deepEqual(lists('review:A#1'), both('c2-A --not HEAD'));
    assert.deepEqual(lists('review:B'), both('c-B --not HEAD b-A-fix1'));
    for (const label of ['impl:A', 'fix:A#1']) assert.ok(roleText(calls, label).includes('commit (`git rev-parse HEAD`, the hash only)'), roleText(calls, label));
  });

  it('11. WHEN a task moves a file and drops a line in it THEN the commands of the review show that line, also from a subfolder', async (test) => {
    const repo = mkdtempSync(join(tmpdir(), 'lane-review-'));
    test.after(() => rmSync(repo, { recursive: true, force: true }));
    const git = (args, cwd = repo) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' });
    const rows = Array.from({ length: 40 }, (_, i) => `row ${i}`);
    mkdirSync(join(repo, 'src'));
    git(['init', '-q']);
    writeFileSync(join(repo, 'src/old.txt'), rows.join('\n'));
    git(['add', '.']);
    git(['commit', '-qm', 'base']);
    const start = git(['branch', '--show-current']).trim();
    git(['checkout', '-qb', 'task']);
    renameSync(join(repo, 'src/old.txt'), join(repo, 'src/νέο.txt'));
    writeFileSync(join(repo, 'src/νέο.txt'), rows.filter((row) => row !== 'row 20').join('\n'));
    git(['add', '-A']);
    git(['commit', '-qm', 'move']);
    const commit = git(['rev-parse', 'HEAD']).trim();
    git(['checkout', '-q', start]);

    const { calls } = await runLane(base({ maxParallel: 3 }), { 'impl:A': { ...defaults('impl:A'), commit } });
    const review = roleText(calls, 'review:A');
    const [list, read] = [...review.matchAll(/`git ((?:-c \S+ )?log [^`]*)`/g)].map((m) => m[1].replace("--format='%h %s'", '--format=%h').split(' '));
    const [, from, to] = /^R\d+\t(.*)\t(.*)$/m.exec(git(list));
    const both = /`(':\/<old>' ':\/<new>')`/.exec(review)[1].replaceAll("'", '').replace('<old>', from).replace('<new>', to).split(' ');

    assert.match(git([...read.slice(0, -1), ...both], join(repo, 'src')), /^-row 20$/m);
  });

  it('11. WHEN maxParallel is 1 THEN a commit with its subject behind the hash still ends in done', async () => {
    const impl = { ...defaults('impl:A'), commit: 'c-A add a map' };
    const { result } = await runLane(base({ maxParallel: 1 }), { 'impl:A': impl });

    assert.deepEqual(result.done.map((d) => d.commit), ['c-A add a map']);
  });

  it('11. WHEN a parallel fix follows CHANGES THEN the next gate, the next review, done and the merge of a dependent use its branch, commit and folder', async () => {
    const tasks = [t('A'), t('B', ['A'])];
    const { result, calls } = await runLane(base({ tasks, maxParallel: 3 }), { 'review:A': CHANGES });
    const gate = roleText(calls, 'gate:A#1');
    const review = roleText(calls, 'review:A#1');

    assert.ok(gate.startsWith('cd /w/A-fix1\n') && gate.includes('at commit c2-A'), gate);
    assert.ok(review.includes('on branch b-A-fix1, commits from c-A to c2-A'), review);
    assert.deepEqual(result.done[0], { id: 'A', branch: 'b-A-fix1', commit: 'c2-A', tree: 't2-A' });
    assert.ok(call(calls, 'impl:B').prompt.includes('git merge --no-edit b-A-fix1\n'), call(calls, 'impl:B').prompt);
  });

  it('11. WHEN a second parallel fix runs THEN it starts from the first fix', async () => {
    const second = { status: 'DONE', branch: 'b-A-fix1-fix2', commit: 'c3-A', tree: 't3-A', workdir: '/w/A-fix2' };
    const answers = { 'review:A': CHANGES, 'review:A#1': CHANGES, 'fix:A#2': second };
    const { result, calls } = await runLane(base({ maxParallel: 3, maxFixRounds: 2 }), answers);
    const fix = roleText(calls, 'fix:A#2');

    assert.ok(fix.startsWith('First run `git switch -c b-A-fix1-fix2 c2-A`.'), fix);
    assert.ok(fix.includes('from branch b-A-fix1 at c2-A'), fix);
    assert.ok(roleText(calls, 'gate:A#2').startsWith('cd /w/A-fix2\n'), roleText(calls, 'gate:A#2'));
    assert.deepEqual(result.done, [{ id: 'A', branch: 'b-A-fix1-fix2', commit: 'c3-A', tree: 't3-A' }]);
  });

  it('11. WHEN maxParallel is 2 THEN the first step and the fix are isolated', async () => {
    const { calls } = await runLane(base({ maxParallel: 2 }), { 'review:A': CHANGES });

    for (const label of ['impl:A', 'fix:A#1']) assert.equal(call(calls, label).opts.isolation, 'worktree', label);
  });

  for (const [name, patch] of [['the old branch', { branch: 'b-A' }], ['the old commit', { commit: 'c-A' }]]) {
    it(`11. WHEN a parallel fix returns ${name} THEN the task fails at fix and no dependent merges it`, async () => {
      const tasks = [t('A'), t('B', ['A'])];
      const answers = { 'review:A': CHANGES, 'fix:A#1': { ...defaults('fix:A#1'), ...patch } };
      const { result } = await runLane(base({ tasks, maxParallel: 3 }), answers);

      assert.deepEqual(result.failed.map((f) => [f.id, f.stage]), [['A', 'fix']]);
      assert.deepEqual(result.skipped, [{ id: 'B', because: 'A' }]);
    });
  }

  it('11. WHEN a parallel fix of a red gate finds nothing to change THEN the gate decides again', async () => {
    const same = { ...defaults('fix:A#1'), commit: 'c-A' };
    const { result, calls } = await runLane(base({ maxParallel: 3 }), { 'gate:A': red(), 'fix:A#1': same });

    assert.ok(labels(calls).includes('gate:A#1'), labels(calls).join(' '));
    assert.deepEqual(result.done.map((d) => d.branch), ['b-A-fix1']);
  });

  it('12. WHEN models are not given THEN every role is opus, the gate has effort low, impl/fix use executor and review code-reviewer; models.review overrides', async () => {
    const plain = await runLane(base(), { 'gate:A': red() });
    const custom = await runLane(base({ models: { review: 'sonnet' } }));
    const byRole = (calls, role) => calls.filter((c) => c.opts.label.startsWith(`${role}:`));

    assert.ok(plain.calls.every((c) => c.opts.model === 'opus'));
    assert.ok(byRole(plain.calls, 'gate').every((c) => c.opts.effort === 'low' && !('agentType' in c.opts)));
    assert.ok([...byRole(plain.calls, 'impl'), ...byRole(plain.calls, 'fix')].every((c) => c.opts.agentType === 'executor'));
    assert.ok(byRole(plain.calls, 'review').every((c) => c.opts.agentType === 'code-reviewer'));
    assert.equal(call(custom.calls, 'review:A').opts.model, 'sonnet');
    assert.equal(call(custom.calls, 'impl:A').opts.model, 'opus');
  });

  it('13. WHEN gate is null THEN no gate agent runs and review follows impl', async () => {
    const { result, calls } = await runLane(base({ gate: null }));

    assert.deepEqual(labels(calls), ['impl:A', 'review:A']);
    assert.match(call(calls, 'review:A').prompt, /Gate: none/);
    assert.equal(result.done.length, 1);
  });

  it('14. WHEN lane.js is read THEN no audit/cold/recheck/critic label is used and it calls no Date.now, Math.random, argless new Date, require or import', async () => {
    const src = readFileSync(LANE, 'utf8');
    const { calls } = await runLane(base(), { 'review:A': { verdict: 'CHANGES', findings: ['x'] } });

    assert.doesNotMatch(src, /audit|cold|recheck|critic/i);
    assert.doesNotMatch(src, /Date\.now|Math\.random|new Date\(\s*\)|\brequire\s*\(|\bimport\b/);
    assert.ok(labels(calls).every((l) => /^(impl|gate|review|fix):A(#\d+)?$/.test(l)), labels(calls).join(' '));
  });

  it('15. WHEN RULES.md is read THEN it is ≤ 40 lines and carries the budget, wait, scratch, check, commit, plan-review and model rules, with no machine path', () => {
    const text = readFileSync(RULES, 'utf8');
    const lines = text.trimEnd().split('\n');

    assert.ok(lines.length <= 40, `${lines.length} lines`);
    for (const key of [
      'Expected: <N> min',
      '2×N',
      '~/.claude/scripts/await-exit <log> 240',
      '`timeout: 270000`',
      'again on exit 124, one wait per message',
      '`mktemp -d <scratchpad>/<name>-XXXX`',
      '`Scratch folder name:`',
      'gate full',
      'Commit: yes',
      "agentType: 'critic'",
      "model: 'opus'",
      'above 20 tasks',
      'fable',
    ]) assert.ok(text.includes(key), key);
    assert.doesNotMatch(text, /(?<![\w.-])\/home\/[a-z0-9_-]+\//);
  });

  for (const [name, patch, reason] of [
    ['branch with ;', { branch: 'b;touch /tmp/x' }, /unsafe branch/],
    ['branch with $()', { branch: 'b$(id)' }, /unsafe branch/],
    ['branch starting with -', { branch: '--upload-pack=x' }, /unsafe branch/],
    ['relative workdir', { workdir: 'w/A' }, /unsafe workdir/],
    ['workdir with $()', { workdir: '/w/$(id)' }, /unsafe workdir/],
    ['commit with ;', { commit: 'c;touch /tmp/x' }, /unsafe commit/],
    ['commit starting with -', { commit: '--orphan' }, /unsafe commit/],
    ['missing commit', { commit: undefined }, /unsafe commit/],
  ]) {
    for (const [stage, label, answers, before] of [
      ['impl', 'impl:A', {}, ['impl:A']],
      ['fix', 'fix:A#1', { 'review:A': CHANGES }, ['impl:A', 'gate:A', 'review:A', 'fix:A#1']],
    ]) {
      it(`16. WHEN ${stage} returns a ${name} THEN the task fails at ${stage}, its dependents are skipped and no later prompt carries it`, async () => {
        const tasks = [t('A'), t('B', ['A'])];
        const answer = { ...defaults(label), ...patch };
        const { result, calls } = await runLane(base({ tasks, maxParallel: 3 }), { ...answers, [label]: answer });

        assert.deepEqual(result.failed.map((f) => [f.id, f.stage]), [['A', stage]]);
        assert.match(result.failed[0].reason, reason);
        assert.deepEqual(result.skipped, [{ id: 'B', because: 'A' }]);
        assert.deepEqual(labels(calls), before);
      });
    }
  }

  it('17. WHEN impl returns a Windows absolute workdir THEN the task runs on', async () => {
    const impl = { ...defaults('impl:A'), workdir: 'C:\\w\\A' };
    const { result } = await runLane(base(), { 'impl:A': impl });

    assert.equal(result.done.length, 1);
  });

  it('18. WHEN prompts are built THEN each names a scratch folder of its own by task, role and round, and the gate log goes there', async () => {
    const tasks = [t('A'), t('B')];
    const { calls } = await runLane(base({ tasks }), { 'gate:A': red(), 'review:B': CHANGES });
    const names = calls.map((c) => scratchName(calls, c.opts.label));

    assert.equal(scratchName(calls, 'impl:A'), 'A-impl-0');
    assert.equal(scratchName(calls, 'gate:A'), 'A-gate-0');
    assert.equal(scratchName(calls, 'fix:A#1'), 'A-fix-1');
    assert.equal(scratchName(calls, 'gate:A#1'), 'A-gate-1');
    assert.equal(scratchName(calls, 'review:A#1'), 'A-review-1');
    assert.equal(scratchName(calls, 'review:B'), 'B-review-0');
    assert.equal(new Set(names).size, calls.length, names.join(' '));
    assert.ok(call(calls, 'gate:A').prompt.includes('<log> a new file in your scratch folder'), call(calls, 'gate:A').prompt);
  });

  it('18. WHEN a task id has other characters than letters, digits, dot, underscore and dash THEN the folder name has a dash for each', async () => {
    const id = '../R3 a;$(b)_1.x';
    const { calls } = await runLane(base({ tasks: [t(id)] }));

    assert.equal(scratchName(calls, `impl:${id}`), '..-R3-a---b-_1.x-impl-0');
  });
});

describe('FEATURE: skill workflow-library', () => {
  const skill = () => readFileSync(join(LIBRARY, 'SKILL.md'), 'utf8');

  for (const name of ['SKILL.md', 'README.md']) {
    it(`1. WHEN ${name} is read THEN it starts the lane by name, never by scriptPath, and says what maxParallel does to the checkout`, () => {
      const text = readFileSync(join(LIBRARY, name), 'utf8');

      assert.ok(text.includes("Workflow({name: 'lane', args})"));
      assert.doesNotMatch(text, /scriptPath\s*:/);
      assert.ok(text.includes("A `scriptPath` is refused unless the Workflow tool returned it or it lies in the working directory or an added one."));
      assert.ok(text.includes("`maxParallel` 1 works in this session's own checkout; 2 or more gives each task its own worktree."));
    });
  }

  it('2. WHEN SKILL.md is read THEN merged lanes are built and guard-tested before a reviewer or the next lane starts, in 40 lines or fewer', () => {
    const text = skill();
    const rule = text.split('\n').find((line) => line.startsWith('  - After merging lanes')) ?? '';

    assert.ok(text.trimEnd().split('\n').length <= 40);
    for (const key of [
      'before any reviewer of the merged tree or the next lane starts',
      "`~/.claude/scripts/cpu-lock gate <the repo's typecheck>`",
      '`cargo check --workspace --all-targets`',
      'guard tests',
      'Red: repair it in the main session first.',
    ]) assert.ok(rule.includes(key), `${key} in: ${rule}`);
    assert.ok(text.indexOf('  - After merging lanes') > text.indexOf('  - `gate.cmd` is'));
  });
});
