import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'build-slot');
const MEM_64G = 'MemAvailable:   67108864 kB\n';
const MEM_1G = 'MemAvailable:    1048576 kB\n';
const LOG_LINE = /^\S+ admit slot=\d+ wait_s=\d+ busy=\d+\/4 avail_gb=64 cwd=\S+ cmd=.{1,60}$/;
// Inherited slot/lock state would mark every call as nested (cpu-guard wraps `node --test` in cpu-lock gate).
const { CPU_LOCK_HELD, BUILD_SLOT_HELD, BUILD_SLOTS, BUILD_JOBS, BUILD_SLOT_OFF, BUILD_GAP_S, BUILD_MEM_FLOOR_GB, ...outer } = process.env;
const root = mkdtempSync(join(tmpdir(), 'build-slot-'));
const live = [];
let made = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 1 s for calls that must block (status 124); 3 s for calls that must finish, so a slow start under load is no flake.
const call = (env, secs, ...cmd) => spawnSync('timeout', [String(secs), SCRIPT, ...cmd], { env, encoding: 'utf8' });
const which = (tool) => spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim();
const logLines = (dir) => readFileSync(join(dir, 'admit.log'), 'utf8').trim().split('\n');

// Own temp BUILD_SLOT_DIR and a 64 G meminfo, so real RAM never flakes a case.
function fresh(extra = {}) {
  made += 1;
  const dir = join(root, String(made));
  mkdirSync(dir);
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, MEM_64G);
  const env = { ...outer, BUILD_SLOT_DIR: dir, BUILD_SLOT_MEMINFO: meminfo, BUILD_GAP_S: '0', ...extra };

  return { dir, meminfo, env };
}

// detached: build-slot leads its own process group, as under gate (cpu-lock execs build-slot in a detached step).
function start(env, cmd, cwd, detached = false) {
  const child = spawn(SCRIPT, cmd, { env, cwd, detached });
  child.out = '';
  child.err = '';
  child.stdout.on('data', (chunk) => { child.out += chunk; });
  child.stderr.on('data', (chunk) => { child.err += chunk; });
  child.exited = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code));
    child.on('error', () => resolve(-1));
  });
  live.push(child);

  return child;
}

async function until(check, ms) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(20);

  return check();
}

function exitOf(child, ms) {
  const late = sleep(ms).then(() => 'still running');

  return Promise.race([child.exited, late]);
}

function alive(pid) {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

function childRuns(pid, command) {
  const children = spawnSync('pgrep', ['-a', '-P', String(pid)], { encoding: 'utf8' }).stdout;

  return new RegExp(`^\\d+ ${command}$`, 'm').test(children);
}

// Resolves once the holder's CMD runs: its `sleep <secs>` child exists, so it owns a slot.
async function hold(env, secs) {
  const child = start(env, ['sleep', String(secs)]);
  const running = await until(() => childRuns(child.pid, `sleep ${secs}`), 3000);
  assert.ok(running, 'the holder never started its command');

  return child;
}

describe('build-slot', () => {
  afterEach(() => {
    for (const child of live) child.kill();
    live.length = 0;
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  it('1. WHEN BUILD_SLOTS=1 and a build runs THEN a second call blocks and says queued', async () => {
    const { env } = fresh({ BUILD_SLOTS: '1' });
    await hold(env, 3);
    const second = call(env, 1, 'true');
    assert.equal(second.status, 124);
    // Names the real reason: free disk (64G) is above the floor, so it must not blame disk.
    assert.match(second.stderr, /build-slot: queued \(busy 1\/1\)/);
  });

  it('2. WHEN a slot is busy and BUILD_GAP_S=2 THEN the next admit waits ≥ 2 s; on an idle machine it is at once', async () => {
    const { dir, env } = fresh({ BUILD_SLOTS: '2', BUILD_GAP_S: '2' });
    const first = start(env, ['sh', '-c', 'date +%s%3N; sleep 4']);
    assert.ok(await until(() => first.out.trim() !== '', 3000), 'the first build never started');
    // From the first admit, not the first CMD's start: a slow fork under load would eat the margin.
    const firstAdmit = Number(readFileSync(join(dir, 'last-admit'), 'utf8'));
    const next = start(env, ['sh', '-c', 'date +%s%3N']);
    assert.equal(await exitOf(next, 5000), 0);
    const gapMs = Number(next.out) - firstAdmit;
    assert.ok(gapMs >= 1900, `second admit came ${gapMs} ms after the first`);

    const idle = fresh({ BUILD_GAP_S: '30' });
    const firstAt = Date.now();
    assert.equal(call(idle.env, 3, 'true').status, 0);
    const lastAdmit = Number(readFileSync(join(idle.dir, 'last-admit'), 'utf8'));
    assert.ok(lastAdmit >= firstAt && lastAdmit <= Date.now(), `last-admit ${lastAdmit} is not the admit's ms time`);
    const before = Date.now();
    assert.equal(call(idle.env, 3, 'true').status, 0);
    const elapsed = Date.now() - before;
    assert.ok(elapsed < 1000, `idle admit took ${elapsed} ms`);
  });

  it('3. WHEN MemAvailable is under the floor THEN it blocks; raising it admits; no meminfo file skips the check', async () => {
    const { dir, env, meminfo } = fresh();
    writeFileSync(meminfo, MEM_1G);
    const blocked = call(env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /avail 1G < 6G/);

    const waiter = start(env, ['true']);
    assert.ok(await until(() => waiter.err.includes('queued'), 3000), 'the waiter never queued');
    writeFileSync(meminfo, MEM_64G);
    assert.equal(await exitOf(waiter, 3000), 0);

    const noMeminfo = { ...env, BUILD_SLOT_MEMINFO: join(dir, 'missing') };
    assert.equal(call(noMeminfo, 3, 'true').status, 0);
  });

  it('4. WHEN CMD exits 7 THEN build-slot exits 7; without flock it runs CMD unslotted, says so, same code', () => {
    const { dir, env } = fresh();
    assert.equal(call(env, 3, 'sh', '-c', 'exit 7').status, 7);

    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const tool of ['bash', 'sh', 'nice']) symlinkSync(which(tool), join(bin, tool));
    const bare = spawnSync(SCRIPT, ['sh', '-c', 'exit 7'], { env: { PATH: bin, HOME: dir }, encoding: 'utf8' });
    assert.equal(bare.status, 7);
    assert.match(bare.stderr, /build-slot: flock not found, running without a slot/);
  });

  it('5. WHEN CMD leaves a background child THEN the slot frees at once', () => {
    const { env } = fresh({ BUILD_SLOTS: '1' });
    // stdio ignored: an inherited pipe would make spawnSync wait for the background child too.
    spawnSync(SCRIPT, ['sh', '-c', 'sleep 5 & exit 0'], { env, stdio: 'ignore' });
    assert.equal(call(env, 2, 'true').status, 0);
  });

  it('6. WHEN CMD runs in a slot THEN it sees 4 jobs, BUILD_SLOT_HELD=1 and nice 19; BUILD_SLOT_OFF=1 still exports BUILD_JOBS=4', () => {
    const { env } = fresh();
    const seen = call(env, 3, 'sh', '-c', 'echo $BUILD_JOBS $CARGO_BUILD_JOBS $NEXTEST_TEST_THREADS $BUILD_SLOT_HELD $(nice)');
    assert.equal(seen.stdout.trim(), '4 4 4 1 19');

    const off = fresh({ BUILD_SLOT_OFF: '1' });
    const offSeen = call(off.env, 3, 'sh', '-c', 'echo $BUILD_JOBS');
    assert.equal(offSeen.stdout.trim(), '4');
    assert.equal(existsSync(join(off.dir, 'admit.log')), false);
  });

  it('7. WHEN BUILD_SLOT_HELD=1 (nested) THEN CMD runs without a slot even when all are busy', async () => {
    const { dir, env } = fresh({ BUILD_SLOTS: '1' });
    await hold(env, 3);
    assert.equal(call({ ...env, BUILD_SLOT_HELD: '1' }, 1, 'true').status, 0);
    assert.equal(logLines(dir).length, 1);
  });

  it('8. WHEN SIGTERM arrives THEN a running CMD is stopped and the slot frees; a queued call exits 143 and CMD never ran', async () => {
    const running = fresh({ BUILD_SLOTS: '1' });
    const pidFile = join(running.dir, 'pid');
    // The pid is a grandchild, so only a kill of CMD's whole process group stops it.
    const build = start(running.env, ['sh', '-c', 'sleep 30 & echo $! > pid; wait'], running.dir);
    assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 3000), 'CMD never wrote its pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    build.kill('SIGTERM');
    assert.equal(await exitOf(build, 2000), 143);
    // Polled: the orphaned grandchild stays a zombie, which kill(pid, 0) still finds, until its new parent reaps it.
    assert.ok(await until(() => !alive(pid), 1000), `CMD's child ${pid} outlived the TERM`);
    assert.equal(call(running.env, 2, 'true').status, 0);

    const queued = fresh({ BUILD_SLOTS: '1' });
    await hold(queued.env, 3);
    const waiter = start(queued.env, ['sh', '-c', 'touch ran'], queued.dir);
    assert.ok(await until(() => waiter.err.includes('queued'), 3000), 'the waiter never queued');
    // Killed as its first 1 s poll starts: 500 ms catches a trap deferred behind a foreground `sleep 1`.
    waiter.kill('SIGTERM');
    assert.equal(await exitOf(waiter, 500), 143);

    // A queued call polls while holding admit.lock, so the call behind it blocks in flock.
    const polling = start(queued.env, ['true']);
    assert.ok(await until(() => polling.err.includes('queued'), 3000), 'the poller never queued');
    const behind = start(queued.env, ['sh', '-c', 'touch ran'], queued.dir);
    assert.ok(await until(() => childRuns(behind.pid, 'flock \\d+'), 3000), 'the call behind never waited on admit.lock');
    behind.kill('SIGTERM');
    assert.equal(await exitOf(behind, 500), 143);
    assert.equal(existsSync(join(queued.dir, 'ran')), false);
  });

  it('8a. WHEN build-slot leads its group (gate step) and the group gets SIGKILL THEN a TERM-ignoring CMD dies too', async () => {
    const { dir, env } = fresh({ BUILD_SLOTS: '1' });
    const pidFile = join(dir, 'pid');
    const build = start(env, ['bash', '-c', 'trap "" TERM; sleep 30 & echo $! > pid; wait'], dir, true);
    assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 3000), 'CMD never wrote its pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    process.kill(-build.pid, 'SIGKILL');
    assert.ok(await until(() => !alive(pid), 2000), `CMD's child ${pid} outlived the group SIGKILL`);
  });

  it('8b. WHEN SIGTERM arrives and CMD ignores it THEN build-slot KILLs its group after the grace and exits 137', async () => {
    const { dir, env } = fresh({ BUILD_SLOTS: '1' });
    const pidFile = join(dir, 'pid');
    const build = start(env, ['bash', '-c', 'trap "" TERM; sleep 30 & echo $! > pid; wait'], dir);
    assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 3000), 'CMD never wrote its pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    build.kill('SIGTERM');
    assert.equal(await exitOf(build, 8000), 137);
    assert.ok(await until(() => !alive(pid), 1000), `CMD's child ${pid} outlived the grace`);
    assert.equal(call(env, 2, 'true').status, 0);
  });

  it('9. WHEN the live slots file says 1 THEN the count is 1 with BUILD_SLOTS unset; 0, blank or text fall back to 4; env beats file', async () => {
    const one = fresh();
    writeFileSync(join(one.dir, 'slots'), '1\n');
    await hold(one.env, 3);
    const blocked = call(one.env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /busy 1\/1/);

    for (const value of ['0\n', '\n', 'abc\n']) {
      const bad = fresh();
      writeFileSync(join(bad.dir, 'slots'), value);
      await hold(bad.env, 3);
      assert.equal(call(bad.env, 3, 'true').status, 0, `slots file ${JSON.stringify(value)}`);
    }

    const envWins = fresh({ BUILD_SLOTS: '2' });
    writeFileSync(join(envWins.dir, 'slots'), '1\n');
    await hold(envWins.env, 3);
    assert.equal(call(envWins.env, 3, 'true').status, 0);
  });

  it('10. WHEN two calls are admitted THEN admit.log has one line each; over 5 MB it moves to admit.log.1', () => {
    const { dir, env } = fresh();
    call(env, 3, 'true');
    call(env, 3, 'true');
    const lines = logLines(dir);
    assert.equal(lines.length, 2);
    for (const line of lines) assert.match(line, LOG_LINE);

    call(env, 3, 'echo', 'x'.repeat(80));
    const longCmd = logLines(dir)[2].split(' cmd=')[1];
    assert.equal(longCmd.length, 60);

    const full = fresh();
    writeFileSync(join(full.dir, 'admit.log'), 'x'.repeat(5 * 1024 * 1024 + 1));
    call(full.env, 3, 'true');
    assert.ok(existsSync(join(full.dir, 'admit.log.1')));
    assert.equal(logLines(full.dir).length, 1);
  });
});
