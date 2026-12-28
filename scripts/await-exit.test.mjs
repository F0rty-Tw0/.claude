import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

const SCRIPT = join(import.meta.dirname, 'await-exit');
const root = mkdtempSync(join(tmpdir(), 'await-exit-'));
const REPEAT = 'a wait for this log ended less than 2 s ago: call await-exit again in a NEW message, one wait per message\n';
const STAMP_DIR = `await-exit-${process.getuid()}`;
// TMPDIR holds the script's stamps: the tests keep them in their own folder.
const baseEnv = { ...process.env, AWAIT_POLL_S: '1', TMPDIR: root, CLAUDE_CODE_SESSION_ID: 'session-a' };
let made = 0;

// Spawned directly, not via node or bash, so a missing script gives status null in every case.
const run = (args, env = {}) => spawnSync(SCRIPT, args, { env: { ...baseEnv, ...env }, encoding: 'utf8' });

function timedRun(args, env) {
  const started = performance.now();
  const result = run(args, env);
  const elapsed = performance.now() - started;

  return { ...result, elapsed };
}

function logPath() {
  made += 1;

  return join(root, `${made}.log`);
}

function logWith(text) {
  const log = logPath();
  writeFileSync(log, text);

  return log;
}

function tmpFolder() {
  made += 1;
  const folder = join(root, `tmp-${made}`);
  mkdirSync(folder);

  return folder;
}

function assertWaited(r) {
  assert.equal(r.status, 124);
  assert.match(r.stdout, /^still running: /);
  assert.equal(r.stderr, '');
}

function assertRefused(r) {
  assert.equal(r.status, 124);
  assert.equal(r.stdout, REPEAT);
  // The lower bound is the pause that keeps a shell loop from spinning.
  assert.ok(r.elapsed >= 900 && r.elapsed < 3000, `took ${r.elapsed} ms`);
}

function runAsync(args) {
  const child = spawn(SCRIPT, args, { env: baseEnv });
  const started = performance.now();

  return new Promise((resolve) => {
    const finish = (status) => resolve({ status, elapsed: performance.now() - started });
    child.on('exit', finish);
    child.on('error', () => finish(null));
  });
}

const later = (script) => spawn('sh', ['-c', script]);

after(() => rmSync(root, { recursive: true, force: true }));

describe('await-exit', () => {
  it('1. WHEN the log ends with EXIT=0 THEN exit 0 and stdout ends with EXIT=0', () => {
    const r = run([logWith('a\nb\nEXIT=0\n')]);

    assert.equal(r.status, 0);
    assert.ok(r.stdout.trimEnd().endsWith('EXIT=0'), r.stdout);
  });

  // Kills: the run's exit code leaking into the script's exit code.
  it('2. WHEN the run failed (EXIT=3) THEN await-exit still exits 0 and prints EXIT=3', () => {
    const r = run([logWith('boom\nEXIT=3\n')]);

    assert.equal(r.status, 0);
    assert.ok(r.stdout.trimEnd().endsWith('EXIT=3'), r.stdout);
  });

  it('3. WHEN no EXIT line arrives by max_s=2 THEN exit 124 in < 6 s with size and last line', () => {
    const log = logWith('building\nstep 2\n');
    const started = performance.now();
    const r = run([log, '2']);
    const elapsed = performance.now() - started;

    assert.equal(r.status, 124);
    assert.equal(r.stdout, `still running: ${statSync(log).size} bytes, last line: step 2\n`);
    assert.ok(elapsed < 6000, `took ${elapsed} ms`);
  });

  // Kills: reading the log once only.
  it('4. WHEN a child appends EXIT=0 after 1 s THEN exit 0 well before max_s', async () => {
    const log = logWith('working\n');
    later(`sleep 1; echo EXIT=0 >> '${log}'`);
    const r = await runAsync([log, '10']);

    assert.equal(r.status, 0);
    assert.ok(r.elapsed < 5000, `took ${r.elapsed} ms`);
  });

  // Kills: an unanchored match.
  it('5. WHEN lines only look like EXIT (xEXIT=0, EXIT=0 later, EXIT=) THEN they do not count', () => {
    const r = run([logWith('xEXIT=0\nEXIT=0 later\nEXIT=\n'), '1']);

    assert.equal(r.status, 124);
  });

  it('6. WHEN AWAIT_TAIL=2 THEN only the last 2 lines print', () => {
    const r = run([logWith('a\nb\nc\nEXIT=0\n')], { AWAIT_TAIL: '2' });

    assert.equal(r.status, 0);
    assert.equal(r.stdout, 'c\nEXIT=0\n');
  });

  // 2.F12: the default must stay under the 120 s call default.
  it('7. WHEN max_s is 300, 0, x or the log arg is missing THEN exit 2 with usage naming default 110', () => {
    const log = logWith('EXIT=0\n');

    for (const args of [[log, '300'], [log, '0'], [log, 'x'], []]) {
      const r = run(args);

      assert.equal(r.status, 2, `args ${JSON.stringify(args)}`);
      assert.match(r.stderr, /usage: await-exit <log> \[max_s\]/);
      assert.match(r.stderr, /max_s 1\.\.270, waits at most 240, default 110/);
    }
  });

  it('8. WHEN the log is missing at max_s THEN exit 2 "no log"; a log that appears in time counts', async () => {
    const missing = logPath();
    const r = run([missing, '1']);

    assert.equal(r.status, 2);
    assert.equal(r.stderr, `no log: ${missing}\n`);

    const appears = logPath();
    later(`sleep 1; echo EXIT=0 > '${appears}'`);
    const late = await runAsync([appears, '5']);

    assert.equal(late.status, 0);
  });

  it('9. WHEN another user owns the log THEN exit 2 "not owner" at once and nothing of it prints', { skip: process.getuid() === 0 }, () => {
    const r = run(['/etc/passwd', '5']);

    assert.equal(r.status, 2);
    assert.equal(r.stderr, 'await-exit: not owner: /etc/passwd\n');
    assert.equal(r.stdout, '');
  });

  // Kills: a refusal that leaves the old stamp: that one is 2 s old at the fourth call, which then waits.
  it('10. WHEN three more waits follow a 124 at once THEN each is refused in < 3 s', () => {
    const log = logWith('working\n');

    assertWaited(run([log, '1']));
    for (let call = 2; call <= 4; call += 1) assertRefused(timedRun([log, '10']));
  });

  it('11. WHEN 2.5 s pass after a 124 THEN the next call waits again', async () => {
    const log = logWith('working\n');

    assertWaited(run([log, '1']));
    await pause(2500);
    assertWaited(run([log, '1']));
  });

  it('12. WHEN the next wait is for another log or from another session THEN it is not refused', () => {
    const log = logWith('working\n');

    assertWaited(run([log, '1']));
    assertWaited(run([logWith('working\n'), '1']));
    assertWaited(run([log, '1'], { CLAUDE_CODE_SESSION_ID: 'session-b' }));
  });

  it('13. WHEN the log ends right after a 124 THEN the next call prints the tail and exits 0 at once', () => {
    const log = logWith('working\n');
    assertWaited(run([log, '1']));
    writeFileSync(log, 'working\nEXIT=0\n');
    const r = timedRun([log, '10']);

    assert.equal(r.status, 0);
    assert.equal(r.stdout, 'working\nEXIT=0\n');
    assert.ok(r.elapsed < 5000, `took ${r.elapsed} ms`);
  });

  it('14. WHEN max_s is above AWAIT_CAP_S THEN the wait ends at the cap', () => {
    const r = timedRun([logWith('working\n'), '10'], { AWAIT_CAP_S: '1' });

    assertWaited(r);
    assert.ok(r.elapsed < 5000, `took ${r.elapsed} ms`);
  });

  it('15. WHEN a wait ends without a log THEN it leaves no stamp', () => {
    const missing = logPath();

    assert.equal(run([missing, '1']).status, 2);
    assert.equal(run([missing, '1']).status, 2);
  });

  it('16. WHEN the stamp folder is a symlink or cannot be made THEN calls wait as before, without an error', () => {
    const linked = tmpFolder();
    const target = tmpFolder();
    symlinkSync(target, join(linked, STAMP_DIR));

    for (const TMPDIR of [linked, join(root, 'not-there')]) {
      const log = logWith('working\n');

      assertWaited(run([log, '1'], { TMPDIR }));
      assertWaited(run([log, '1'], { TMPDIR }));
    }

    assert.deepEqual(readdirSync(target), []);
  });

  it('17. WHEN the stamp is a symlink THEN it is neither read nor written', () => {
    const TMPDIR = tmpFolder();
    const log = logWith('working\n');
    assertWaited(run([log, '1'], { TMPDIR }));
    const [name] = readdirSync(join(TMPDIR, STAMP_DIR));
    const stamp = join(TMPDIR, STAMP_DIR, name);
    const target = logWith(readFileSync(stamp, 'utf8'));
    const before = readFileSync(target, 'utf8');
    rmSync(stamp);
    symlinkSync(target, stamp);

    assertWaited(run([log, '1'], { TMPDIR }));
    assert.equal(readFileSync(target, 'utf8'), before);
  });

  it('18. WHEN a stamp is written THEN its folder is private and old stamps are gone', () => {
    const TMPDIR = tmpFolder();
    const folder = join(TMPDIR, STAMP_DIR);
    const old = join(folder, 'old');
    const threeDaysAgo = Date.now() / 1000 - 3 * 86400;
    assertWaited(run([logWith('working\n'), '1'], { TMPDIR }));
    writeFileSync(old, '1\n');
    utimesSync(old, threeDaysAgo, threeDaysAgo);
    assertWaited(run([logWith('working\n'), '1'], { TMPDIR }));
    const names = readdirSync(folder);

    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(names.length, 2);
    assert.ok(!names.includes('old'));
  });

  it('19. WHEN the stamp holds no number THEN the call waits, without an error', () => {
    const TMPDIR = tmpFolder();
    const log = logWith('working\n');
    assertWaited(run([log, '1'], { TMPDIR }));
    const [name] = readdirSync(join(TMPDIR, STAMP_DIR));
    writeFileSync(join(TMPDIR, STAMP_DIR, name), 'soon\n');
    const r = run([log, '1'], { TMPDIR });

    assertWaited(r);
    assert.equal(r.stderr, '');
  });

  it('20. WHEN AWAIT_CAP_S is no number from 1 to 270 THEN max_s still decides', () => {
    for (const AWAIT_CAP_S of ['abc', '0', '999']) {
      const r = run([logWith('working\n'), '1'], { TMPDIR: tmpFolder(), AWAIT_CAP_S });

      assertWaited(r);
      assert.equal(r.stderr, '', AWAIT_CAP_S);
    }
  });

  // Read from the source: a real wait at the default cap takes 4 minutes.
  it('21. WHEN AWAIT_CAP_S is not set or not valid THEN the cap is 240 s', () => {
    const source = readFileSync(SCRIPT, 'utf8');

    assert.ok(source.includes('cap_s="${AWAIT_CAP_S:-240}"'));
    assert.ok(source.includes('|| cap_s=240\n'));
  });

  it('22. WHEN max_s has a leading zero THEN it is read as a decimal number', () => {
    const r = run([logWith('EXIT=0\n'), '08']);

    assert.equal(r.status, 0);
    assert.equal(r.stderr, '');
  });
});
