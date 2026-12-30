import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'build-slot');
const MEM_64G = 'MemAvailable:   67108864 kB\n';
const MEM_1G = 'MemAvailable:    1048576 kB\n';
const LOG_LINE = /^\S+ admit slot=\d+ wait_s=\d+ busy=\d+\/3 avail_gb=64 cwd=\S+ cmd=.{1,60}$/;
// Inherited slot/lock state would mark every call as nested (cpu-guard wraps `node --test` in cpu-lock gate).
const {
  CPU_LOCK_HELD, BUILD_SLOT_HELD, BUILD_SLOTS, BUILD_JOBS, BUILD_SLOT_OFF, BUILD_GAP_S, BUILD_MEM_FLOOR_GB,
  BUILD_CAPS, BUILD_CAP_MB, BUILD_BUDGET_GB, BUILD_RESERVE_GB, RUN_SIZE,
  DBUS_SESSION_BUS_ADDRESS, ...outer // off inside a capped run; without it busctl takes the bus of the user
} = process.env;
const root = mkdtempSync(join(tmpdir(), 'build-slot-'));
const live = [];
let made = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 1 s for calls that must block (status 124); 3 s for calls that must finish, so a slow start under load is no flake.
const call = (env, secs, ...cmd) => spawnSync('timeout', [String(secs), SCRIPT, ...cmd], { env, encoding: 'utf8' });
const which = (tool) => spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim();
const logLines = (dir) => readFileSync(join(dir, 'admit.log'), 'utf8').trim().split('\n');

// Own temp BUILD_SLOT_DIR and a 64 G meminfo, so real RAM never flakes a case. Caps off: slot count and floor apply.
function fresh(extra = {}) {
  made += 1;
  const dir = join(root, String(made));
  mkdirSync(dir);
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, MEM_64G);
  const env = { ...outer, BUILD_SLOT_DIR: dir, BUILD_SLOT_MEMINFO: meminfo, BUILD_GAP_S: '0', BUILD_CAPS: 'off', ...extra };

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

// Three runs hold a slot, a fourth waits.
async function assertThreeAtOnce(env, message) {
  await hold(env, 5);
  await hold(env, 5);
  await hold(env, 5);
  const fourth = call(env, 1, 'true');
  assert.equal(fourth.status, 124, message);
  assert.match(fourth.stderr, /build-slot: queued \(busy 3\/3\)/, message);
}

after(() => rmSync(root, { recursive: true, force: true }));

describe('build-slot', () => {
  afterEach(() => {
    for (const child of live) child.kill();
    live.length = 0;
  });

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

  it('3a. WHEN a run without a cap is busy THEN the next one needs the floor plus a normal cap for it', async () => {
    const { env, meminfo } = fresh();
    writeFileSync(meminfo, `MemAvailable: ${9 * 1024 ** 2} kB\n`);
    await hold(env, 5);
    const blocked = call(env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /avail 9G < 12G/);
    writeFileSync(meminfo, `MemAvailable: ${12 * 1024 ** 2} kB\n`);
    assert.equal(call(env, 3, 'true').status, 0);
  }); // red before the change: three runs started on 9 GB within 11 s and filled the memory (2026-12-27)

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

  it('9. WHEN the live slots file says 1 THEN the count is 1 with BUILD_SLOTS unset; 0, blank or text fall back to 3; env beats file', async () => {
    const one = fresh();
    writeFileSync(join(one.dir, 'slots'), '1\n');
    await hold(one.env, 3);
    const blocked = call(one.env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /busy 1\/1/);

    for (const value of ['0\n', '\n', 'abc\n']) {
      const bad = fresh();
      writeFileSync(join(bad.dir, 'slots'), value);
      await assertThreeAtOnce(bad.env, `slots file ${JSON.stringify(value)}`);
    }

    const envWins = fresh({ BUILD_SLOTS: '2' });
    writeFileSync(join(envWins.dir, 'slots'), '1\n');
    await hold(envWins.env, 3);
    assert.equal(call(envWins.env, 3, 'true').status, 0);
  });

  it('9a. WHEN neither BUILD_SLOTS nor a slots file is there THEN three runs go at once and a fourth waits', async () => {
    await assertThreeAtOnce(fresh().env);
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

  it('10a. WHEN the floor has a leading zero THEN it is decimal; an inherited BUILD_SLOT_CAPPED never reaches an uncapped CMD', () => {
    const { env } = fresh({ BUILD_MEM_FLOOR_GB: '08', BUILD_SLOT_CAPPED: '1' });
    const r = call(env, 3, 'sh', '-c', 'echo "[$BUILD_SLOT_CAPPED]"');
    assert.deepEqual([r.status, r.stdout], [0, '[]\n']);
  });
});

const RUN_CAP = join(import.meta.dirname, 'run-cap.sh');
const MANAGER_ARGS = ['--user', 'show', '-p', 'ControlGroup', '--value', '--', '-.slice'];
const manager = spawnSync('systemctl', MANAGER_ARGS, { encoding: 'utf8' }).stdout?.trim();
const SLICES = `/sys/fs/cgroup${manager}/build.slice`;
const GIB = 1024 ** 3;
const NORMAL = 6 * GIB;
const BIG = 11 * GIB;
const EAT_300M = 'b=bytearray(300*1024*1024)';
const sliceIn = (text) => text.match(/build-run\d+x\d+\.slice/)?.[0];
const sliceExists = (name) => existsSync(join(SLICES, name));
const meminfoText = (availableMb, totalMb) => `MemTotal: ${totalMb * 1024} kB\nMemAvailable: ${availableMb * 1024} kB\n`;
const stopUnits = (...names) => spawnSync('systemctl', ['--user', 'stop', ...names]);
const queued = (child) => until(() => child.err.includes('queued'), 3000);

function capped(extra = {}) {
  const run = fresh({ BUILD_CAP_MB: '100', ...extra });
  delete run.env.BUILD_CAPS;

  return run;
}

function program(name, text) {
  const file = join(root, name);
  writeFileSync(file, `#!/bin/sh\n${text}\n`);
  chmodSync(file, 0o755);

  return file;
}

describe('build-slot caps', { skip: !manager }, () => {
  const started = [];
  // Slice of the queued run this file runs in, if any. A CMD without a cap of its own stays there.
  const outerSlice = sliceIn(readFileSync('/proc/self/cgroup', 'utf8'));
  // Prints the cap of the slice it runs in. Named cargo, so it also stands in for a direct cargo call.
  const cargo = program('cargo', String.raw`cat "/sys/fs/cgroup$(sed 's|^0::\(.*\.slice\)/.*|\1|' /proc/self/cgroup)/memory.max"`);

  afterEach(() => {
    for (const child of live) {
      started.push(child.pid);
      child.kill();
    }

    live.length = 0;
  });
  // Only slices whose name holds the pid of a build-slot started here.
  after(() => stopUnits(...started.map((pid) => `build-run${pid}x*.slice`)));

  it('11. WHEN CMD takes more than its cap THEN it dies, the line names the cap, and a neighbour lives on', async () => {
    const { env } = capped();
    const neighbour = await hold(env, 5);
    const normal = call(env, 10, 'python3', '-c', EAT_300M);
    assert.equal(normal.status, 137);
    assert.match(normal.stderr, /^build-slot: hit its hard cap of 100 MB; not a test failure\. Run fewer packages at once, or set RUN_SIZE=big$/m);

    const big = call({ ...env, RUN_SIZE: 'big' }, 10, 'python3', '-c', EAT_300M);
    assert.equal(big.status, 137);
    assert.match(big.stderr, /^build-slot: hit its hard cap of 100 MB; not a test failure\. Run fewer packages at once$/m);
    assert.ok(childRuns(neighbour.pid, 'sleep 5'), 'the neighbour died');
  });

  it('12. WHEN a child dies on the cap and CMD exits 0 THEN build-slot exits 137; any other code of CMD stays', () => {
    const { env } = capped();
    const zero = call(env, 10, 'sh', '-c', `python3 -c '${EAT_300M}'; echo went on; exit 0`);
    assert.deepEqual([zero.status, zero.stdout], [137, 'went on\n']);
    assert.match(zero.stderr, /hit its hard cap/);

    const seven = call(env, 10, 'sh', '-c', `python3 -c '${EAT_300M}'; exit 7`);
    assert.equal(seven.status, 7);
    assert.match(seven.stderr, /hit its hard cap/);
  });

  it('13. WHEN a nested scope hits its own smaller limit THEN there is no cap line and the exit code stays', () => {
    const { env } = capped({ BUILD_CAP_MB: '380' });
    const scope = `systemd-run --user --scope --quiet --collect --unit=build-slot-test-${process.pid} --slice-inherit`;
    const inner = `${scope} -p MemoryMax=100M -p MemorySwapMax=0 -- python3 -c '${EAT_300M}'`;
    const r = call(env, 10, 'sh', '-c', `${inner}; echo "inner $?"; exit 3`);
    assert.equal(r.status, 3);
    assert.match(r.stdout, /^inner (137|143)$/m);
    assert.doesNotMatch(r.stderr, /hard cap/);
  });

  it('13a. WHEN the caps leave room for more THEN still only three runs go at once', async () => {
    await assertThreeAtOnce(capped().env);
  });

  it('14. WHEN the budget is full THEN a third run waits and says "caps"; a SIGKILLed holder frees its share at once', async () => {
    const { env } = capped({ BUILD_SLOTS: '3', BUILD_BUDGET_GB: '1', BUILD_CAP_MB: '500' });
    const first = await hold(env, 4);
    await hold(env, 4);
    const third = start(env, ['true']);
    assert.ok(await queued(third), 'the third run never queued');
    assert.match(third.err, /build-slot: queued \(caps 1\+0\.5 > 1 GB\)/);
    first.kill('SIGKILL');
    assert.equal(await exitOf(third, 2500), 0);
  });

  it('14a. WHEN the cap is above the budget THEN the run starts when nothing else runs, and waits beside another run', async () => {
    const { env } = capped({ BUILD_BUDGET_GB: '1', BUILD_CAP_MB: '1100' });
    assert.equal(call(env, 5, 'true').status, 0);
    await hold({ ...env, BUILD_CAP_MB: '100' }, 3);
    const beside = call(env, 1, 'true');
    assert.equal(beside.status, 124);
    assert.match(beside.stderr, /build-slot: queued \(caps 0\.1\+1\.1 > 1 GB\)/);
  });

  it('14b. WHEN no budget is set THEN it is 18 GB: three normal runs fit and a fourth waits', async () => {
    const { env } = capped({ BUILD_SLOTS: '4', BUILD_CAP_MB: '' });
    await hold(env, 5);
    await hold(env, 5);
    await hold(env, 5);
    assert.match(call(env, 1, 'true').stderr, /build-slot: queued \(caps 18\+6 > 18 GB\)/);
  });

  it('15. WHEN MemAvailable covers the cap but not the growth of a running run THEN the next one waits', async () => {
    // 3772 MB: one cap of 500 and the reserve of 3072 fit, 500 MB of growth on top does not.
    const small = capped({ BUILD_CAP_MB: '500' });
    writeFileSync(small.meminfo, meminfoText(3772, 65536));
    await hold(small.env, 3);
    const blocked = call(small.env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /build-slot: queued \(avail 3G < 4G\)/);

    // What a run already uses is no growth: 500 - 350 fits.
    const grown = capped({ BUILD_CAP_MB: '500' });
    writeFileSync(grown.meminfo, meminfoText(3772, 65536));
    const user = start(grown.env, ['python3', '-uc', 'import time; b=bytearray(350*1024*1024); print("full"); time.sleep(4)']);
    assert.ok(await until(() => user.out.includes('full'), 5000), 'the holder never filled its memory');
    assert.equal(call(grown.env, 3, 'true').status, 0);
  });

  it('15a. WHEN the growth of a run is read THEN page cache is no use, shared memory is; unreadable counts as the full cap', () => {
    const slice = join(root, 'use.slice');
    const growth = (name) => {
      const script = `set -euo pipefail; . '${RUN_CAP}'; slices='${root}'; growth_mb 500 ${name}`;

      return spawnSync('bash', ['-c', script], { encoding: 'utf8' }).stdout.trim();
    };
    const use = (current, file, shmem) => {
      writeFileSync(join(slice, 'memory.current'), `${current * 1024 ** 2}\n`);
      writeFileSync(join(slice, 'memory.stat'), `anon 5\nfile ${file * 1024 ** 2}\nshmem ${shmem * 1024 ** 2}\n`);

      return growth('use.slice');
    };
    mkdirSync(slice);
    assert.equal(growth('use.slice'), '500');
    assert.equal(use(350, 200, 50), '300');
    assert.equal(use(600, 0, 0), '0');
    assert.equal(use(10, 20, 0), '500');
    assert.equal(growth('gone.slice'), '500');
  });

  it('15b. WHEN a run with a cap is busy THEN a run without one needs the floor plus only what that run can still grow', async () => {
    const { env, meminfo } = capped();
    writeFileSync(meminfo, meminfoText(7 * 1024, 65536));
    await hold(env, 4);
    assert.equal(call({ ...env, BUILD_CAPS: 'off' }, 3, 'true').status, 0);
  });

  it('16. WHEN a big run waits at the front THEN a later normal run does not pass it', async () => {
    const { dir, env } = capped({ BUILD_BUDGET_GB: '1', BUILD_CAP_MB: '500' });
    const holder = await hold(env, 20);
    const big = start({ ...env, BUILD_CAP_MB: '600' }, ['sh', '-c', 'echo big >> order'], dir);
    assert.ok(await queued(big), 'the big run never queued');
    const normal = start({ ...env, BUILD_CAP_MB: '100' }, ['sh', '-c', 'echo normal >> order'], dir);
    assert.ok(await until(() => childRuns(normal.pid, 'flock \\d+'), 3000), 'the normal run never waited behind the big one');
    holder.kill();
    assert.deepEqual([await exitOf(big, 3000), await exitOf(normal, 3000)], [0, 0]);
    assert.equal(readFileSync(join(dir, 'order'), 'utf8'), 'big\nnormal\n');
  });

  it('17. WHEN MemTotal is below cap plus margin THEN the run starts once nothing else runs, and says so', async () => {
    const { env, meminfo } = capped();
    writeFileSync(meminfo, meminfoText(2900, 3000));
    const first = start(env, ['sleep', '3']);
    assert.ok(await until(() => childRuns(first.pid, 'sleep 3'), 3000), 'the first run never started');
    assert.match(first.err, /build-slot: this machine has less memory than the cap plus 3 GB, starting anyway/);
    const second = call(env, 1, 'true');
    assert.equal(second.status, 124);
    assert.match(second.stderr, /queued \(avail 2G < 4G\)/);
  });

  it('18. WHEN CMD ends THEN its slice is gone; with a child left it stays until the child ends and another run is admitted', async () => {
    const { dir, env } = capped();
    const clean = sliceIn(call(env, 3, 'cat', '/proc/self/cgroup').stdout);
    assert.ok(clean, 'CMD did not run in a build-run slice');
    assert.equal(sliceExists(clean), false);

    const left = call(env, 3, 'sh', '-c', `cat /proc/self/cgroup; sleep 20 > /dev/null 2>&1 & echo $! > '${dir}/pid'; wait -n 2>/dev/null; exit 0`);
    const kept = sliceIn(left.stdout);
    const child = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    call(env, 3, 'true');
    assert.ok(sliceExists(kept) && alive(child), 'a slice with a live child was removed');
    process.kill(child);
    assert.ok(await until(() => readFileSync(join(SLICES, kept, 'cgroup.events'), 'utf8').includes('populated 0'), 1000));
    call(env, 3, 'true');
    assert.equal(sliceExists(kept), false);
  });

  it('18a. WHEN an empty slice belongs to a live process THEN another run leaves it alone', () => {
    const name = `build-run${process.pid}x1.slice`;
    const target = ['org.freedesktop.systemd1', '/org/freedesktop/systemd1', 'org.freedesktop.systemd1.Manager'];
    spawnSync('busctl', ['--user', 'call', ...target, 'StartTransientUnit', 'ssa(sv)a(sa(sv))', name, 'fail', '0', '0'], { env: outer });
    call(capped().env, 3, 'true');
    const kept = sliceExists(name);
    stopUnits(name);
    assert.ok(kept, 'the slice of a run that is about to start was removed');
  });

  it('18b. WHEN SIGTERM arrives THEN a capped run exits 143 and its slice is gone', async () => {
    const run = start(capped().env, ['sh', '-c', 'cat /proc/self/cgroup; exec sleep 30']);
    assert.ok(await until(() => sliceIn(run.out), 3000), 'CMD never ran');
    assert.ok(sliceExists(sliceIn(run.out)));
    run.kill('SIGTERM');
    assert.equal(await exitOf(run, 2000), 143);
    assert.equal(sliceExists(sliceIn(run.out)), false);
  });

  it('19. WHEN there is no user systemd THEN slot count and floor apply and CMD runs', async () => {
    const { env, meminfo } = capped({ BUILD_SLOTS: '1', XDG_RUNTIME_DIR: join(root, 'none'), DBUS_SESSION_BUS_ADDRESS: '' });
    const seen = call(env, 3, 'cat', '/proc/self/cgroup');
    assert.deepEqual([seen.status, seen.stderr, sliceIn(seen.stdout)], [0, '', outerSlice]);
    await hold(env, 2);
    assert.match(call(env, 1, 'true').stderr, /queued \(busy 1\/1\)/);
    writeFileSync(meminfo, MEM_1G);
    assert.match(call({ ...env, BUILD_SLOTS: '2' }, 1, 'true').stderr, /queued \(avail 1G < 12G\)/);
  });

  it('19a. WHEN the slice cannot be made THEN build-slot says so, and slot count and floor apply to that run', () => {
    const { dir, env, meminfo } = capped({ BUILD_RESERVE_GB: '0' });
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    symlinkSync(program('no-busctl', 'exit 1'), join(bin, 'busctl'));
    const broken = { ...env, PATH: `${bin}:${env.PATH}` };
    const seen = call(broken, 3, 'cat', '/proc/self/cgroup');
    assert.deepEqual([seen.status, sliceIn(seen.stdout)], [0, outerSlice]);
    assert.match(seen.stderr, /build-slot: could not make a memory cap, running without one/);

    const bench = call(broken, 3, '--bench', 'sh', '-c', 'exit 7');
    assert.equal(bench.status, 7);
    assert.match(bench.stderr, /could not make a memory cap/);

    // 1 GB covers the cap of 100 MB, so only the floor of 6 GB can hold this run back.
    writeFileSync(meminfo, MEM_1G);
    const floored = call(broken, 1, 'true');
    assert.equal(floored.status, 124);
    assert.match(floored.stderr, /queued \(avail 1G < 6G\)/);
  });

  it('20. WHEN CMD holds shell variables THEN they reach it unchanged', () => {
    const { env } = capped();
    const text = 'x=1; echo ${x} $$ %n';
    assert.match(call(env, 3, 'sh', '-c', text).stdout, /^1 \d+ %n\n$/);
    assert.match(call(env, 3, '--bench', 'sh', '-c', text).stdout, /^1 \d+ %n\n$/);
  });

  it('21. WHEN a slot is held without a valid reservation THEN it counts with the normal cap', async () => {
    const { dir, env } = capped({ BUILD_BUDGET_GB: '6' });
    // A finished run leaves its reservation in the file; a run without caps must not inherit it.
    assert.equal(call(env, 3, 'true').status, 0);
    assert.match(readFileSync(join(dir, 'slot.1.lock'), 'utf8'), /^100 build-run\d+x\d+\.slice\n$/);
    await hold({ ...env, BUILD_CAPS: 'off' }, 3);
    const blocked = call(env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /queued \(caps 6\+0\.1 > 6 GB\)/);
  });

  it('22. WHEN a capped CMD exits 7, is missing, or reads stdin THEN it behaves as without a cap', () => {
    const { env } = capped();
    for (const mode of [[], ['--bench']]) {
      assert.equal(call(env, 3, ...mode, 'sh', '-c', 'exit 7').status, 7);
      assert.equal(call(env, 3, ...mode, join(root, 'missing')).status, 127);
    }

    const bench = spawnSync(SCRIPT, ['--bench', 'cat'], { env, input: 'typed', encoding: 'utf8' });
    assert.equal(bench.stdout, 'typed');
  });

  it('22a. WHEN CMD asks the session bus for a scope of its own, as Chrome does, THEN it cannot leave its cap', () => {
    const { env } = capped();
    const leave = 'busctl --user status >/dev/null 2>&1 && echo bus; systemctl --user show -p Version >/dev/null && echo systemctl';
    for (const mode of [[], ['--bench']]) assert.equal(call(env, 3, ...mode, 'sh', '-c', leave).stdout, 'systemctl\n', String(mode));
  }); // red before the change: a headless Chrome moved to app.slice, where no cap counts it

  it('22b. WHEN the caller has no session bus, as inside another capped run, THEN the run still gets its cap', () => {
    const { env } = capped({ DBUS_SESSION_BUS_ADDRESS: 'disabled:' });
    for (const mode of [[], ['--bench']]) assert.equal(call(env, 3, ...mode, cargo, 'test').stdout.trim(), String(100 * 1024 ** 2), String(mode));
  });

  it('23. WHEN --bench runs THEN it takes the big cap and no slot, says when it hits it, and leaves no slice', () => {
    const { dir, env } = capped();
    const { BUILD_CAP_MB: none, ...realCap } = env;
    assert.equal(call(realCap, 3, '--bench', cargo, 'test').stdout.trim(), String(BIG));

    const over = call(env, 10, '--bench', 'sh', '-c', `cat /proc/self/cgroup; python3 -c '${EAT_300M}'; exit 0`);
    assert.equal(over.status, 137);
    assert.match(over.stderr, /^build-slot: hit its hard cap of 100 MB; not a test failure\. Run fewer packages at once$/m);
    assert.equal(sliceExists(sliceIn(over.stdout)), false);
    assert.equal(existsSync(join(dir, 'admit.log')), false);
  });

  it('24. WHEN --bench runs nested, switched off or without caps THEN CMD runs plainly in the environment of the caller', () => {
    const { env } = capped();
    const plain = spawnSync('nice', { encoding: 'utf8' }).stdout.trim();
    for (const state of [{ BUILD_SLOT_HELD: '1' }, { BUILD_SLOT_OFF: '1' }, { BUILD_CAPS: 'off' }]) {
      const seen = call({ ...env, ...state }, 3, '--bench', 'sh', '-c', 'cat /proc/self/cgroup; echo "[$BUILD_JOBS] $(nice)"');
      assert.equal(seen.status, 0);
      assert.equal(sliceIn(seen.stdout), outerSlice);
      assert.ok(seen.stdout.endsWith(`\n[] ${plain}\n`), seen.stdout);
    }
  });

  const SIZES = [
    ['cargo test -p a', NORMAL],
    ['cargo test --workspace', BIG],
    ['cargo test --all', BIG],
    ['cargo clippy --all-targets --all-features', NORMAL],
    ['cargo test -p a -p b --package c', BIG],
    ["bash -c 'cargo test -p a -p b && cargo test -p c -p d'", NORMAL],
    ["bash -c 'RUN_SIZE=big rtk cargo test -p a'", BIG],
    ['pnpm exec nx affected -t test', BIG],
    ['npx turbo run build', BIG],
    ['cargo test -p a', NORMAL, 'huge'],
    ['cargo test -p a', BIG, 'big'],
    ['cargo test --workspace', NORMAL, 'normal'],
    ['RUN_SIZE=big cargo test; RUN_SIZE=normal cargo test', BIG],
    ['RUN_SIZE=huge cargo test -p a', NORMAL],
    ["cargo nextest run -p a -E 'test(x) | test(y)' -p b -p=c", BIG],
    ['cargo test -p a 2>&1 -p b -p c', BIG],
    ['cargo test -p a -- --all', NORMAL],
    ['git commit -m "cargo test --workspace"', NORMAL],
  ];
  for (const [words, cap, asked] of SIZES) {
    it(`25. WHEN CMD is \`${words}\`${asked ? ` and RUN_SIZE=${asked}` : ''} THEN its cap is ${cap / GIB} GB`, () => {
      const { env } = capped(asked ? { RUN_SIZE: asked } : {});
      delete env.BUILD_CAP_MB;
      assert.equal(call(env, 3, 'bash', '-c', `${cargo}; : ${words}`).stdout.trim(), String(cap));
    });
  }

  it('25a. WHEN cargo is called without a shell THEN the size rule reads its arguments', () => {
    const { env } = capped();
    delete env.BUILD_CAP_MB;
    assert.equal(call(env, 3, cargo, 'test', '--workspace').stdout.trim(), String(BIG));
    assert.equal(call(env, 3, cargo, 'test', '-p', 'a').stdout.trim(), String(NORMAL));
  });
});
