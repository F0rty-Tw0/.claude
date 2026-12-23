import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { text as readText } from 'node:stream/consumers';
import { after, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const SCRIPT = join(import.meta.dirname, 'desk');
const tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'desk-')));
const FAKE_CLAUDE = `
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const file = (name) => join(__dirname, name);
const read = (name) => readFileSync(file(name), 'utf8');
const save = (rows) => writeFileSync(file('sessions.json'), JSON.stringify(rows));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const args = process.argv.slice(2);
const rows = readList('sessions.json');

// The test may be writing the file at this moment, so half a file is read again.
function readList(name) {
  for (let left = 50; ; left -= 1) {
    try {
      return JSON.parse(read(name));
    } catch (error) {
      if (left === 0) throw error;
    }
    sleep(10);
  }
}

function listed() {
  if (!existsSync(file('sessions-queue.json'))) return rows;
  const [first, ...rest] = readList('sessions-queue.json');
  if (rest.length > 0) writeFileSync(file('sessions-queue.json'), JSON.stringify(rest));
  return first;
}

function agentsFails() {
  if (!existsSync(file('agents-fail'))) return false;
  const text = read('agents-fail').trim();
  if (text === '') return true;
  const left = Number(text);
  if (left > 0) writeFileSync(file('agents-fail'), String(left - 1));
  return left > 0;
}

function fail(text) {
  process.stderr.write(text);
  process.exitCode = 1;
}

function launch() {
  if (existsSync(file('bg-fail'))) return fail(read('bg-fail'));
  if (existsSync(file('bg-no-id'))) return console.log('ok');
  for (let left = 1000; left > 0 && existsSync(file('bg-hold')); left -= 1) sleep(20);
  const requestPath = args.at(-1).split(' Read ')[1].split(' and carry it out')[0];
  writeFileSync(file('request-at-launch'), readFileSync(requestPath));
  const id = String(rows.length + 1).padStart(8, '0');
  const name = args[args.indexOf('--name') + 1];
  save([...rows, { id, name, kind: 'background', state: 'working', status: 'busy' }]);
  console.log('warning: example warning');
  console.log('backgrounded · ' + id + ' · ' + name);
  console.log('  claude agents             list sessions');
}

// Longer than the limits the tests set, but it ends by itself if the desk sets none.
function hang(name) {
  if (existsSync(file(name))) sleep(6000);
}

function stop(id) {
  hang('stop-hang');
  if (existsSync(file('stop-fail'))) return fail('stop failed\\n');
  save(rows.map((row) => (row.id === id ? { ...row, state: 'stopped' } : row)));
  console.log('stopped ' + id);
}

appendFileSync(file('calls.jsonl'), JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
if (args.join(' ') === 'agents --json --all') {
  if (existsSync(file('replaces'))) writeFileSync(read('replaces'), 'newer');
  hang('agents-hang');
  const list = agentsFails() ? null : listed();
  if (list === null) fail('no session list\\n');
  else console.log(JSON.stringify(list));
} else if (args[0] === '--bg') launch();
else if (args[0] === 'stop') stop(args[1]);
else fail('unexpected arguments\\n');
`;
// Loaded into the desk with --require: the first 3 reads of the board, the seen states and the token fail.
const BUSY_FILES = `
const fs = require('node:fs');
const { basename } = require('node:path');
const { existsSync, readFileSync } = fs;
const left = new Map([['board.json', 3], ['seen.json', 3], ['waiter', 3]]);
const isBusy = (path) => left.get(basename(String(path))) > 0;
fs.existsSync = (path) => !isBusy(path) && existsSync(path);
fs.readFileSync = (path, ...rest) => {
  if (!isBusy(path)) return readFileSync(path, ...rest);
  left.set(basename(path), left.get(basename(path)) - 1);
  throw Object.assign(new Error('busy: ' + path), { code: 'EBUSY' });
};
`;
// Loaded with --require: leaves a file when the desk reads its input, and when it finds the board locked.
const SIGNALS = `
const fs = require('node:fs');
const { join } = require('node:path');
const { readFileSync, writeFileSync } = fs;
const signal = (name) => writeFileSync(join(__dirname, name), '');
fs.readFileSync = (path, ...rest) => {
  if (path === 0) signal('reads-input');
  return readFileSync(path, ...rest);
};
fs.writeFileSync = (path, ...rest) => {
  try {
    return writeFileSync(path, ...rest);
  } catch (error) {
    if (error.code === 'EEXIST') signal('finds-lock');
    throw error;
  }
};
`;
const GONE_PID = '999999999'; // above the highest process id of every system
const CHILD_TIMEOUT_MS = 30_000;
const templateRepo = join(tempRoot, 'template');
const children = new Set();
let made = 0;

after(async () => {
  const closings = [...children].map((child) => once(child, 'close'));

  for (const child of children) child.kill();
  await Promise.all(closings);
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
});

async function until(isTrue) {
  const end = Date.now() + 20_000;

  while (!isTrue()) {
    assert.ok(Date.now() < end, `never true: ${isTrue}`);
    await delay(20);
  }
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);

  return result.stdout.trim();
}

mkdirSync(templateRepo);
git(templateRepo, 'init', '-q', '-b', 'main');
git(templateRepo, 'config', 'user.name', 'Test');
git(templateRepo, 'config', 'user.email', 'test@example.com');
git(templateRepo, 'commit', '-q', '--allow-empty', '-m', 'first');

function makeRepo(path) {
  cpSync(templateRepo, path, { recursive: true });

  return path;
}

function boardDir(home, repo) {
  const key = repo.replaceAll('\\', '/').toLowerCase();
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 8);

  return join(home, `${basename(repo)}-${hash}`);
}

// `dir` is the repo's board folder, `fake` the folder where a test drops agents-fail, agents-hang, bg-fail, bg-no-id,
// bg-hold (a launch lasts as long as this file exists), stop-fail, stop-hang, sessions-queue.json (one list per call, null
// fails, the last one repeats) and replaces (path of the waiter file, to overwrite it during the session list). A launch
// leaves request-at-launch there, a copy of the request file. The input of `desk` may be a promise: stdin then stays open.
function world() {
  made += 1;

  const base = join(tempRoot, String(made));
  const repo = makeRepo(join(base, 'repo'));
  const home = join(base, 'desk-home');
  const fake = join(base, 'fake');
  const claude = join(fake, 'claude.cjs');
  const callsFile = join(fake, 'calls.jsonl');
  const dir = boardDir(home, repo);
  const readBoardFile = (name) => readFileSync(join(dir, name), 'utf8');
  const sessions = (rows) => writeFileSync(join(fake, 'sessions.json'), JSON.stringify(rows));

  mkdirSync(fake);
  writeFileSync(claude, FAKE_CLAUDE);
  sessions([]);

  async function desk(args, { input = '', cwd = repo, env = {} } = {}) {
    const fullEnv = { ...process.env, DESK_HOME: home, DESK_CLAUDE: claude, DESK_POLL_MS: '50', ...env };
    const child = spawn(process.execPath, [SCRIPT, ...args], { cwd, env: fullEnv, timeout: CHILD_TIMEOUT_MS });
    const closed = once(child, 'close');

    children.add(child);
    child.on('close', () => children.delete(child));
    child.stdin.on('error', () => {}); // a refused command exits without reading its input
    Promise.resolve(input).then((text) => child.stdin.end(text));

    const [stdout, stderr, [status]] = await Promise.all([readText(child.stdout), readText(child.stderr), closed]);
    const result = { status, stdout, stderr };

    return result;
  }

  function calls() {
    if (!existsSync(callsFile)) return [];

    const lines = readFileSync(callsFile, 'utf8').split('\n').slice(0, -1); // the fake may still be writing the last one

    return lines.map((line) => JSON.parse(line));
  }

  function report(slug, text) {
    mkdirSync(join(dir, 'reports'), { recursive: true });
    writeFileSync(join(dir, 'reports', `${slug}.md`), text);
  }

  // Adds a commit to the branch, made from HEAD when it is new, without a checkout. Returns the sha.
  function commitOn(branch) {
    const ref = `refs/heads/${branch}`;
    const isKnown = spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: repo }).status === 0;
    const parent = isKnown ? ref : 'HEAD';
    const sha = git(repo, 'commit-tree', 'HEAD^{tree}', '-p', parent, '-m', `work on ${branch}`);

    git(repo, 'update-ref', ref, sha);

    return sha;
  }

  function subfolder() {
    const path = join(repo, 'sub');

    mkdirSync(path, { recursive: true });

    return path;
  }

  return {
    repo, home, dir, fake, desk, sessions, calls, report, commitOn, subfolder,
    board: () => JSON.parse(readBoardFile('board.json')),
    seen: () => JSON.parse(readBoardFile('seen.json')),
    requestFile: (slug) => readBoardFile(join('requests', `${slug}.md`)),
    head: () => git(repo, 'rev-parse', 'HEAD'),
  };
}

function writeBoard(w, rows) {
  const empty = { mode: 'auto', after: [], stored: 'queued', target: null, baseSha: null, sessionId8: null, addedAt: null, note: null };
  const fullRows = rows.map((row) => ({ ...empty, ...row }));

  mkdirSync(w.dir, { recursive: true });
  writeFileSync(join(w.dir, 'board.json'), JSON.stringify(fullRows));
}

const startedRow = (w, slug, sessionId8, mode = 'auto') => ({ slug, mode, stored: 'started', target: 'main', baseSha: w.head(), sessionId8 });

const writeSeen = (w, seen) => writeFileSync(join(w.dir, 'seen.json'), JSON.stringify(seen));

// One started row, last seen as working.
function workingWorld(state) {
  const w = world();

  writeBoard(w, [startedRow(w, 'abc', '00000001')]);
  writeSeen(w, { abc: { state: 'working', sha: null } });
  w.sessions([{ id: '00000001', state }]);

  return w;
}

// A null state is a session list that fails.
function queueSessions(w, states) {
  const lists = states.map((state) => state && [{ id: '00000001', state }]);

  writeFileSync(join(w.fake, 'sessions-queue.json'), JSON.stringify(lists));
}

const callsOf = (w, name) => w.calls().filter(({ args }) => args[0] === name);
const launches = (w) => callsOf(w, '--bg');
const stops = (w) => callsOf(w, 'stop');

function startedRows(w, count) {
  const ids = Array.from({ length: count }, (_, index) => String(index + 1).padStart(8, '0'));

  return ids.map((id) => startedRow(w, `row-${id}`, id));
}

function preload(w, code) {
  const path = join(w.fake, 'preload.cjs');
  writeFileSync(path, code);

  return { NODE_OPTIONS: `--require "${path.replaceAll('\\', '/')}"` };
}

// Runs a command while `start` launches its first row. The launch ends once the command waits for the lock, or, should
// it not wait, is done or launches a row itself.
async function duringLaunch(w, args, input = '') {
  const hold = join(w.fake, 'bg-hold');
  let isDone = false;
  writeFileSync(hold, '');
  const starting = w.desk(['start']);
  await until(() => launches(w).length === 1);

  const other = w.desk(args, { input, env: preload(w, SIGNALS) }).finally(() => {
    isDone = true;
  });
  await until(() => isDone || existsSync(join(w.fake, 'finds-lock')) || launches(w).length > 1);
  rmSync(hold);

  return Promise.all([starting, other]);
}

async function addAll(w, slugs) {
  for (const slug of slugs) {
    const r = await w.desk(['add', slug, '--mode', 'auto'], { input: 'x' });

    assert.equal(r.status, 0, r.stderr);
  }
}

describe('desk', { concurrency: 4 }, () => {
  it('add writes the brief unchanged and a queued row, status prints it', async () => {
    const w = world();
    const text = 'Fix the `login` "bug" for $USER, größer\nBase: my own line';

    assert.equal((await w.desk(['add', 'login-fix', '--mode', 'auto'], { input: text })).status, 0);
    assert.ok(w.requestFile('login-fix').includes(`\n${text}\n`));

    const [{ addedAt, ...row }] = w.board();
    assert.deepEqual(row, {
      slug: 'login-fix', mode: 'auto', after: [], stored: 'queued', target: null, baseSha: null, sessionId8: null, note: null,
    });
    assert.ok(Date.parse(addedAt) > 0, addedAt);
    assert.deepEqual(w.seen(), { 'login-fix': { state: 'queued', sha: null } });

    const r = await w.desk(['status']);
    assert.equal(r.stdout, 'login-fix  queued  auto\n1 queued\n');
    assert.deepEqual(w.calls(), []); // nothing started: no claude call
  });

  it('the request file names the report path with forward slashes', async () => {
    const w = world();
    await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x' });

    const reportPath = `${w.dir.replaceAll('\\', '/')}/reports/abc.md`;
    assert.ok(w.requestFile('abc').includes(`write \`${reportPath}\``), w.requestFile('abc'));
  });

  it('the grant line of a real brief reads as no grant', async () => {
    const { isGranted } = await import('../mods/handoff-trigger/hooks/boundary.ts');
    const w = world();
    await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x' });

    assert.equal(isGranted(w.requestFile('abc')), false);
    assert.match(w.requestFile('abc'), /## Standing grants\nNo autonomy: .*commit on their own branch/);
  });

  it('a subfolder and a linked worktree share the board; two repos with one name do not', async () => {
    const w = world();
    const linked = join(w.home, '..', 'linked');
    const otherRepo = makeRepo(join(w.home, '..', 'other', 'repo'));
    git(w.repo, 'worktree', 'add', '-q', '-b', 'linked', linked);
    await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x' });

    for (const cwd of [w.subfolder(), linked]) {
      assert.equal((await w.desk(['status'], { cwd })).stdout, 'abc  queued  auto\n1 queued\n', cwd);
    }
    assert.equal((await w.desk(['status'], { cwd: otherRepo })).stdout, 'board empty\n');
  });

  for (const [name, args, input, status, reason] of [
    ['used slug', ['add', 'abc', '--mode', 'auto'], 'x', 1, /already on the board/],
    ['unknown --after', ['add', 'new', '--mode', 'auto', '--after', 'nope'], 'x', 1, /unknown request: nope/],
    ['empty text', ['add', 'new', '--mode', 'auto'], ' \n', 1, /empty request/],
    ['bad slug', ['add', 'A_b', '--mode', 'auto'], 'x', 2, /usage/],
    ['2 characters', ['add', 'ab', '--mode', 'auto'], 'x', 2, /usage/],
    ['41 characters', ['add', 'a'.repeat(41), '--mode', 'auto'], 'x', 2, /usage/],
    ['no mode', ['add', 'new'], 'x', 2, /usage/],
    ['wrong mode', ['add', 'new', '--mode', 'fast'], 'x', 2, /usage/],
    ['two modes', ['add', 'new', '--mode', 'review', '--mode', 'auto'], 'x', 2, /usage/],
    ['unknown second --after', ['add', 'new', '--mode', 'auto', '--after', 'nope', '--after', 'abc'], 'x', 1, /unknown request: nope/],
    ['unknown option', ['status', '--mode', 'auto'], '', 2, /usage/],
    ['unknown command', ['merge', 'abc'], '', 2, /usage/],
    ['wait with a slug', ['wait', 'abc'], '', 2, /wait takes no slug/],
  ]) {
    it(`refuses: ${name}`, async () => {
      const w = world();
      const boardFile = join(w.dir, 'board.json');
      await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'first' });
      const before = readFileSync(boardFile);

      const r = await w.desk(args, { input });

      assert.equal(r.status, status, r.stderr);
      assert.match(r.stderr, reason);
      assert.deepEqual(readFileSync(boardFile), before);
      assert.equal(existsSync(join(w.dir, 'requests', 'new.md')), false);
      assert.ok(w.requestFile('abc').includes('\nfirst\n'));
      assert.equal(existsSync(join(w.dir, 'lock')), false);
    });
  }

  it('a refused first add leaves no board folder', async () => {
    const w = world();

    const empty = await w.desk(['add', 'abc', '--mode', 'auto'], { input: '' });
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /empty request/);
    assert.equal(existsSync(w.home), false);

    const unknown = await w.desk(['add', 'abc', '--mode', 'auto', '--after', 'nope'], { input: 'x' }); // refused under the lock
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown request: nope/);
    assert.equal(existsSync(w.home), false);
  });

  it('--after takes a list, repeats, and both together', async () => {
    const w = world();
    await addAll(w, ['aaa', 'bbb', 'ccc']);

    await w.desk(['add', 'ddd', '--mode', 'auto', '--after', 'aaa', '--after', 'bbb'], { input: 'x' });
    await w.desk(['add', 'eee', '--mode', 'auto', '--after', 'aaa,bbb', '--after', 'ccc'], { input: 'x' });

    assert.deepEqual(w.board().slice(3).map((row) => row.after), [['aaa', 'bbb'], ['aaa', 'bbb', 'ccc']]);
  });

  it('refuses a submodule and a bare repo', async () => {
    const w = world();
    const bare = join(w.home, '..', 'bare.git');
    git(w.repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', templateRepo, 'part');
    git(w.repo, 'clone', '-q', '--bare', templateRepo, bare);

    for (const cwd of [join(w.repo, 'part'), bare]) {
      const r = await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x', cwd });

      assert.equal(r.status, 1, cwd);
      assert.match(r.stderr, /no \.git entry: .* submodule or a bare repo/);
    }
    assert.equal(existsSync(w.home), false);
  });

  it('the request file tells the session to stop at review, to push nothing and to leave every question to the user', async () => {
    const w = world();
    await addAll(w, ['abc']);

    assert.match(w.requestFile('abc'), /^Stop after: REVIEW\. Never run skill:finishing-a-development-branch/m);
    assert.match(w.requestFile('abc'), /^Git rule: .*Never push, open a PR or merge/m);
    assert.match(w.requestFile('abc'), /^Question rule: every question waits for the user\. Never label an option/m);
  });

  it('refuses ~/.claude as root and a folder outside git', async () => {
    const w = world();
    const userHome = join(w.home, '..', 'user');
    const claudeRepo = makeRepo(join(userHome, '.claude'));
    const env = { HOME: userHome, USERPROFILE: userHome };

    const inClaude = await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x', cwd: claudeRepo, env });
    assert.equal(inClaude.status, 1);
    assert.match(inClaude.stderr, /~\/\.claude/);

    const outside = await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x', cwd: userHome });
    assert.equal(outside.status, 1);
    assert.match(outside.stderr, /not a git repo/);
    assert.equal(existsSync(w.home), false);
  });

  it('status shows ready with the full sha, waiting with its question, and records both as seen', async () => {
    const w = world();
    const sha = w.commitOn('worktree-desk-aaa');
    writeBoard(w, [startedRow(w, 'aaa', '00000001'), startedRow(w, 'bbb', '00000002', 'review')]);
    w.sessions([{ id: '00000001', state: 'done' }, { id: '00000002', state: 'done' }]);
    w.report('aaa', `done worktree-desk-aaa@${sha}\nsummary\n`);
    w.report('bbb', 'blocked Which provider?\n');

    const r = await w.desk(['status']);

    assert.equal(r.stdout, [
      `aaa  ready  auto  [00000001]  worktree-desk-aaa@${sha}`,
      'bbb  waiting  review  [00000002]  Which provider?',
      '1 waiting, 1 ready',
      '',
    ].join('\n'));
    assert.deepEqual(w.seen(), { aaa: { state: 'ready', sha }, bbb: { state: 'waiting', sha: null } });
  });

  it('status shows the open prompt of a session without a report, the reason of a failed row, after and note', async () => {
    const w = world();
    writeBoard(w, [
      startedRow(w, 'aaa', '00000001'),
      startedRow(w, 'bbb', '00000002'),
      startedRow(w, 'ccc', '00000003'),
      { slug: 'ddd', after: ['aaa', 'bbb'], note: 'Workspace not trusted.' },
    ]);
    w.sessions([
      { id: '00000001', state: 'blocked', waitingFor: 'permission\nprompt' },
      { id: '00000002', state: 'done' },
      { id: '00000003', state: 'working' },
    ]);
    w.report('bbb', 'failed tests red\n');
    w.report('ccc', `done main@${w.head()}\n`);

    assert.equal((await w.desk(['status'])).stdout, [
      'aaa  waiting  auto  [00000001]  permission prompt',
      'bbb  failed  auto  [00000002]  tests red',
      'ccc  working  auto  [00000003]',
      'ddd  queued  auto  after aaa,bbb  note: Workspace not trusted.',
      '1 working, 1 waiting, 1 failed, 1 queued',
      '',
    ].join('\n'));
    assert.deepEqual(w.seen().ccc, { state: 'working', sha: null }); // an early report is no change of its own
  });

  it('a report of another state lends its text to no row', async () => {
    const w = world();
    writeBoard(w, [startedRow(w, 'aaa', '00000001'), startedRow(w, 'bbb', '00000002'), startedRow(w, 'ccc', '00000003')]);
    w.sessions([
      { id: '00000001', state: 'failed' },
      { id: '00000002', state: 'blocked', waitingFor: 'permission prompt' },
      { id: '00000003', state: 'blocked' },
    ]);
    w.report('aaa', 'blocked Which provider?\n');
    w.report('bbb', 'failed tests red\n');
    w.report('ccc', 'failed tests red\n');

    assert.equal((await w.desk(['status'])).stdout, [
      'aaa  failed  auto  [00000001]',
      'bbb  waiting  auto  [00000002]  permission prompt',
      'ccc  waiting  auto  [00000003]',
      '2 waiting, 1 failed',
      '',
    ].join('\n'));
  });

  it('a report whose sha is the base commit, or not the branch tip, reads check', async () => {
    const w = world();
    const oldSha = w.commitOn('moved-on');
    w.commitOn('moved-on');
    writeBoard(w, [startedRow(w, 'aaa', '00000001'), startedRow(w, 'bbb', '00000002')]);
    w.sessions([{ id: '00000001', state: 'done' }, { id: '00000002', state: 'done' }]);
    w.report('aaa', `done main@${w.head()}\n`);
    w.report('bbb', `done moved-on@${oldSha}\n`);

    const r = await w.desk(['status']);

    assert.equal(r.stdout, 'aaa  check  auto  [00000001]\nbbb  check  auto  [00000002]\n2 check\n');
    assert.deepEqual(w.seen(), { aaa: { state: 'check', sha: w.head() }, bbb: { state: 'check', sha: oldSha } });
  });

  it('status hides cancelled rows, --all shows them', async () => {
    const w = world();
    writeBoard(w, [{ slug: 'aaa' }, { slug: 'bbb', stored: 'cancelled' }]);

    assert.equal((await w.desk(['status'])).stdout, 'aaa  queued  auto\n1 queued\n');
    assert.deepEqual(w.seen(), { aaa: { state: 'queued', sha: null } });
    assert.equal((await w.desk(['status', '--all'])).stdout, 'aaa  queued  auto\nbbb  cancelled  auto\n1 queued, 1 cancelled\n');
  });

  it('a failing session list exits 1 and changes nothing', async () => {
    const w = world();
    writeBoard(w, [startedRow(w, 'aaa', '00000001')]);
    const seenText = '{"aaa":{"state":"working","sha":null}}';
    writeFileSync(join(w.dir, 'seen.json'), seenText);
    writeFileSync(join(w.fake, 'agents-fail'), '');

    const r = await w.desk(['status']);

    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /claude agents/);
    assert.equal(readFileSync(join(w.dir, 'seen.json'), 'utf8'), seenText);
  });

  it('a session list that hangs counts as a failed one', async () => {
    const w = workingWorld('blocked');
    const env = { DESK_LIST_TIMEOUT_MS: '300' };
    writeFileSync(join(w.fake, 'agents-hang'), '');

    const r = await w.desk(['status'], { env });
    assert.deepEqual([r.status, r.stdout], [1, '']);
    assert.match(r.stderr, /claude agents failed: .*ETIMEDOUT/);

    const begin = performance.now();
    const waited = await w.desk(['wait'], { env });
    assert.deepEqual([waited.status, waited.stdout], [1, '']);
    assert.match(waited.stderr, /claude agents failed: .*ETIMEDOUT/);
    assert.ok(performance.now() - begin > 1500, 'gave up before the 5th list');
  });

  it('cancel does not wait for a stop that hangs, and keeps the working session', async () => {
    const w = workingWorld('working');
    writeFileSync(join(w.fake, 'stop-hang'), '');

    const r = await w.desk(['cancel', 'abc'], { env: { DESK_LIST_TIMEOUT_MS: '2000' } });

    assert.equal(r.status, 1);
    assert.match(r.stderr, /still working: .*ETIMEDOUT/);
    assert.equal(w.board()[0].stored, 'started');
  });

  it('a damaged board file is refused, not replaced', async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, 'board.json'), '[{"slug":');

    const r = await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x' });

    assert.equal(r.status, 1);
    assert.match(r.stderr, /board\.json/);
    assert.equal(readFileSync(join(w.dir, 'board.json'), 'utf8'), '[{"slug":');
  });

  it('a report with a revision expression for a branch reads check', async () => {
    const w = world();
    const parentSha = w.commitOn('moved-on');
    w.commitOn('moved-on');
    writeBoard(w, [startedRow(w, 'aaa', '00000001')]);
    w.sessions([{ id: '00000001', state: 'done' }]);
    w.report('aaa', `done moved-on~1@${parentSha}\n`);

    assert.equal((await w.desk(['status'])).stdout, 'aaa  check  auto  [00000001]\n1 check\n');
  });

  it('starts with the exact arguments, from the root, and records the row', async () => {
    const w = world();
    await w.desk(['add', 'abc', '--mode', 'auto'], { input: 'x\nBase: mine' });
    const head = w.head();

    const r = await w.desk(['start'], { cwd: w.subfolder() });

    assert.equal(r.stdout, 'started abc [00000001]\n'); // id found behind the warning line
    const [call] = launches(w);
    assert.equal(call.cwd, w.repo);
    assert.deepEqual(call.args.slice(0, 7), ['--bg', '--worktree', 'desk-abc', '--name', 'desk-abc', '--permission-mode', 'auto']);
    assert.equal(call.args[7], '--settings');
    assert.equal(call.args.length, 10);

    const settings = JSON.parse(call.args[8]);
    assert.deepEqual(settings.permissions.deny, [
      'Bash(git push *)', 'PowerShell(git push *)', 'Bash(gh pr create *)', 'PowerShell(gh pr create *)',
    ]);
    assert.equal(settings.worktree.baseRef, 'head');
    assert.match(call.args[9], /^\/flow --auto Read \S.*requests\/abc\.md and carry it out\.$/);
    assert.ok(w.requestFile('abc').includes('x\nBase: mine\n')); // the user's own line stays
    assert.ok(w.requestFile('abc').includes(`\nBase: ${head}\n`));
    assert.ok(!w.requestFile('abc').includes('set by desk start'));
    assert.equal(readFileSync(join(w.fake, 'request-at-launch'), 'utf8'), w.requestFile('abc')); // Base was there in time

    const [row] = w.board();
    assert.deepEqual([row.stored, row.target, row.baseSha, row.sessionId8, row.note], ['started', 'main', head, '00000001', null]);
    assert.deepEqual(w.seen(), { abc: { state: 'working', sha: null } });
  });

  it('review mode starts /flow without --auto', async () => {
    const w = world();
    await w.desk(['add', 'abc', '--mode', 'review'], { input: 'x' });

    await w.desk(['start']);

    const [call] = launches(w);
    assert.match(call.args[9], /^\/flow Read \S.*requests\/abc\.md and carry it out\.$/);
  });

  it('starts 3 of 4, and the 4th once one is waiting', async () => {
    const w = world();
    await addAll(w, ['aaa', 'bbb', 'ccc', 'ddd']);

    assert.equal((await w.desk(['start'])).stdout, [
      'started aaa [00000001]', 'started bbb [00000002]', 'started ccc [00000003]', 'ddd: no free slot', '',
    ].join('\n'));

    w.sessions([{ id: '00000001', state: 'blocked' }, { id: '00000002', state: 'working' }, { id: '00000003', state: 'working' }]);
    assert.equal((await w.desk(['start'])).stdout, 'started ddd [00000004]\n');
  });

  it('never has more than 5 open', async () => {
    const w = world();
    const rows = startedRows(w, 5);
    writeBoard(w, [...rows, { slug: 'next' }]);
    w.sessions(rows.map(({ sessionId8 }) => ({ id: sessionId8, state: 'blocked' })));

    const r = await w.desk(['start']);

    assert.equal(r.stdout, 'next: no free slot\n');
    assert.equal(r.status, 0);
    assert.deepEqual(launches(w), []);
  });

  it('ready and failed rows free both limits', async () => {
    const w = world();
    const rows = startedRows(w, 5);
    const sha = w.commitOn('work');
    await addAll(w, ['next']); // writes the request file
    writeBoard(w, [...rows, { slug: 'next' }]);
    w.sessions(rows.map(({ sessionId8 }) => ({ id: sessionId8, state: 'done' })));
    for (const { slug } of rows.slice(0, 3)) w.report(slug, `done work@${sha}\n`);
    for (const { slug } of rows.slice(3)) w.report(slug, 'failed tests red\n');

    assert.equal((await w.desk(['start'])).stdout, 'started next [00000006]\n');
    assert.equal(callsOf(w, 'agents').length, 1);
  });

  it('a row waits for --after and starts once that row is cancelled', async () => {
    const w = world();
    await addAll(w, ['aaa']);
    await w.desk(['add', 'bbb', '--mode', 'auto', '--after', 'aaa'], { input: 'x' });
    await addAll(w, ['ccc']);

    assert.equal((await w.desk(['start'])).stdout, 'started aaa [00000001]\nbbb: waits for aaa\nstarted ccc [00000002]\n');
    assert.equal((await w.desk(['cancel', 'aaa'])).status, 0);
    assert.equal((await w.desk(['start'])).stdout, 'started bbb [00000003]\n');
  });

  it('names only the rows still waited for', async () => {
    const w = world();
    writeBoard(w, [
      { slug: 'aaa', stored: 'cancelled' },
      startedRow(w, 'bbb', '00000001'),
      startedRow(w, 'ccc', '00000002'),
      { slug: 'ddd', after: ['aaa', 'bbb', 'ccc'] },
    ]);
    w.sessions([{ id: '00000001', state: 'working' }, { id: '00000002', state: 'working' }]);

    assert.equal((await w.desk(['start'])).stdout, 'ddd: waits for bbb,ccc\n');
  });

  it('a failed launch keeps the row queued with the reason and stops there', async () => {
    const w = world();
    const reason = 'Workspace not trusted. Run `claude` in X once and accept the trust prompt, then retry.';
    await addAll(w, ['aaa', 'bbb']);
    writeFileSync(join(w.fake, 'bg-fail'), `${reason}\nsecond line\n`);

    const r = await w.desk(['start']);

    assert.equal(r.status, 1);
    assert.match(r.stderr, /aaa.*Workspace not trusted/);
    assert.deepEqual(w.board().map(({ stored, note }) => [stored, note]), [['queued', reason], ['queued', null]]);
    assert.equal(launches(w).length, 1);
    assert.equal((await w.desk(['status'])).stdout, `aaa  queued  auto  note: ${reason}\nbbb  queued  auto\n2 queued\n`);

    rmSync(join(w.fake, 'bg-fail'));
    assert.equal((await w.desk(['start'])).status, 0);
    assert.equal(w.board()[0].note, null);
  });

  it('output without an id counts as a failed launch', async () => {
    const w = world();
    await addAll(w, ['abc']);
    writeFileSync(join(w.fake, 'bg-no-id'), '');

    assert.equal((await w.desk(['start'])).status, 1);
    const [row] = w.board();
    assert.deepEqual([row.stored, row.note, row.sessionId8], ['queued', 'ok', null]);
  });

  it('skips a row whose worktree folder exists', async () => {
    const w = world();
    await addAll(w, ['abc']);
    mkdirSync(join(w.repo, '.claude', 'worktrees', 'desk-abc'), { recursive: true });

    const r = await w.desk(['start']);

    assert.equal(r.stdout, 'abc: folder .claude/worktrees/desk-abc exists; cancel it and add it again under a new slug\n');
    assert.equal(r.status, 0);
    assert.deepEqual(launches(w), []);
  });

  it('refuses start on a detached HEAD', async () => {
    const w = world();
    await addAll(w, ['abc']);
    git(w.repo, 'checkout', '-q', '--detach');

    const r = await w.desk(['start']);

    assert.equal(r.status, 1);
    assert.match(r.stderr, /not on a branch/);
    assert.deepEqual(w.calls(), []);
  });

  it('start with nothing queued says so', async () => {
    const w = world();

    assert.equal((await w.desk(['start'])).stdout, 'nothing queued\n');
    assert.deepEqual(w.calls(), []);
  });

  it('a request added while start runs stays on the board', async () => {
    const w = world();
    await addAll(w, ['aaa']);

    const results = await duringLaunch(w, ['add', 'late', '--mode', 'auto'], 'x');

    assert.deepEqual(results.map(({ status }) => status), [0, 0]);
    assert.deepEqual(w.board().map(({ slug, stored }) => [slug, stored]), [['aaa', 'started'], ['late', 'queued']]);
  });

  it('an add whose input is still open neither holds up start nor undoes it', async () => {
    const w = world();
    await addAll(w, ['aaa']);
    const { promise: input, resolve: sendInput } = Promise.withResolvers();
    const adding = w.desk(['add', 'late', '--mode', 'auto'], { input, env: preload(w, SIGNALS) });
    await until(() => existsSync(join(w.fake, 'reads-input')));

    assert.equal((await w.desk(['start'])).stdout, 'started aaa [00000001]\n');
    sendInput('x');

    assert.equal((await adding).status, 0);
    assert.deepEqual(w.board().map(({ slug, sessionId8 }) => [slug, sessionId8]), [['aaa', '00000001'], ['late', null]]);
  });

  it('8 adds at once all end on the board', async () => {
    const w = world();
    const slugs = Array.from({ length: 8 }, (_, index) => `row-${index}`);

    const results = await Promise.all(slugs.map((slug) => w.desk(['add', slug, '--mode', 'auto'], { input: 'x' })));

    assert.deepEqual(results.map(({ status, stderr }) => [status, stderr]), slugs.map(() => [0, '']));
    assert.deepEqual(w.board().map(({ slug }) => slug).sort(), slugs);
    assert.equal(existsSync(join(w.dir, 'lock')), false);
  });

  it('two starts at once launch a row once', async () => {
    const w = world();
    await addAll(w, ['aaa']);

    const [first, second] = await duringLaunch(w, ['start']);

    assert.equal(first.stdout, 'started aaa [00000001]\n');
    assert.equal(second.stdout, 'nothing queued\n');
    assert.equal(launches(w).length, 1);
  });

  it('a row cancelled while start launches another one is stopped and stays cancelled', async () => {
    const w = world();
    await addAll(w, ['aaa', 'bbb']);

    const [, cancelled] = await duringLaunch(w, ['cancel', 'bbb']);

    assert.equal(cancelled.status, 0, cancelled.stderr);
    assert.deepEqual(stops(w).map(({ args }) => args), [['stop', '00000002']]);
    assert.deepEqual(w.board().map(({ stored }) => stored), ['started', 'cancelled']);
  });

  for (const [name, holder, shown] of [
    ['a running process', String(process.pid), `process ${process.pid} `],
    ['a process that is still writing it', '', 'process unknown '],
  ]) {
    it(`add, start and cancel give up on a lock of ${name}, status and wait take none`, async () => {
      const w = workingWorld('working');
      const lock = join(w.dir, 'lock');
      const before = w.board();
      writeFileSync(lock, holder);

      for (const args of [['add', 'new', '--mode', 'auto'], ['start'], ['cancel', 'abc']]) {
        const r = await w.desk(args, { input: 'x', env: { DESK_LOCK_TIMEOUT_MS: '200' } });

        assert.deepEqual([r.status, r.stdout], [1, ''], args[0]);
        assert.ok(r.stderr.includes(shown) && r.stderr.includes(lock), r.stderr);
      }
      assert.deepEqual(w.board(), before);
      assert.deepEqual(w.calls(), []);

      assert.equal((await w.desk(['status'])).status, 0);
      w.sessions([{ id: '00000001', state: 'blocked' }]);
      assert.equal((await w.desk(['wait'])).stdout, 'abc: working -> waiting\n');
      assert.equal(readFileSync(lock, 'utf8'), holder);
    });
  }

  it('takes over the lock of a process that is gone', async () => {
    const w = world();
    writeBoard(w, [{ slug: 'aaa' }]);
    writeFileSync(join(w.dir, 'lock'), GONE_PID);

    const r = await w.desk(['add', 'bbb', '--mode', 'auto'], { input: 'x', env: { DESK_LOCK_TIMEOUT_MS: '5000' } });

    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(w.board().map(({ slug }) => slug), ['aaa', 'bbb']);
    assert.equal(existsSync(join(w.dir, 'lock')), false);
  });

  it('leaves a stale lock alone that another command has just taken over', async () => {
    const w = world();
    const lock = join(w.dir, 'lock');
    writeBoard(w, [{ slug: 'aaa' }]);
    writeFileSync(lock, GONE_PID);
    const env = preload(w, `
const { writeFileSync } = require('node:fs');
const { kill } = process;
process.kill = () => {
  process.kill = kill;
  writeFileSync(${JSON.stringify(lock)}, '${process.pid}');
  throw Object.assign(new Error('gone'), { code: 'ESRCH' });
};
`);

    const r = await w.desk(['cancel', 'aaa'], { env: { ...env, DESK_LOCK_TIMEOUT_MS: '200' } });

    assert.equal(r.status, 1);
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid));
    assert.equal(w.board()[0].stored, 'queued');
  });

  it('cancel: queued, started, refused twice', async () => {
    const w = world();
    await addAll(w, ['abc']);
    await w.desk(['start']);
    await addAll(w, ['new']);

    assert.equal((await w.desk(['cancel', 'new'])).status, 0);
    assert.deepEqual(stops(w), []);

    const r = await w.desk(['cancel', 'abc']);
    const root = w.repo.replaceAll('\\', '/');
    assert.equal(r.stdout, `kept: ${root}/.claude/worktrees/desk-abc on branch worktree-desk-abc\n`);
    assert.deepEqual(stops(w).map(({ args }) => args), [['stop', '00000001']]);
    assert.deepEqual(w.board().map(({ stored }) => stored), ['cancelled', 'cancelled']);

    const again = await w.desk(['cancel', 'abc']);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /already cancelled/);
    assert.equal(stops(w).length, 1);
  });

  it('cancel refuses an unknown request, and no slug is a usage error', async () => {
    const w = world();

    const unknown = await w.desk(['cancel', 'nope']);

    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /unknown request: nope/);
    assert.equal((await w.desk(['cancel'])).status, 2);
    assert.equal(existsSync(w.home), false);
  });

  for (const [name, sessions, status, stored] of [
    ['cancels an exited session', [{ id: '00000001', state: 'done' }], 0, 'cancelled'],
    ['cancels a session that is gone', [], 0, 'cancelled'],
    ['keeps a working one', [{ id: '00000001', state: 'working' }], 1, 'started'],
    ['keeps a blocked one', [{ id: '00000001', state: 'blocked' }], 1, 'started'],
  ]) {
    it(`cancel with a failing stop ${name}`, async () => {
      const w = world();
      writeBoard(w, [startedRow(w, 'abc', '00000001')]);
      w.sessions(sessions);
      writeFileSync(join(w.fake, 'stop-fail'), '');

      const r = await w.desk(['cancel', 'abc']);

      assert.equal(r.status, status, r.stderr);
      assert.equal(w.board()[0].stored, stored);
      assert.match(r.stderr, status === 0 ? /^$/ : /stop failed/);
    });
  }

  it('start and cancel record only their own rows as seen', async () => {
    const w = world();
    await addAll(w, ['aaa']);
    await w.desk(['start']);
    const sha = w.commitOn('worktree-desk-aaa');
    w.sessions([{ id: '00000001', state: 'done' }]);
    w.report('aaa', `done worktree-desk-aaa@${sha}\n`);

    await addAll(w, ['bbb']);
    assert.equal((await w.desk(['start'])).stdout, 'started bbb [00000002]\n');
    await addAll(w, ['ccc']);
    assert.equal((await w.desk(['cancel', 'ccc'])).status, 0);

    assert.deepEqual(w.seen(), {
      aaa: { state: 'working', sha: null }, bbb: { state: 'working', sha: null }, ccc: { state: 'cancelled', sha: null },
    });
    assert.match((await w.desk(['status'])).stdout, /^aaa  ready /);
  });

  it('wait reports a change that happened before it was started', async () => {
    const w = workingWorld('done');
    const boardText = readFileSync(join(w.dir, 'board.json'), 'utf8');
    const sha = w.commitOn('worktree-desk-abc');
    w.report('abc', `done worktree-desk-abc@${sha}\n`);

    const r = await w.desk(['wait']);

    assert.deepEqual(r, { status: 0, stdout: `abc: working -> ready worktree-desk-abc@${sha}\n`, stderr: '' });
    assert.deepEqual(w.seen(), { abc: { state: 'ready', sha } });
    assert.equal(readFileSync(join(w.dir, 'board.json'), 'utf8'), boardText);
  });

  it('wait reports a change that happens later', async () => {
    const w = workingWorld('working');
    const waiting = w.desk(['wait']);
    await until(() => w.calls().length >= 2);

    w.sessions([{ id: '00000001', state: 'blocked' }]);

    assert.equal((await waiting).stdout, 'abc: working -> waiting\n');
    assert.deepEqual(w.seen(), { abc: { state: 'waiting', sha: null } });
  });

  it('wait reports a new sha of a row that was ready before', async () => {
    const w = workingWorld('done');
    const oldSha = w.commitOn('work');
    const sha = w.commitOn('work');
    writeSeen(w, { abc: { state: 'ready', sha: oldSha } });
    w.report('abc', `done work@${sha}\n`);

    assert.equal((await w.desk(['wait'])).stdout, `abc: ready -> ready work@${sha}\n`);
  });

  it('wait reports a row it never saw as new, and no cancelled row', async () => {
    const w = world();
    writeBoard(w, [{ slug: 'constructor' }, { slug: 'old', stored: 'cancelled' }]);

    assert.equal((await w.desk(['wait'])).stdout, 'constructor: new -> queued\n');
    assert.deepEqual(w.seen(), JSON.parse('{"constructor":{"state":"queued","sha":null}}'));
  });

  it('wait prints question and reason on one line, and records only the rows it printed', async () => {
    const w = world();
    const working = { state: 'working', sha: null };
    writeBoard(w, [startedRow(w, 'aaa', '00000001'), startedRow(w, 'bbb', '00000002')]);
    writeSeen(w, { aaa: working, bbb: working });
    w.sessions([{ id: '00000001', state: 'done' }, { id: '00000002', state: 'blocked', waitingFor: 'permission\nprompt' }]);
    w.report('aaa', 'failed tests red\n');

    assert.equal((await w.desk(['wait'])).stdout, 'bbb: working -> waiting permission prompt\n');
    assert.deepEqual(w.seen(), { aaa: working, bbb: { state: 'waiting', sha: null } });
    assert.equal((await w.desk(['wait'])).stdout, 'aaa: working -> failed tests red\n');
  });

  it('a newer waiter replaces the older one, which records nothing', async () => {
    const w = workingWorld('working');
    const before = w.seen();
    const older = w.desk(['wait']);
    await until(() => w.calls().length > 0);

    const newer = w.desk(['wait']);

    assert.deepEqual(await older, { status: 0, stdout: 'replaced\n', stderr: '' });
    assert.deepEqual(w.seen(), before);
    w.sessions([{ id: '00000001', state: 'blocked' }]);
    assert.equal((await newer).stdout, 'abc: working -> waiting\n');
  });

  it('a waiter replaced while it reads a change leaves that change to the newer one', async () => {
    const w = workingWorld('blocked');
    const before = w.seen();
    writeFileSync(join(w.fake, 'replaces'), join(w.dir, 'waiter'));

    const r = await w.desk(['wait']);

    assert.deepEqual(r, { status: 0, stdout: 'replaced\n', stderr: '' });
    assert.equal(w.calls().length, 1);
    assert.deepEqual(w.seen(), before);
  });

  for (const [session, state] of [['done', 'stalled'], ['failed', 'failed']]) {
    it(`wait ignores one round of ${state}`, async () => {
      const w = workingWorld('working');
      queueSessions(w, [session, 'working']);
      const waiting = w.desk(['wait']);
      await until(() => w.calls().length >= 4);

      queueSessions(w, ['blocked']);

      assert.equal((await waiting).stdout, 'abc: working -> waiting\n');
    });

    it(`wait reports two rounds of ${state}`, async () => {
      const w = workingWorld('working');
      queueSessions(w, [session, session]);

      assert.equal((await w.desk(['wait'])).stdout, `abc: working -> ${state}\n`);
      assert.equal(w.calls().length, 2);
    });
  }

  it('a failed session list between two rounds of stalled confirms nothing', async () => {
    const w = workingWorld('working');
    queueSessions(w, ['done', null, 'done', 'blocked']);

    assert.equal((await w.desk(['wait'])).stdout, 'abc: working -> waiting\n');
    assert.equal(w.calls().length, 4);
  });

  it('wait survives 4 failed session lists', async () => {
    const w = workingWorld('blocked');
    writeFileSync(join(w.fake, 'agents-fail'), '4');

    const r = await w.desk(['wait']);

    assert.deepEqual(r, { status: 0, stdout: 'abc: working -> waiting\n', stderr: '' });
    assert.equal(w.calls().length, 5);
  });

  it('wait gives up on the 5th failed session list', async () => {
    const w = workingWorld('blocked');
    writeFileSync(join(w.fake, 'agents-fail'), '');

    const r = await w.desk(['wait']);

    assert.deepEqual([r.status, r.stdout], [1, '']);
    assert.match(r.stderr, /claude agents failed: no session list/);
    assert.equal(w.calls().length, 5);
  });

  it('wait goes on while another command replaces the board files', async () => {
    const w = workingWorld('blocked');
    const other = { state: 'ready', sha: 'x' };
    writeSeen(w, { abc: { state: 'working', sha: null }, other });

    const r = await w.desk(['wait'], { env: preload(w, BUSY_FILES) });

    assert.deepEqual(r, { status: 0, stdout: 'abc: working -> waiting\n', stderr: '' });
    assert.deepEqual(w.seen(), { abc: { state: 'waiting', sha: null }, other });
  });
});

describe('orchestrator role', () => {
  const text = readFileSync(join(import.meta.dirname, '..', 'agents', 'orchestrator.md'), 'utf8');
  const [, front, body] = text.split(/^---$/m);
  it('has the four tools and no model or effort', () => {
    assert.match(front, /^tools: Bash, Read, Write, AskUserQuestion$/m);
    assert.doesNotMatch(front, /^(model|effort):/m);
  });
  it('names only desk commands that exist', () => {
    const named = new Set([...body.matchAll(/scripts\/desk ([a-z]+)/g)].map((m) => m[1]));
    assert.deepEqual([...named].sort(), ['add', 'cancel', 'start', 'status', 'wait']);
  });
  it('starts the waiter before the status in a fresh context', () => {
    assert.ok(body.indexOf('scripts/desk wait') < body.indexOf('scripts/desk status'));
  });
  it('says what to do with replaced and leaves merging to the user', () => {
    assert.match(body, /`replaced`/);
    assert.match(body, /Never merge, push or open a PR yourself/);
  });
});
