import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'await-exit');
const root = mkdtempSync(join(tmpdir(), 'await-exit-'));
let made = 0;

// Spawned directly, not via node or bash, so a missing script gives status null in every case.
const run = (args, env = {}) => spawnSync(SCRIPT, args, { env: { ...process.env, AWAIT_POLL_S: '1', ...env }, encoding: 'utf8' });

function logPath() {
  made += 1;

  return join(root, `${made}.log`);
}

function logWith(text) {
  const log = logPath();
  writeFileSync(log, text);

  return log;
}

function runAsync(args) {
  const child = spawn(SCRIPT, args, { env: { ...process.env, AWAIT_POLL_S: '1' } });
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
      assert.match(r.stderr, /default 110/);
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
});
