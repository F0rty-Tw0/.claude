import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  BUILD_MEM_FLOOR_GB: '0',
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
});
