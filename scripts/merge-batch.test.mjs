import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

const MB = join(import.meta.dirname, 'merge-batch');
const root = mkdtempSync(join(tmpdir(), 'merge-batch-'));
// Slot and lock state dropped: cpu-guard runs this suite under `cpu-lock gate`, so it arrives nested.
const { CPU_LOCK_HELD, BUILD_SLOT_HELD, ...outer } = process.env;
const env = {
  ...outer,
  GATE_CACHE_DIR: join(root, 'cache'),
  GATE_RUNS_FILE: join(root, 'runs.jsonl'),
  BUILD_SLOT_DIR: join(root, 'slots'),
  CPU_LOCK_FILE: join(root, 'cpu.lock'),
  BUILD_GAP_S: '0',
  BUILD_SLOT_MEMINFO: join(root, 'no-meminfo'),
  BUILD_SLOT_CPUSTAT: join(root, 'no-stat'),
  BUILD_CAPS: 'off',
  GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1',
};
const GIT_CONFIG = '[user]\n\tname = t\n\temail = t@t\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n';
writeFileSync(env.GIT_CONFIG_GLOBAL, GIT_CONFIG);
const counters = new Map();
let made = 0;

const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8' });
const rev = (dir, ref) => git(dir, 'rev-parse', ref).stdout.trim();
const last = (r) => r.stdout.trim().split('\n').at(-1);
const st = (path) => JSON.parse(readFileSync(path, 'utf8'));
const items = (path) => st(path).items.map((item) => [item.branch, item.status]);
const statusFile = (name) => join(root, `mb-${name}.json`);
const gatesCounter = (dir) => counters.get(dir);

function mb(dir, ...args) {
  const extra = typeof args.at(-1) === 'object' ? args.pop() : {};

  return spawnSync(MB, args, { cwd: dir, env: { ...env, ...extra }, encoding: 'utf8' });
}

function write(dir, path, text) {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function commitFiles(dir, files, message) {
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', message);

  return rev(dir, 'HEAD');
}

function repo() {
  made += 1;
  const dir = join(root, `repo${made}`);
  const counter = join(root, `gates-${made}`);
  counters.set(dir, counter);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  const step = { name: 'nobad', run: `echo x >> ${counter}; test ! -e BAD`, heavy: false };
  const merge = { target: 'main', mode: 'local', batch: 4 };
  const config = { version: 1, base: 'main', full: { steps: [step] }, merge };
  const files = { 'f.txt': 'base\n', '.gitignore': 'target/\n', '.claude/gate.json': JSON.stringify(config) };
  commitFiles(dir, files, 'init');

  return dir;
}

function branch(dir, name, from, files) {
  git(dir, 'switch', '-q', '-c', name, from);
  const sha = commitFiles(dir, files, name);
  git(dir, 'switch', '-q', 'main');

  return sha;
}

// One more commit on an existing branch, so an item's sha no longer matches its head.
function advance(dir, name, files) {
  git(dir, 'switch', '-q', name);
  const sha = commitFiles(dir, files, `${name} moves`);
  git(dir, 'switch', '-q', 'main');

  return sha;
}

// A branch whose only commit has a committer time `hours` ago.
function agedBranch(dir, name, hours) {
  git(dir, 'switch', '-q', '-c', name);
  write(dir, `${name}.txt`, name);
  git(dir, 'add', '-A');
  const date = new Date(Date.now() - hours * 3600e3).toISOString();
  spawnSync('git', ['commit', '-qm', name], { cwd: dir, env: { ...env, GIT_COMMITTER_DATE: date } });
  git(dir, 'switch', '-q', 'main');
}

// Stub `gh` first on PATH: logs its argv to GH_LOG, refuses when its argv holds the word GH_REFUSE.
function ghStub(name) {
  const bin = join(root, `bin-${name}`);
  const script = [
    '#!/bin/sh',
    'echo "$*" >> "$GH_LOG"',
    'if [ -n "$GH_REFUSE" ]; then',
    '  case " $* " in *" $GH_REFUSE "*) echo "the head branch is not up to date with the base branch" >&2; exit 1;; esac',
    'fi',
    'exit 0',
  ];
  write(bin, 'gh', `${script.join('\n')}\n`);
  chmodSync(join(bin, 'gh'), 0o755);
  const log = join(root, `gh-${name}.log`);

  return { log, env: { PATH: `${bin}:${process.env.PATH}`, GH_LOG: log } };
}

const readLines = (path) => readFileSync(path, 'utf8').trim().split('\n');

function worktreeCount(dir, name) {
  const lines = git(dir, 'worktree', 'list', '--porcelain').stdout.split('\n');

  return lines.filter((line) => line.startsWith('worktree ') && line.endsWith(`/${name}`)).length;
}

describe('merge-batch', () => {
  after(() => rmSync(root, { recursive: true, force: true }));

  it('1 WHEN three clean items THEN all merge into main, exit 0, and a second batch reuses and repairs the worktree', () => {
    const dir = repo();
    const s1 = statusFile(1);
    const shas = ['a', 'b', 'c'].map((n) => branch(dir, n, 'main', { [`${n}.txt`]: n }));
    let r = mb(dir, '--status', s1, `a@${shas[0]}`, `b@${shas[1]}`, `c@${shas[2]}`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(last(r), /^MERGE-BATCH merged merged=3\/3 rejected=- head=\w{12} verified=n\/a json=\S+$/);
    for (const sha of shas) assert.equal(git(dir, 'merge-base', '--is-ancestor', sha, 'main').status, 0);
    assert.deepEqual(items(s1), [['a', 'merged'], ['b', 'merged'], ['c', 'merged']]);
    assert.equal(git(dir, 'check-ignore', '-q', '.claude/worktrees/merge-batch').status, 0);
    assert.equal(git(dir, 'status', '--porcelain').stdout, '');
    const wt = join(dir, '.claude/worktrees/merge-batch');
    write(wt, 'target/keep', 'warm');
    const theirs = branch(dir, 'x', 'main', { 'f.txt': 'X\n' });
    commitFiles(wt, { 'f.txt': 'Y\n' }, 'y');
    git(wt, 'merge', '-q', theirs);
    assert.equal(git(wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').status, 0);
    write(wt, 'f.txt', 'dirty\n');
    write(wt, 'junk.txt', 'junk');
    const d = branch(dir, 'd', 'main', { 'd.txt': 'd' });
    r = mb(dir, '--status', s1, `d@${d}`);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(dir, 'merge-base', '--is-ancestor', d, 'main').status, 0);
    assert.ok(existsSync(join(wt, 'target/keep')));
    assert.ok(!existsSync(join(wt, 'junk.txt')));
    assert.equal(worktreeCount(dir, 'merge-batch'), 1);
  });

  it('2 WHEN an item conflicts THEN it is rejected as conflict and the others merge', () => {
    const dir = repo();
    const s2 = statusFile(2);
    const a = branch(dir, 'a', 'main', { 'f.txt': 'A\n' });
    const b = branch(dir, 'b', 'main', { 'f.txt': 'B\n' });
    const c = branch(dir, 'c', 'main', { 'c.txt': 'c' });
    const r = mb(dir, '--status', s2, `a@${a}`, `b@${b}`, `c@${c}`);
    assert.equal(r.status, 1, r.stderr);
    assert.match(last(r), /^MERGE-BATCH partial merged=2\/3 rejected=b:conflict /);
    assert.deepEqual(items(s2), [['a', 'merged'], ['b', 'conflict'], ['c', 'merged']]);
  });

  it('3 WHEN a branch moved past its sha THEN the item is moved and the rest merge', () => {
    const dir = repo();
    const s3 = statusFile(3);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    advance(dir, 'a', { 'a2.txt': 'a2' });
    const b = branch(dir, 'b', 'main', { 'b.txt': 'b' });
    const r = mb(dir, '--status', s3, `a@${a}`, `b@${b}`);
    assert.equal(r.status, 1, r.stderr);
    assert.match(last(r), / rejected=a:moved /);
    assert.deepEqual(items(s3), [['a', 'moved'], ['b', 'merged']]);
  });

  it('4 WHEN one item adds BAD THEN --no-bisect is red, and bisect rejects it as culprit and publishes the rest', () => {
    const dir = repo();
    const s4 = statusFile(4);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const bad = branch(dir, 'bad', 'main', { BAD: 'bad' });
    const c = branch(dir, 'c', 'main', { 'c.txt': 'c' });
    const three = [`a@${a}`, `bad@${bad}`, `c@${c}`];
    const before = rev(dir, 'main');
    let r = mb(dir, '--no-bisect', '--status', s4, ...three);
    assert.equal(r.status, 7, r.stderr);
    assert.deepEqual(items(s4).map(([, s]) => s), ['unmerged', 'unmerged', 'unmerged']);
    assert.equal(rev(dir, 'main'), before);
    r = mb(dir, '--status', s4, ...three);
    assert.equal(r.status, 1, r.stderr);
    assert.match(last(r), /^MERGE-BATCH partial merged=2\/3 rejected=bad:culprit /);
    assert.deepEqual(items(s4), [['a', 'merged'], ['bad', 'culprit'], ['c', 'merged']]);
    assert.ok(st(s4).items[1].log);
    for (const sha of [a, c]) assert.equal(git(dir, 'merge-base', '--is-ancestor', sha, 'main').status, 0);
    assert.notEqual(git(dir, 'merge-base', '--is-ancestor', bad, 'main').status, 0);
  });

  it('5 WHEN the base already has BAD THEN base-red, exit 5, main unchanged', () => {
    const dir = repo();
    const s5 = statusFile(5);
    commitFiles(dir, { BAD: 'bad' }, 'main goes red');
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const before = rev(dir, 'main');
    const r = mb(dir, '--status', s5, `a@${a}`);
    assert.equal(r.status, 5, r.stderr);
    assert.match(last(r), /^MERGE-BATCH base-red /);
    assert.equal(rev(dir, 'main'), before);
    assert.deepEqual(items(s5), [['a', 'unmerged']]);
  });

  it('6 WHEN main is checked out dirty in the main root THEN publish-blocked, exit 6, main unchanged', () => {
    const dir = repo();
    const s6 = statusFile(6);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    write(dir, 'f.txt', 'dirty\n');
    const before = rev(dir, 'main');
    const r = mb(dir, '--status', s6, `a@${a}`);
    assert.equal(r.status, 6, r.stderr);
    assert.match(r.stdout, /run: git -C \S+ merge --ff-only [0-9a-f]{40}/);
    assert.match(last(r), /^MERGE-BATCH publish-blocked merged=0\/1 /);
    assert.equal(rev(dir, 'main'), before);
    assert.deepEqual(items(s6), [['a', 'queued']]);
  });

  it('7 WHEN PR mode THEN gh merges in order with --match-head-commit, a refusal is publish-partial, nothing is pushed', () => {
    const dir = repo();
    const s7 = statusFile(7);
    const bare = join(root, 'remote7.git');
    git(root, 'init', '-q', '--bare', bare);
    const [a, b, c] = ['a', 'b', 'c'].map((n) => branch(dir, n, 'main', { [`${n}.txt`]: n }));
    git(dir, 'remote', 'add', 'origin', bare);
    git(dir, 'push', '-q', 'origin', 'main', 'a', 'b', 'c');
    const gh = ghStub(7);
    const refsBefore = git(bare, 'for-each-ref').stdout;
    const before = rev(dir, 'main');
    const prItems = [`a@${a}#11`, `b@${b}#12`, `c@${c}#13`];
    let r = mb(dir, '--mode', 'pr', '--status', s7, ...prItems, { ...gh.env, GH_REFUSE: '12' });
    assert.equal(r.status, 6, r.stderr);
    const calls = [`pr merge 11 --merge --match-head-commit ${a}`, `pr merge 12 --merge --match-head-commit ${b}`];
    assert.deepEqual(readLines(gh.log), calls);
    assert.deepEqual(items(s7), [['a', 'merged'], ['b', 'queued'], ['c', 'queued']]);
    assert.match(st(s7).items[1].reason, /not up to date/);
    assert.match(last(r), /^MERGE-BATCH publish-partial .* verified=n\/a /);
    assert.equal(git(bare, 'for-each-ref').stdout, refsBefore);
    assert.equal(rev(dir, 'main'), before);
    r = mb(dir, '--mode', 'pr', '--status', s7, ...prItems, gh.env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(last(r), /^MERGE-BATCH merged merged=3\/3 .* verified=no /);
    assert.equal(st(s7).verified, false);
  });

  it('8 WHEN --stale THEN hours 0 lists the branch and hours 9999 lists none', () => {
    const dir = repo();
    agedBranch(dir, 'old', 3);
    git(dir, 'branch', 'same');
    const r = mb(dir, '--stale', '--hours', '0');
    assert.equal(r.status, 0, r.stderr);
    const zero = JSON.parse(r.stdout);
    assert.deepEqual(zero.map((x) => x.branch), ['old']);
    assert.deepEqual(Object.keys(zero[0]).sort(), ['ageH', 'branch', 'oldestAt']);
    assert.ok(zero[0].ageH >= 3);
    assert.deepEqual(JSON.parse(mb(dir, '--stale', '--hours', '9999').stdout), []);
  });

  it('9 WHEN PR mode gets an item without #<pr> THEN exit 2 and nothing merges', () => {
    const dir = repo();
    const s9 = statusFile(9);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const before = rev(dir, 'main');
    const r = mb(dir, '--mode', 'pr', '--status', s9, `a@${a}`);
    assert.equal(r.status, 2);
    assert.equal(rev(dir, 'main'), before);
    assert.ok(!existsSync(join(dir, '.claude/worktrees/merge-batch')));
  });

  it('10 WHEN two items add BAD THEN 2 culprits and the clean one is published; three bad → red, exit 7', () => {
    const dir = repo();
    const s10 = statusFile(10);
    const x1 = branch(dir, 'x1', 'main', { BAD: 'bad' });
    const x2 = branch(dir, 'x2', 'main', { BAD: 'bad' });
    const c = branch(dir, 'c', 'main', { 'c.txt': 'c' });
    const r = mb(dir, '--status', s10, `x1@${x1}`, `x2@${x2}`, `c@${c}`);
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(items(s10), [['x1', 'culprit'], ['x2', 'culprit'], ['c', 'merged']]);
    assert.equal(git(dir, 'merge-base', '--is-ancestor', c, 'main').status, 0);
    const dir2 = repo();
    const s10b = statusFile('10b');
    const ys = ['y1', 'y2', 'y3'].map((n) => `${n}@${branch(dir2, n, 'main', { BAD: 'bad' })}`);
    const before2 = rev(dir2, 'main');
    const r2 = mb(dir2, '--status', s10b, ...ys);
    assert.equal(r2.status, 7, r2.stderr);
    assert.match(last(r2), /^MERGE-BATCH red merged=0\/3 /);
    assert.deepEqual(items(s10b), [['y1', 'culprit'], ['y2', 'culprit'], ['y3', 'unmerged']]);
    assert.equal(rev(dir2, 'main'), before2);
  });

  it('11 WHEN item B branched from A and A conflicts THEN B is rejected as depends:A', () => {
    const dir = repo();
    const s11 = statusFile(11);
    const a = branch(dir, 'A', 'main', { 'f.txt': 'A\n' });
    const b = branch(dir, 'B', 'A', { 'b.txt': 'b' });
    commitFiles(dir, { 'f.txt': 'M\n' }, 'main moves');
    const r = mb(dir, '--status', s11, `A@${a}`, `B@${b}`);
    const triples = st(s11).items.map((item) => [item.branch, item.status, item.reason]);
    assert.deepEqual(triples, [['A', 'conflict', 'conflict'], ['B', 'depends', 'depends:A']]);
    assert.match(last(r), /^MERGE-BATCH nothing merged=0\/2 /);
    assert.equal(r.status, 1);
  });

  it('12 WHEN main moves between merge and publish THEN publish-blocked, exit 6, main at the other commit', () => {
    const dir = repo();
    const s12 = statusFile(12);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const x = branch(dir, 'adv', 'main', { 'x.txt': 'x' });
    git(dir, 'switch', '-q', '-c', 'other');
    const r = mb(dir, '--status', s12, `a@${a}`, { MERGE_BATCH_PRE_PUBLISH: `git update-ref refs/heads/main ${x}` });
    assert.equal(r.status, 6, r.stderr);
    assert.match(r.stdout, /run: git update-ref refs\/heads\/main [0-9a-f]{40} [0-9a-f]{40}/);
    assert.equal(rev(dir, 'main'), x);
    assert.deepEqual(items(s12), [['a', 'queued']]);
  });

  it('13 WHEN every item moved THEN nothing, exit 1, and no gate runs', () => {
    const dir = repo();
    const s13 = statusFile(13);
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const b = branch(dir, 'b', 'main', { 'b.txt': 'b' });
    advance(dir, 'a', { 'a2.txt': 'a2' });
    advance(dir, 'b', { 'b2.txt': 'b2' });
    const r = mb(dir, '--status', s13, `a@${a}`, `b@${b}`);
    assert.equal(r.status, 1, r.stderr);
    assert.match(last(r), /^MERGE-BATCH nothing merged=0\/2 rejected=a:moved,b:moved /);
    assert.ok(!existsSync(gatesCounter(dir)));
  });

  it('14 WHEN another merge-batch holds the repo lock THEN exit 3, no worktree, its status file untouched', () => {
    const dir = repo();
    const s14 = statusFile(14);
    writeFileSync(s14, 'running\n');
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    const lock = join(dir, '.git', 'merge-batch.lock');
    const r = spawnSync('flock', [lock, MB, '--status', s14, `a@${a}`], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(r.status, 3, r.stderr);
    assert.match(r.stderr, /another merge-batch is running/);
    assert.ok(!existsSync(join(dir, '.claude/worktrees/merge-batch')));
    assert.equal(readFileSync(s14, 'utf8'), 'running\n');
  });

  it('15 WHEN --remote is not a plain remote name THEN exit 2 before any git call', () => {
    const dir = repo();
    const a = branch(dir, 'a', 'main', { 'a.txt': 'a' });
    for (const remote of ['-uevil', '--upload-pack=touch x', 'a/b']) {
      const r = mb(dir, `--remote=${remote}`, '--mode', 'pr', `a@${a}#1`);
      assert.equal(r.status, 2, remote);
      assert.match(r.stderr, /--remote must be a remote name/, remote);
    }
    assert.ok(!existsSync(join(dir, '.claude/worktrees/merge-batch')));
  });

  it('16 WHEN --status sits beside other files THEN gate statuses go to <status>.gates and the files stay', () => {
    const dir = repo();
    const statusDir = join(root, 'case16');
    mkdirSync(statusDir);
    const s16 = join(statusDir, 'run.json');
    const mine = join(statusDir, 'batch.json');
    writeFileSync(mine, 'mine\n');
    const bad = branch(dir, 'bad', 'main', { BAD: 'bad' });
    const c = branch(dir, 'c', 'main', { 'c.txt': 'c' });
    const r = mb(dir, '--status', s16, `bad@${bad}`, `c@${c}`);
    assert.equal(r.status, 1, r.stderr);
    assert.equal(readFileSync(mine, 'utf8'), 'mine\n');
    assert.equal(st(s16).gateJson, join(`${s16}.gates`, 'batch.json'));
    assert.ok(existsSync(join(`${s16}.gates`, 'probe-base.json')));
  });

  it('17 WHEN the gate was stopped to free memory THEN exit 3 says to run it again, no branch is rejected, and a second run merges', () => {
    const dir = repo();
    const s17 = statusFile(17);
    const marker = join(root, 'stopped-once');
    const step = { name: 'big', run: `test -e '${marker}' || { touch '${marker}'; exit 75; }`, heavy: false };
    const config = { version: 1, base: 'main', full: { steps: [step] }, merge: { target: 'main', mode: 'local', batch: 4 } };
    commitFiles(dir, { '.claude/gate.json': JSON.stringify(config) }, 'a step that is stopped once');
    const good = branch(dir, 'good', 'main', { 'g.txt': 'g' });
    const before = rev(dir, 'main');
    let r = mb(dir, '--status', s17, `good@${good}`);
    assert.equal(r.status, 3, r.stdout);
    assert.match(r.stderr, /merge-batch: gate was stopped to free memory \(exit 75\), not a test failure; run merge-batch again; see \S+\.log/);
    assert.deepEqual(items(s17), [['good', 'unmerged']]);
    assert.equal(rev(dir, 'main'), before);
    r = mb(dir, '--status', s17, `good@${good}`);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(items(s17), [['good', 'merged']]);
  });
});
