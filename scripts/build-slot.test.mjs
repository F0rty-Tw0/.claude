import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'build-slot');
const MEM_64G = 'MemAvailable:   67108864 kB\n';
const MEM_1G = 'MemAvailable:    1048576 kB\n';
const MEM_7G = 'MemAvailable:    7340032 kB\n'; // covers one run without a cap (6 GB), not a second one beside it
const LOG_LINE = /^\S+ admit slot=\d+ wait_s=\d+ busy=\d+ avail_gb=64\.0 need_gb=6\.0 idle_cores=na cwd=\S+ cmd=.{1,60}$/;
// Inherited slot/lock state would mark every call as nested (cpu-guard wraps `node --test` in cpu-lock gate).
const {
  CPU_LOCK_HELD, BUILD_SLOT_HELD, BUILD_JOBS, BUILD_SLOT_OFF, BUILD_GAP_S, BUILD_MEM_FLOOR_GB,
  BUILD_CAPS, BUILD_CAP_MB, BUILD_RESERVE_GB, BUILD_HOLD_GB, BUILD_STOP_GB, BUILD_HOLD_MAX_S, BUILD_SLOT_CPUSTAT, RUN_SIZE,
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

// Own temp BUILD_SLOT_DIR, a 64 G meminfo and no CPU file, so the real machine never flakes a case. Caps off: the floor applies.
function fresh(extra = {}) {
  made += 1;
  const dir = join(root, String(made));
  mkdirSync(dir);
  const meminfo = join(dir, 'meminfo');
  writeFileSync(meminfo, MEM_64G);
  const files = { BUILD_SLOT_DIR: dir, BUILD_SLOT_MEMINFO: meminfo, BUILD_SLOT_CPUSTAT: join(dir, 'no-stat') };
  const env = { ...outer, ...files, BUILD_GAP_S: '0', BUILD_CAPS: 'off', ...extra };

  return { dir, meminfo, env };
}

// Room for one run at a time.
function freshForOne() {
  const run = fresh();
  writeFileSync(run.meminfo, MEM_7G);

  return run;
}

// Renamed into place: a watcher that reads a half-written file would see no value.
function replaceFile(file, text) {
  writeFileSync(`${file}.new`, text);
  renameSync(`${file}.new`, file);
}

// detached: build-slot leads its own process group, as under gate (cpu-lock execs build-slot in a detached step).
function start(env, cmd, cwd, detached = false, stderr = 'pipe') {
  const child = spawn(SCRIPT, cmd, { env, cwd, detached, stdio: ['pipe', 'pipe', stderr] });
  child.out = '';
  child.err = '';
  child.stdout.on('data', (chunk) => { child.out += chunk; });
  child.stderr?.on('data', (chunk) => { child.err += chunk; });
  child.exited = new Promise((resolve) => {
    child.on('exit', (code) => resolve(code));
    child.on('error', () => resolve(-1));
  });
  live.push(child);

  return child;
}

// The write end of a pipe that is full and that nobody reads.
function fullPipe(dir) {
  const path = join(dir, 'full');
  spawnSync('mkfifo', [path]);
  const filler = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
  try {
    while (true) writeSync(filler, Buffer.alloc(4096));
  } catch (error) {
    assert.equal(error.code, 'EAGAIN');
  }
  const end = openSync(path, constants.O_RDWR);
  closeSync(filler);

  return end;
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

// More at once than the three that a fixed count once allowed.
async function assertFiveAtOnce(env) {
  for (let run = 0; run < 5; run++) await hold(env, 8);
}

// Exit code and stdout of a --room that measures the CPU; not `call`, which would stop the clock of fakeCpu.
async function roomOf(env) {
  const child = start(env, ['--room']);
  const closed = new Promise((resolve) => child.on('close', resolve));
  const code = await Promise.race([closed, sleep(9000).then(() => 'still running')]);

  return `${code} ${child.out}`;
}

// A /proc/stat that moves on by itself; `idle` is how many of the cores do nothing.
function fakeCpu(file, cores) {
  const cpu = { idle: 0 };
  let idleTicks = 0;
  let busyTicks = 0;
  const write = () => {
    idleTicks += cpu.idle * 10;
    busyTicks += (cores - cpu.idle) * 10;
    const perCore = Array.from({ length: cores }, (_, core) => `cpu${core} 0 0 0 0 0 0 0 0 0 0\n`).join('');
    // Under nice, as every run here; the guest time of a VM is already in the user time.
    replaceFile(file, `cpu  0 ${busyTicks} 0 ${idleTicks} 0 0 0 0 999999 0\n${perCore}intr 5\n`);
  };
  write();
  const timer = setInterval(write, 100);
  cpu.stop = () => clearInterval(timer);

  return cpu;
}

after(() => rmSync(root, { recursive: true, force: true }));

describe('build-slot', () => {
  afterEach(() => {
    for (const child of live) child.kill();
    live.length = 0;
  });

  it('1. WHEN a build runs and there is room for one THEN a second call blocks and says queued', async () => {
    const { env } = freshForOne();
    await hold(env, 3);
    const second = call(env, 1, 'true');
    assert.equal(second.status, 124);
    assert.match(second.stderr, /build-slot: queued \(avail 7G < 14G\)/);
  });

  it('1a. WHEN nobody reads the stderr of a queued call THEN it still starts once there is room', async () => {
    const { dir, env, meminfo } = fresh();
    writeFileSync(meminfo, MEM_1G);
    const stderr = fullPipe(dir);
    const waiter = start(env, ['true'], undefined, false, stderr);
    await sleep(500);
    writeFileSync(meminfo, MEM_64G);
    assert.equal(await exitOf(waiter, 4000), 0);
    closeSync(stderr);
  });

  it('2. WHEN a slot is busy and BUILD_GAP_S=2 THEN the next admit waits ≥ 2 s; on an idle machine it is at once', async () => {
    const { dir, env } = fresh({ BUILD_GAP_S: '2' });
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
    assert.match(blocked.stderr, /avail 9G < 14G/);
    writeFileSync(meminfo, `MemAvailable: ${14 * 1024 ** 2} kB\n`);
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
    const { env } = freshForOne();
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
    const { dir, env } = freshForOne();
    await hold(env, 3);
    assert.equal(call({ ...env, BUILD_SLOT_HELD: '1' }, 1, 'true').status, 0);
    assert.equal(logLines(dir).length, 1);
  });

  it('8. WHEN SIGTERM arrives THEN a running CMD is stopped and the slot frees; a queued call exits 143 and CMD never ran', async () => {
    const running = freshForOne();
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

    const queued = freshForOne();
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
    // The line first, and polled: a look at the processes blocks this test, so the line could still be unread after it.
    assert.ok(await until(() => /^build-slot: queued \(behind another call\)$/m.test(behind.err), 3000), behind.err);
    assert.ok(await until(() => childRuns(behind.pid, 'flock \\d+'), 3000), 'the call behind never waited on admit.lock');
    behind.kill('SIGTERM');
    assert.equal(await exitOf(behind, 500), 143);
    assert.equal(existsSync(join(queued.dir, 'ran')), false);
  });

  it('8a. WHEN build-slot leads its group (gate step) and the group gets SIGKILL THEN a TERM-ignoring CMD dies too', async () => {
    const { dir, env } = freshForOne();
    const pidFile = join(dir, 'pid');
    const build = start(env, ['bash', '-c', 'trap "" TERM; sleep 30 & echo $! > pid; wait'], dir, true);
    assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 3000), 'CMD never wrote its pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    process.kill(-build.pid, 'SIGKILL');
    assert.ok(await until(() => !alive(pid), 2000), `CMD's child ${pid} outlived the group SIGKILL`);
  });

  it('8b. WHEN SIGTERM arrives and CMD ignores it THEN build-slot KILLs its group after the grace and exits 137', async () => {
    const { dir, env } = freshForOne();
    const pidFile = join(dir, 'pid');
    const build = start(env, ['bash', '-c', 'trap "" TERM; sleep 30 & echo $! > pid; wait'], dir);
    assert.ok(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '', 3000), 'CMD never wrote its pid');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    build.kill('SIGTERM');
    assert.equal(await exitOf(build, 8000), 137);
    assert.ok(await until(() => !alive(pid), 1000), `CMD's child ${pid} outlived the grace`);
    assert.equal(call(env, 2, 'true').status, 0);
  });

  it('9. WHEN there is room THEN more than three runs go at once, whatever an old slots file says', async () => {
    const { dir, env } = fresh();
    writeFileSync(join(dir, 'slots'), '1\n');
    await assertFiveAtOnce(env);
  });

  it('9a. WHEN every core has a run THEN the next one waits', async () => {
    const { dir, env } = fresh();
    writeFileSync(join(dir, 'one-core'), 'cpu 1 0 1 1 0 0 0 0 0 0\ncpu0 1 0 1 1 0 0 0 0 0 0\nintr 5\n');
    const oneCore = { ...env, BUILD_SLOT_CPUSTAT: join(dir, 'one-core') };
    await hold(oneCore, 3);
    assert.match(call(oneCore, 1, 'true').stderr, /build-slot: queued \(busy 1, one run per core\)/);
  });

  it('9b. WHEN under 4 cores are idle THEN a run waits beside another one and starts when they are; alone it starts at once', async () => {
    const { dir, env } = fresh();
    const cpu = fakeCpu(join(dir, 'stat'), 20);
    const busyMachine = { ...env, BUILD_SLOT_CPUSTAT: join(dir, 'stat') };
    try {
      cpu.idle = 0;
      const first = start(busyMachine, ['sleep', '20']);
      assert.ok(await until(() => childRuns(first.pid, 'sleep 20'), 2000), 'CPU held back a run with nothing beside it');

      cpu.idle = 2;
      const second = start(busyMachine, ['true']);
      assert.ok(await until(() => second.err.includes('(cpu '), 9000), second.err);
      assert.match(second.err, /build-slot: queued \(cpu [12]\.\d of 20 cores idle, needs 4\)/);
      cpu.idle = 10;
      assert.equal(await exitOf(second, 9000), 0);
      assert.match(logLines(dir)[1], / need_gb=6\.0 idle_cores=([4-9]|10)\.\d cwd=/);
    } finally {
      cpu.stop();
    }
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

  it('10b. WHEN --room runs THEN it says how many more runs the memory has room for, also nested or switched off', () => {
    const { env, meminfo } = fresh();
    for (const [gb, line] of [[1, '0 avail 1G < 6G'], [14, '2 avail 14G < 18G']]) {
      writeFileSync(meminfo, `MemAvailable: ${gb * 1024 ** 2} kB\n`);
      for (const inherited of [{}, { BUILD_SLOT_HELD: '1' }, { BUILD_SLOT_OFF: '1' }]) {
        const r = call({ ...env, ...inherited }, 3, '--room');
        assert.deepEqual([r.status, r.stdout, r.stderr], [0, `${line}\n`, '']);
      }
    }

    assert.equal(call(env, 3, '--room', 'true').status, 2);
  });

  it('10c. WHEN --room runs beside a run THEN the growth of that run counts; it writes nothing and needs no state folder', async () => {
    const { dir, env, meminfo } = fresh();
    writeFileSync(meminfo, `MemAvailable: ${14 * 1024 ** 2} kB\n`);
    const missing = join(dir, 'missing');
    assert.equal(call({ ...env, BUILD_SLOT_DIR: missing }, 3, '--room').stdout, '2 avail 14G < 18G\n');
    assert.equal(existsSync(missing), false);

    await hold(env, 4);
    const state = () => readdirSync(dir).map((name) => [name, readFileSync(join(dir, name), 'utf8')]);
    const before = state();
    assert.equal(call(env, 3, '--room').stdout, '1 avail 14G < 20G\n');
    assert.deepEqual(state(), before);
  });

  it('10d. WHEN --room has a CPU file THEN it measures the idle cores, also without a run; one that gives no number is left out', async () => {
    const { dir, env, meminfo } = fresh();
    writeFileSync(meminfo, `MemAvailable: ${14 * 1024 ** 2} kB\n`);
    const files = ['nine', 'three', 'eight', 'still'].map((name) => join(dir, name));
    const [nine, three, eight, still] = files;
    const cpus = [[nine, 9], [three, 3], [eight, 8]].map(([file, idle]) => {
      const cpu = fakeCpu(file, 16);
      cpu.idle = idle;

      return cpu;
    });
    writeFileSync(still, 'cpu 1 0 1 1 0 0 0 0 0 0\ncpu0 1 0 1 1 0 0 0 0 0 0\ncpu1 1 0 1 1 0 0 0 0 0 0\nintr 5\n');
    const noMemory = { BUILD_SLOT_MEMINFO: join(dir, 'missing') };
    try {
      const results = await Promise.all([
        roomOf({ ...env, ...noMemory, BUILD_SLOT_CPUSTAT: nine }),
        roomOf({ ...env, BUILD_SLOT_CPUSTAT: three }),
        roomOf({ ...env, BUILD_SLOT_CPUSTAT: eight }),
        roomOf({ ...env, BUILD_SLOT_CPUSTAT: still }),
        roomOf({ ...env, ...noMemory, BUILD_SLOT_CPUSTAT: still }),
        roomOf({ ...env, BUILD_MEM_FLOOR_GB: '0', BUILD_SLOT_CPUSTAT: nine }),
      ]);
      assert.deepEqual(results, [
        '0 2 cpu 9.0 of 16 cores idle, needs 12\n',
        '0 0 cpu 3.0 of 16 cores idle, needs 4\n',
        '0 2 avail 14G < 18G\n', // a tie: the memory comes first
        '0 2 avail 14G < 18G\n',
        '3 ',
        '0 2 cpu 9.0 of 16 cores idle, needs 12\n', // a run that needs no memory: only the CPU sets a limit
      ]);
    } finally {
      for (const cpu of cpus) cpu.stop();
    }
  });

  it('10e. WHEN fewer slots than runs fit THEN --room gives the free slots', async () => {
    const { dir, env } = fresh({ BUILD_JOBS: '1' });
    const stat = join(dir, 'stat');
    const cpu = fakeCpu(stat, 3);
    cpu.idle = 3;
    try {
      await hold(env, 9);
      assert.equal(await roomOf({ ...env, BUILD_SLOT_CPUSTAT: stat }), '0 2 busy 1, one run per core\n');
    } finally {
      cpu.stop();
    }
  });

  it('10f. WHEN neither the memory nor the CPU gives a number, or flock is missing, THEN --room exits 3 without a word', () => {
    const { dir, env, meminfo } = fresh();
    const silent = (r) => assert.deepEqual([r.status, r.stdout, r.stderr], [3, '', '']);
    silent(call({ ...env, BUILD_SLOT_MEMINFO: join(dir, 'missing') }, 3, '--room'));

    const stat = join(dir, 'stat');
    for (const [memory, cpu] of [['', ''], ['MemAvailable:\n', 'cpu\n'], ['MemAvailable: none kB\n', 'cpu none\ncpu0 none\n']]) {
      writeFileSync(meminfo, memory);
      writeFileSync(stat, cpu);
      silent(call({ ...env, BUILD_SLOT_CPUSTAT: stat }, 3, '--room'));
    }

    const bin = join(dir, 'bin');
    mkdirSync(bin);
    symlinkSync(which('bash'), join(bin, 'bash'));
    silent(spawnSync(SCRIPT, ['--room'], { env: { PATH: bin, HOME: dir }, encoding: 'utf8' }));
  });

  it('10g. WHEN bash cannot read a number THEN --room exits 3 and does not go on as a run', () => {
    const { dir, env, meminfo } = fresh();
    const missing = join(dir, 'missing');
    writeFileSync(meminfo, 'MemAvailable: 0812345 kB\n'); // octal, and 8 is no octal digit

    const r = call({ ...env, BUILD_SLOT_DIR: missing }, 3, '--room');

    assert.deepEqual([r.status, r.stdout, r.stderr, existsSync(missing)], [3, '', '', false]);
  });
});

const RUN_CAP = join(import.meta.dirname, 'run-cap.sh');
const MANAGER_ARGS = ['--user', 'show', '-p', 'ControlGroup', '--value', '--', '-.slice'];
const manager = spawnSync('systemctl', MANAGER_ARGS, { encoding: 'utf8' }).stdout?.trim();
const SLICES = `/sys/fs/cgroup${manager}/build.slice`;
const GIB = 1024 ** 3;
const NORMAL = 8 * GIB;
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
  after(() => {
    for (const name of readdirSync(SLICES)) {
      const isOwn = started.includes(Number(name.match(/^build-run(\d+)x/)?.[1]));
      if (isOwn) writeFileSync(join(SLICES, name, 'cgroup.freeze'), '0');
    }

    stopUnits(...started.map((pid) => `build-run${pid}x*.slice`));
  });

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

  it('13a. WHEN the memory has room for more THEN more than three capped runs go at once', async () => {
    await assertFiveAtOnce(capped().env);
  });

  it('14. WHEN the memory is taken THEN a third run waits; a SIGKILLed holder frees its share at once', async () => {
    const { env, meminfo } = capped({ BUILD_CAP_MB: '500' });
    writeFileSync(meminfo, meminfoText(4200, 65536)); // reserve 3072 plus two caps, not three
    const first = await hold(env, 4);
    await hold(env, 4);
    const third = start(env, ['true']);
    assert.ok(await queued(third), 'the third run never queued');
    assert.match(third.err, /build-slot: queued \(avail 4G < 5G\)/);
    first.kill('SIGKILL');
    assert.equal(await exitOf(third, 2500), 0);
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
    const growth = (name, need = '') => {
      const script = `set -euo pipefail; . '${RUN_CAP}'; slices='${root}'; growth_mb 500 ${name} ${need}`;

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

    // Up to the expected need, and to the cap once the run is above that.
    assert.equal(growth('gone.slice', 200), '500');
    use(150, 0, 0);
    assert.equal(growth('use.slice', 200), '50');
    use(201, 0, 0);
    assert.equal(growth('use.slice', 200), '299');
  });

  it('15b. WHEN a run with a cap is busy THEN a run without one needs the floor plus only what that run can still grow', async () => {
    const { env, meminfo } = capped();
    writeFileSync(meminfo, meminfoText(7 * 1024, 65536));
    await hold(env, 4);
    assert.equal(call({ ...env, BUILD_CAPS: 'off' }, 3, 'true').status, 0);
  });

  it('15c. WHEN caps are on THEN --room keeps the reserve free and counts the growth of a run, also of the one it runs in', () => {
    const { env, meminfo } = capped();
    writeFileSync(meminfo, meminfoText(27 * 1024, 65536)); // the reserve of 3 GB plus three normal caps, to the byte
    assert.equal(call(env, 4, '--room').stdout, '3 avail 27G < 35G\n');
    assert.equal(call(env, 4, SCRIPT, '--room').stdout, '2 avail 27G < 28G\n');

    writeFileSync(meminfo, meminfoText(5 * 1024, 65536)); // more than one cap below what the reserve and the run still take
    assert.equal(call({ ...env, BUILD_RESERVE_GB: '20' }, 4, '--room').stdout, '0 avail 5G < 28G\n');
  });

  it('16. WHEN a big run waits at the front THEN a later normal run does not pass it', async () => {
    const { dir, env, meminfo } = capped({ BUILD_CAP_MB: '500' });
    writeFileSync(meminfo, meminfoText(4000, 65536)); // beside the holder it covers the normal run, not the big one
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

    const unread = capped();
    writeFileSync(unread.meminfo, meminfoText(2900, 3000));
    const stderr = fullPipe(unread.dir);
    assert.equal(await exitOf(start(unread.env, ['true'], undefined, false, stderr), 5000), 0, 'it hangs when nobody reads its stderr');
    closeSync(stderr);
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

  it('19. WHEN there is no user systemd THEN the floor applies and CMD runs', async () => {
    const { env, meminfo } = capped({ XDG_RUNTIME_DIR: join(root, 'none'), DBUS_SESSION_BUS_ADDRESS: '' });
    const seen = call(env, 3, 'cat', '/proc/self/cgroup');
    assert.deepEqual([seen.status, seen.stderr, sliceIn(seen.stdout)], [0, '', outerSlice]);
    await hold(env, 2);
    writeFileSync(meminfo, MEM_1G);
    assert.match(call(env, 1, 'true').stderr, /queued \(avail 1G < 14G\)/);
  });

  it('19a. WHEN the slice cannot be made THEN build-slot says so, and the floor applies to that run', async () => {
    const { dir, env, meminfo } = capped({ BUILD_RESERVE_GB: '0' });
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    symlinkSync(program('no-busctl', 'echo no bus >&2; exit 1'), join(bin, 'busctl'));
    const broken = { ...env, PATH: `${bin}:${env.PATH}` };
    const seen = call(broken, 3, 'cat', '/proc/self/cgroup');
    assert.deepEqual([seen.status, sliceIn(seen.stdout)], [0, outerSlice]);
    assert.match(seen.stderr, /^build-slot: could not make a memory cap, running without one \(no bus\)$/m);
    const stderr = fullPipe(dir);
    assert.equal(await exitOf(start(broken, ['true'], undefined, false, stderr), 5000), 0, 'it hangs when nobody reads its stderr');
    closeSync(stderr);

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
    const { dir, env, meminfo } = capped();
    // A finished run leaves its reservation in the file; a run without caps must not inherit it.
    assert.equal(call(env, 3, 'true').status, 0);
    assert.match(readFileSync(join(dir, 'slot.1.lock'), 'utf8'), /^100 build-run\d+x\d+\.slice\n$/);
    await hold({ ...env, BUILD_CAPS: 'off' }, 3);
    writeFileSync(meminfo, meminfoText(9000, 65536)); // cap 100, reserve 3072, and 8192 for the other run
    const blocked = call(env, 1, 'true');
    assert.equal(blocked.status, 124);
    assert.match(blocked.stderr, /queued \(avail 8G < 12G\)/);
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

  // Named cargo, so that calls differ only in their words: takes 40 MB, or $EAT_MB, for 1.5 s.
  mkdirSync(join(root, 'eater'));
  const eater = program('eater/cargo', `python3 -c "import time; b=bytearray(\${EAT_MB:-40}*1024*1024); time.sleep(1.5)"; exit \${EXIT:-0}`);
  const history = (dir) => (existsSync(join(dir, 'history')) ? readFileSync(join(dir, 'history'), 'utf8').trim().split('\n') : []);
  const usedMb = (line) => Number(line.split(' ')[0]);
  const inScript = (dir, cap, script) => {
    const text = `set -euo pipefail; . '${RUN_CAP}'; dir='${dir}'; cap=${cap}; ${script}`;

    return spawnSync('bash', ['-c', text, 'bash'], { encoding: 'utf8', cwd: root }).stdout.trim();
  };
  const quoted = (words) => words.map((word) => `'${word.replaceAll("'", String.raw`'\''`)}'`).join(' ');
  const keyOf = (cap, ...words) => inScript(root, cap, `read_key "$(run_size ${quoted(words)})"; echo "$key"`);

  it('26. WHEN a run was measured THEN the next one with the same words needs that plus 20%; other packages need the cap', () => {
    const { dir, env, meminfo } = capped({ BUILD_CAP_MB: '2000' });
    assert.equal(call(env, 10, eater, 'test', '-p', 'a', 'first_filter').status, 0);
    const [line] = history(dir);
    assert.ok(usedMb(line) >= 40 && usedMb(line) < 80, line);

    // Reserve 3072: the measured need fits, the cap of 2000 does not.
    writeFileSync(meminfo, meminfoText(4000, 65536));
    assert.equal(call(env, 10, eater, 'test', '-p', 'a', 'other_filter').status, 0);
    assert.match(logLines(dir)[1], / need_gb=0\.0 /);
    const other = call(env, 1, eater, 'test', '-p', 'b');
    assert.equal(other.status, 124);
    assert.match(other.stderr, /queued \(avail 3G < 5G\)/);
  });

  it('26a. WHEN the history holds more than five runs THEN the highest of the last five counts, never above the cap', () => {
    const { dir } = fresh();
    const need = (cap) => inScript(dir, cap, 'key=app:1; expected_need');
    assert.equal(need(1000), '1000');
    writeFileSync(join(dir, 'history'), '900 app:1\n100 app:1\n300 app:1\n800 app:2\n100 app:1\n100 app:1\n101 app:1\n');
    assert.equal(need(1000), '360');
    assert.equal(need(200), '200');
  });

  it('26b. WHEN a run fails THEN it is recorded only above its estimate; one stopped by a signal never is', async () => {
    const { dir, env } = capped({ BUILD_CAP_MB: '500' });
    const words = [eater, 'test', '-p', 'a'];
    const failing = { ...env, EXIT: '1' };
    assert.equal(call(failing, 10, ...words).status, 1);
    assert.deepEqual(history(dir), []);

    const key = inScript(root, 500, `cd '${process.cwd()}'; read_key "$(run_size ${quoted(words)})"; echo "$key"`);
    writeFileSync(join(dir, 'history'), `10 ${key}\n`);
    assert.equal(call(failing, 10, ...words).status, 1);
    assert.equal(history(dir).length, 2, 'a failed run above its estimate was not recorded');
    assert.equal(call(failing, 10, ...words).status, 1);
    assert.equal(history(dir).length, 2, 'a failed run under its estimate was recorded');

    const stopped = start({ ...env, EAT_MB: '200' }, words);
    await sleep(1300);
    stopped.kill('SIGTERM');
    assert.equal(await exitOf(stopped, 3000), 143);
    assert.equal(history(dir).length, 2, 'a stopped run was recorded');
  });

  it('26c. WHEN a run hits its cap THEN the cap is recorded; the words of CMD never are', () => {
    const { dir, env } = capped();
    assert.equal(call(env, 10, 'python3', '-c', EAT_300M, 'hunter2').status, 137);
    assert.deepEqual(history(dir).map(usedMb), [100]);
    assert.doesNotMatch(history(dir)[0], /hunter2|bytearray|python/);
  });

  it('26d. WHEN many runs are recorded at once THEN no line is lost, and the file stays short', () => {
    const { dir } = fresh();
    writeFileSync(join(dir, 'history'), '5 old:1\n'.repeat(1100));
    inScript(dir, 100, 'rc=0; hit_cap=; expect=100; peak=7; for i in {1..30}; do key="new:$i" record_use & done; wait');
    const lines = history(dir);
    assert.equal(lines.filter((line) => /^7 new:\d+$/.test(line)).length, 30);
    assert.ok(lines.length <= 1000, `${lines.length} lines`);
  });

  it('26e. WHEN a running run is within its estimate THEN it grows to that; above it, to its cap', async () => {
    const words = ['python3', '-uc', 'import time; b=bytearray(60*1024*1024); print("full"); time.sleep(5)'];
    const beside = async (estimate) => {
      const { dir, env, meminfo } = capped({ BUILD_CAP_MB: '500' });
      const key = inScript(root, 500, `cd '${process.cwd()}'; read_key "$(run_size ${quoted(words)})"; echo "$key"`);
      writeFileSync(join(dir, 'history'), `${estimate} ${key}\n`);
      const holder = start(env, words);
      assert.ok(await until(() => holder.out.includes('full'), 4000), 'the holder never filled its memory');
      writeFileSync(meminfo, meminfoText(3500, 65536)); // cap 100 and reserve 3072 leave 328 for the holder

      return call({ ...env, BUILD_CAP_MB: '100' }, 1, 'true').status;
    };
    assert.equal(await beside(100), 0);
    assert.equal(await beside(10), 124);
  });

  const SAME_KEY = [
    [['cargo', 'test', '-p', 'a', 'one'], ['cargo', 'test', '-pa', '--', 'two', '--nocapture']],
    [['cargo', 'test', '-p', 'a', '-p', 'b'], ['cargo', 'test', '--package=b', '--package', 'a']],
    [['cargo', 'test', '-p', 'a'], ['/x/cpu-lock', 'gate', 'nice', '-n', '19', 'bash', '-c', 'A=1 rtk cargo test -p a foo 2>&1 | tail -30']],
    [['cargo', 'nextest', 'run', '-p', 'a', '-E', 'test(x)'], ['flock', '-w', '9', '/tmp/l', 'cargo', '+nightly', 'nextest', 'run', '-p', 'a']],
    [['cargo', 'test', '-p', 'a', '--lib', 'one'], ['cargo', 'test', '--lib', '-p', 'a', 'two', '--', '--test', 'x', '-j', '9', '--no-run']],
    [['cargo', 'test', '--test', 'x', '--bin=y', 'one'], ['cargo', 'test', '--bin', 'y', '--test=x', 'two']],
    [['cargo', 'test', '--bench', 'x', '--example=y'], ['cargo', 'test', '--example', 'y', '--bench=x']],
    ...[['-j', '4'], ['-j=4'], ['--jobs', '4'], ['--jobs=4']].map((jobs) => [['cargo', 'build', '-j4'], ['cargo', 'build', ...jobs]]),
    [['cargo', 'build', '--target', 'x'], ['cargo', 'build', '--target=x']],
    [['cargo', 'test', '-p', 'a'], ['cargo', 'test', '-p', 'a', '--', '--test-threads', '4']],
    [['pnpm', 'check'], ['/x/cpu-lock', 'gate', 'env', 'TOKEN=abc', 'pnpm', 'check']],
  ];
  const OTHER_KEY = [
    [['cargo', 'test', '-p', 'a'], ['cargo', 'build', '-p', 'a']],
    [['cargo', 'test', '-p', 'a'], ['cargo', 'test', '-p', 'a', '-p', 'b']],
    [['cargo', 'test', '-p', 'a'], ['cargo', 'test', '-p', 'a', '--release']],
    [['cargo', 'test'], ['cargo', 'test', '--workspace']],
    [['cargo', 'test', '-p', 'a'], ['bash', '-c', 'cargo test -p a; cargo test -p b']],
    [['cargo', 'test', '-p', 'a'], ['bash', '-c', 'cd other && cargo test -p a']],
    [['cargo', 'test', '-p', 'a'], ['cargo', 'test', '-p', 'a', '--profile', 'slow']],
    ...['--lib', '--bins', '--tests', '--benches', '--examples', '--all-targets', '--doc', '--no-run', '--bin=x', '--test=x', '--bench=x', '--example=x', '-j4',
      '--no-default-features', '--target=x', '--build-jobs=4', '--test-threads=4']
      .map((word) => [['cargo', 'test', '-p', 'a'], ['cargo', 'test', '-p', 'a', word]]),
    [['cargo', 'test', '--test', 'x'], ['cargo', 'test', '--test', 'y']],
    [['cargo', 'test', '--test', 'x'], ['cargo', 'test', '--bench', 'x']],
    [['cargo', 'build', '-j', '4'], ['cargo', 'build', '-j', '20']],
    ...['--target', '--build-jobs', '--test-threads'].map((flag) => [['cargo', 'nextest', 'run', flag, '4'], ['cargo', 'nextest', 'run', flag, '20']]),
    [['pnpm', 'lint'], ['pnpm', 'test']],
    [['node', '--test', 'a.mjs'], ['node', '--test', 'b.mjs']],
  ];

  it('27. WHEN only wrappers, settings or a test filter differ THEN the key is the same; anything that can take more memory changes it', () => {
    for (const [one, other] of SAME_KEY) assert.equal(keyOf(100, ...one), keyOf(100, ...other), other.join(' '));
    for (const [one, other] of OTHER_KEY) assert.notEqual(keyOf(100, ...one), keyOf(100, ...other), other.join(' '));
    assert.notEqual(keyOf(100, 'cargo', 'test'), keyOf(200, 'cargo', 'test'), 'a run that hit a small cap says nothing about a larger one');
  });

  it('27a. WHEN two worktrees run the same words THEN they share the key; another folder of the repo and another repo do not', () => {
    const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    git('init', '-q', 'app');
    git('-C', 'app', 'commit', '-q', '--allow-empty', '-m', 'x');
    git('-C', 'app', 'worktree', 'add', '-q', '../app-wt');
    git('init', '-q', 'app2');
    mkdirSync(join(root, 'app', 'sub'));
    const keyIn = (folder) => inScript(root, 100, `cd '${root}/${folder}'; read_key "$(run_size cargo test)"; echo "$key"`);
    assert.match(keyIn('app'), /^app:\d+$/);
    assert.equal(keyIn('app-wt'), keyIn('app'));
    assert.notEqual(keyIn('app/sub'), keyIn('app'));
    assert.notEqual(keyIn('app2'), keyIn('app'));
  });

  const frozen = (run) => readFileSync(join(SLICES, sliceIn(run.out), 'cgroup.events'), 'utf8').includes('frozen 1');
  const onHold = (run) => until(() => run.err.includes('on hold') && frozen(run), 4000);
  const setMemory = ({ meminfo }, mb) => replaceFile(meminfo, meminfoText(mb, 65536));
  // Runs its script beside a CMD that waits, and says where it is.
  async function startSleeper(env, script = 'exec sleep 60') {
    const run = start(env, ['sh', '-c', `cat /proc/self/cgroup; ${script}`]);
    assert.ok(await until(() => sliceIn(run.out), 4000), `CMD never ran: ${run.err}`);

    return run;
  }

  it('28. WHEN memory gets tight THEN only the newest run goes on hold and says so; with room again it goes on', async () => {
    const set = capped();
    const oldest = await startSleeper(set.env);
    const middle = await startSleeper(set.env);
    const newest = await startSleeper(set.env);
    setMemory(set, 1843);
    assert.ok(await onHold(newest), newest.err);
    assert.match(newest.err, /^build-slot: on hold, only 1\.7 GB of memory free; goes on when there is room$/m);
    await sleep(2500);
    assert.deepEqual([frozen(oldest), frozen(middle)], [false, false]);

    setMemory(set, 3100); // above the hold limit, under reserve plus growth
    await sleep(1500);
    assert.ok(frozen(newest), 'it went on without room for its growth');
    setMemory(set, 4096);
    assert.ok(await until(() => newest.err.includes('goes on after'), 3000), newest.err);
    assert.match(newest.err, /^build-slot: goes on after \d+ s, 4\.0 GB of memory free$/m);
    assert.equal(frozen(newest), false);
    assert.equal(oldest.err + middle.err, '');
  });

  it('28a. WHEN memory stays tight THEN the next hold comes after 10 s, never for the oldest; without other runs the first held one goes on', async () => {
    const set = capped();
    const oldest = await startSleeper(set.env);
    const middle = await startSleeper({ ...set.env, BUILD_CAP_MB: '3000' });
    const newest = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    const heldAt = Date.now();
    assert.ok(await until(() => middle.err.includes('on hold'), 14000), 'the second run never went on hold');
    assert.ok(Date.now() - heldAt >= 8000, `the second hold came after ${Date.now() - heldAt} ms`);
    await sleep(1500);
    assert.equal(oldest.err, '');

    setMemory(set, 4096); // room for the newest, which must not pass the one before it
    await sleep(1500);
    assert.deepEqual([frozen(middle), frozen(newest)], [true, true]);
    setMemory(set, 1500);
    oldest.kill();
    await oldest.exited;
    assert.ok(await until(() => middle.err.includes('goes on'), 3000), 'nothing went on');
    await sleep(1500);
    assert.equal(frozen(newest), true);
  });

  it('28b. WHEN memory is tight with one run only, or a newer run without a cap or a bench, THEN none of them goes on hold', async () => {
    const set = capped();
    const only = await startSleeper(set.env);
    setMemory(set, 1500);
    await sleep(2500);
    setMemory(set, 65536);
    const uncapped = start({ ...set.env, BUILD_CAPS: 'off' }, ['sleep', '60']);
    const bench = start(set.env, ['--bench', 'sleep', '60']);
    assert.ok(await until(() => childRuns(uncapped.pid, 'sleep 60') && childRuns(bench.pid, 'sleep 60'), 4000));
    setMemory(set, 1500);
    await sleep(2500);
    assert.equal(only.err + uncapped.err + bench.err, '');
  });

  it('28c. WHEN memory runs out although the newest run is on hold THEN it stops with 75, all of it, and the older one goes on', async () => {
    const set = capped();
    const oldest = await startSleeper(set.env);
    // The child outlives CMD: it ignores TERM and leads a group of its own, as each test of nextest does.
    const newest = await startSleeper(set.env, `setsid sh -c 'trap "" TERM; exec sleep 60' & wait`);
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    setMemory(set, 900);
    assert.equal(await exitOf(newest, 8000), 75);
    assert.match(newest.err, /^build-slot: stopped to free memory \(0\.8 GB free, on hold for \d+ s\); not a test failure\. Run it again$/m);
    assert.equal(sliceExists(sliceIn(newest.out)), false);
    assert.ok(childRuns(oldest.pid, 'sleep 60'), 'the older run died');
    assert.deepEqual(history(set.dir), []);
  });

  it('28d. WHEN a hold lasts too long THEN the run stops with 75: an older one may wait for a lock it holds', async () => {
    const set = capped({ BUILD_HOLD_MAX_S: '2' });
    await startSleeper(set.env);
    const newest = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.equal(await exitOf(newest, 8000), 75);
    assert.match(newest.err, /stopped to free memory \(1\.4 GB free, on hold for [23] s\)/);
  });

  it('28e. WHEN SIGTERM arrives on hold THEN CMD can still clean up and end by itself, and leaves no slice', async () => {
    const set = capped();
    await startSleeper(set.env);
    // With a handler: a TERM that nobody handles kills a frozen process all the same.
    const newest = await startSleeper(set.env, 'trap "echo cleaned; exit 9" TERM; sleep 60 & wait');
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    newest.kill('SIGTERM');
    assert.equal(await exitOf(newest, 2000), 9);
    assert.match(newest.out, /^cleaned$/m);
    assert.equal(sliceExists(sliceIn(newest.out)), false);
  });

  it('28f. WHEN CMD dies on hold THEN build-slot ends with 75, and a child it leaves is not left on hold', async () => {
    const set = capped();
    await startSleeper(set.env);
    const newest = await startSleeper(set.env, 'sleep 61 > /dev/null 2>&1 & echo "pid $$"; wait');
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    process.kill(Number(newest.out.match(/^pid (\d+)$/m)[1]), 'SIGKILL');
    assert.equal(await exitOf(newest, 3000), 75);
    assert.ok(sliceExists(sliceIn(newest.out)), 'the slice went although a child is left');
    // At once, not only when another run sweeps up a second later.
    assert.equal(frozen(newest), false, 'the child stayed on hold');
  });

  // A fake cgroup tree and fake systemd tools: other build-slots of this machine sweep the real tree, and would hide a fault here.
  it('28g. WHEN build-slot was killed THEN a running run and a queued one let its CMD go on and remove its empty slice, not that of a live one', async () => {
    const set = capped();
    const bin = join(set.dir, 'bin');
    const calls = join(set.dir, 'calls');
    const slices = join(set.dir, 'build.slice');
    const freezeOf = (name) => join(slices, name, 'cgroup.freeze');
    const addSlice = (name, populated) => {
      mkdirSync(join(slices, name), { recursive: true });
      writeFileSync(freezeOf(name), '1\n');
      writeFileSync(join(slices, name, 'cgroup.events'), `populated ${populated}\n`);
    };
    mkdirSync(bin);
    writeFileSync(join(set.dir, 'memory.current'), '0\n');
    symlinkSync(program('fake-systemctl', `[ "$2" = show ] && echo '/../../..${set.dir}' || echo "$*" >> '${calls}'`), join(bin, 'systemctl'));
    symlinkSync(program('fake-busctl', 'exit 0'), join(bin, 'busctl'));
    symlinkSync(program('fake-systemd-run', '[ "$1" = --help ] && exec echo --expand-environment; while [ "$1" != -- ]; do shift; done; shift; exec "$@"'), join(bin, 'systemd-run'));
    const env = { ...set.env, PATH: `${bin}:${set.env.PATH}` };
    const [gone, empty, living] = ['build-run9999999x1.slice', 'build-run9999998x1.slice', `build-run${process.pid}x1.slice`]; // above the highest pid
    for (const isQueued of [false, true]) {
      rmSync(calls, { force: true });
      if (isQueued) setMemory(set, 1024);
      const run = isQueued ? start(env, ['true']) : await hold(env, 60);
      if (isQueued) assert.ok(await queued(run), 'the run never queued');
      addSlice(gone, 1);
      addSlice(living, 0);
      addSlice(empty, 0);
      assert.ok(await until(() => readFileSync(freezeOf(gone), 'utf8') === '0\n', 3000), `still on hold, queued: ${isQueued}`);
      assert.ok(await until(() => existsSync(calls), 3000), `the empty slice stayed, queued: ${isQueued}`);
      assert.match(readFileSync(calls, 'utf8'), new RegExp(`^(--user stop ${empty}\n)+$`));
      assert.equal(readFileSync(freezeOf(living), 'utf8'), '1\n');
      run.kill();
      await run.exited;
    }
  });

  it('28h. WHEN a run of the version before holds a slot THEN it counts as a running run by the start in its slice name', async () => {
    const set = capped();
    const lock = join(set.dir, 'slot.1.lock');
    writeFileSync(lock, `100 build-run1x${Date.now() - 1000}.slice\n`);
    const other = spawn('flock', ['-o', lock, 'sleep', '30']);
    live.push(other);
    await sleep(200);
    const newest = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
  });

  // Two on hold beside the oldest, without the 10 s between two holds.
  async function holdTwo(set) {
    const oldest = await startSleeper(set.env);
    const middle = await startSleeper(set.env);
    const newest = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    rmSync(join(set.dir, 'last-hold'));
    assert.ok(await onHold(middle), middle.err);

    return { oldest, middle, newest };
  }

  it('28i. WHEN the oldest run ends THEN the held one that is now the oldest goes on, though a newer run goes, and stays so', async () => {
    const set = capped();
    const oldest = await startSleeper(set.env);
    const next = await startSleeper(set.env);
    await hold({ ...set.env, BUILD_CAPS: 'off' }, 60);
    setMemory(set, 1500);
    assert.ok(await onHold(next), next.err);
    rmSync(join(set.dir, 'last-hold')); // so that only its age keeps it from the next hold
    oldest.kill();
    await oldest.exited;
    assert.ok(await until(() => next.err.includes('goes on after'), 3000), 'the oldest run stayed on hold');
    await sleep(2500);
    assert.equal(frozen(next), false);
    assert.equal(next.err.match(/on hold, only/g).length, 1);
  });

  it('28j. WHEN there is room for one of two runs on hold THEN the second goes on 10 s after the first', async () => {
    const set = capped();
    const { middle, newest } = await holdTwo(set);
    setMemory(set, 4096);
    assert.ok(await until(() => middle.err.includes('goes on after'), 3000), middle.err);
    const wentOnAt = Date.now();
    assert.ok(await until(() => newest.err.includes('goes on after'), 14000), 'the second one never went on');
    assert.ok(Date.now() - wentOnAt >= 8000, `the second one went on after ${Date.now() - wentOnAt} ms`);
  });

  it('28k. WHEN memory runs out with two runs on hold THEN the newest stops, and the other one 10 s later', async () => {
    const set = capped();
    const { oldest, middle, newest } = await holdTwo(set);
    setMemory(set, 900);
    assert.equal(await exitOf(newest, 8000), 75);
    const stoppedAt = Date.now();
    assert.equal(await exitOf(middle, 16000), 75);
    // The first stop was decided up to 1 s before its exit.
    assert.ok(Date.now() - stoppedAt >= 8000, `the second stop came after ${Date.now() - stoppedAt} ms`);
    assert.ok(childRuns(oldest.pid, 'sleep 60'), 'the oldest run died');
  });

  it('28l. WHEN nobody reads the stderr of a run that goes on hold THEN the holds of the others still work', async () => {
    const set = capped();
    await startSleeper(set.env);
    const middle = await startSleeper(set.env);
    const stderr = fullPipe(set.dir);
    const newest = start(set.env, ['sh', '-c', 'cat /proc/self/cgroup; exec sleep 60'], undefined, false, stderr);
    assert.ok(await until(() => sliceIn(newest.out), 4000), 'CMD never ran');
    setMemory(set, 1500);
    assert.ok(await until(() => frozen(newest), 5000), 'the write to the full pipe kept it from its hold');
    rmSync(join(set.dir, 'last-hold'));
    assert.ok(await onHold(middle), 'hold.lock never came free');
    closeSync(stderr);
  });

  it('28m. WHEN a line is written under a lock THEN the writer, which can outlive build-slot, has none of the locks', () => {
    const { dir } = fresh();
    const script = `for lock in afd lfd sfd; do exec {fd}>"$dir/$lock.lock"; printf -v "$lock" %s "$fd"; done
      timeout() { for fd in /proc/"$BASHPID"/fd/*; do readlink "$fd" || true; done; }
      tell hi 2>&1; readlink /proc/$$/fd/"$lfd"`;
    assert.deepEqual(inScript(dir, 100, script).match(/\w+\.lock/g), ['lfd.lock']);
  });

  it('28n. WHEN a run is stopped with 75 THEN its use is recorded only above its estimate, whatever its CMD exits with', async () => {
    const script = `trap 'exit 0' TERM; cat /proc/self/cgroup; python3 -c "import time; b=bytearray(60*1024*1024); print('full', flush=True); time.sleep(60)" & wait`;
    const words = ['sh', '-c', script];
    const key = inScript(root, 500, `cd '${process.cwd()}'; read_key "$(run_size ${quoted(words)})"; echo "$key"`);
    for (const [known, isRecorded] of [[10, true], [200, false]]) {
      const set = capped({ BUILD_CAP_MB: '500' });
      writeFileSync(join(set.dir, 'history'), `${known} ${key}\n`);
      await startSleeper(set.env);
      const newest = start(set.env, words);
      assert.ok(await until(() => newest.out.includes('full'), 5000), newest.err);
      setMemory(set, 1500);
      assert.ok(await onHold(newest), newest.err);
      setMemory(set, 900);
      assert.equal(await exitOf(newest, 8000), 75);
      const recorded = history(set.dir).slice(1);
      assert.equal(recorded.length, isRecorded ? 1 : 0, recorded.join());
      if (isRecorded) assert.ok(usedMb(recorded[0]) >= 60 && recorded[0].endsWith(` ${key}`), recorded[0]);
    }
  });

  it('28o. WHEN a run was on hold and then fails THEN it ends with 75 and says why; exit 0, its own cap and a signal keep their code', async () => {
    // Gets its answer in time, but a hold makes it see that after its limit of 3 s.
    const waits = 'now() { date +%s%3N; }; from=$(now); until [ -e "$BUILD_SLOT_DIR/answer" ]; do sleep 0.05; done';
    const afterHold = async (script, signal) => {
      const set = capped();
      await startSleeper(set.env);
      const from = Date.now();
      const newest = await startSleeper(set.env, `${waits}; ${script}`);
      setMemory(set, 1500);
      assert.ok(await onHold(newest), newest.err);
      writeFileSync(join(set.dir, 'answer'), '');
      await sleep(Math.max(0, from + 4000 - Date.now()));
      setMemory(set, 4096);
      assert.ok(await until(() => newest.err.includes('goes on after'), 3000), newest.err);
      if (signal) newest.kill(signal);

      return { code: await exitOf(newest, 6000), err: newest.err, used: history(set.dir) };
    };
    const [late, fine, over, ended] = await Promise.all([
      afterHold('[ $(($(now) - from)) -lt 3000 ] || exit 1'),
      afterHold('exit 0'),
      afterHold(`exec python3 -c '${EAT_300M}'`),
      afterHold('exec sleep 60', 'SIGTERM'),
    ]);
    assert.equal(late.code, 75, late.err);
    assert.match(late.err, /^build-slot: failed with exit code 1, but it was on hold for [1-9]\d* s, so the failure may come from the pause\. Run it again$/m);
    assert.deepEqual(late.used, [], 'a failed run under its estimate was recorded');
    assert.deepEqual([fine.code, over.code, ended.code], [0, 137, 143]);
    assert.match(over.err, /hit its hard cap of 100 MB/);
    assert.doesNotMatch(fine.err + over.err + ended.err, /may come from the pause/);
  });

  it('28p. WHEN hold.lock cannot be opened THEN build-slot stays with its CMD, puts nothing on hold, and lets a held one go on', async () => {
    const lockOf = (set) => join(set.dir, 'hold.lock');
    const never = capped();
    mkdirSync(lockOf(never));
    await startSleeper(never.env);
    const running = await startSleeper(never.env);
    setMemory(never, 1500);
    await sleep(2500);
    assert.deepEqual([running.exitCode, running.err], [null, '']);

    const set = capped();
    await startSleeper(set.env);
    const held = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.ok(await onHold(held), held.err);
    rmSync(lockOf(set));
    mkdirSync(lockOf(set));
    assert.ok(await until(() => held.err.includes('goes on after'), 4000), `still on hold: ${held.err}`);
    assert.match(held.err, /^build-slot: goes on after \d+ s, cannot open \S+\/hold\.lock$/m);
    assert.deepEqual([frozen(held), held.exitCode], [false, null]);
  });

  it('28q. WHEN hold.lock never comes free THEN a hold still ends at its limit', async () => {
    const set = capped({ BUILD_HOLD_MAX_S: '3' });
    await startSleeper(set.env);
    const newest = await startSleeper(set.env);
    setMemory(set, 1500);
    assert.ok(await onHold(newest), newest.err);
    live.push(spawn('flock', ['-o', join(set.dir, 'hold.lock'), 'sleep', '30']));
    assert.equal(await exitOf(newest, 9000), 75, newest.err);
  });

  it('28r. WHEN the freeze fails THEN the run is not on hold and says nothing; WHEN only its stamp fails THEN it is', () => {
    const { dir, meminfo } = fresh();
    writeFileSync(meminfo, meminfoText(1500, 65536));
    mkdirSync(join(dir, 'own'));
    const watch = (freeze, stamp) => {
      rmSync(join(dir, 'own', 'cgroup.freeze'), { force: true });
      rmSync(join(dir, 'last-hold'), { force: true });
      symlinkSync(freeze, join(dir, 'own', 'cgroup.freeze'));
      symlinkSync(stamp, join(dir, 'last-hold'));

      return inScript(dir, 100, `stamp_ms() { echo 0; }; sweep_slices() { :; } # a read of /dev/full never ends
        read_runs() { newest_going='2 own' oldest='1 other' going=2; }
        slices='${dir}' slice=own admitted=2 meminfo='${meminfo}' hold_mb=2048 stop_mb=1024 hold_max_ms=600000
        { watch_run || true; } 2>&1; echo "held \${held_at:+yes}"`);
    };
    const file = join(dir, 'written');
    assert.equal(watch('/dev/full', file), 'held');
    assert.equal(watch(file, '/dev/full'), 'build-slot: on hold, only 1.4 GB of memory free; goes on when there is room\nheld yes');
    assert.equal(readFileSync(file, 'utf8'), '1\n');
  });

  it('28s. WHEN build-slot leads a group with others in it THEN a stop to free memory ends only CMD', async () => {
    const set = capped();
    await startSleeper(set.env);
    const script = `cat /proc/self/cgroup; trap 'echo cleaned; exit 9' TERM; sleep 60 & wait`;
    // Job control: the pipeline is a group of its own, led by build-slot.
    const pipeline = `set -m; '${SCRIPT}' sh -c "$CMD" 2> '${set.dir}/err' | tee '${set.dir}/log'; echo "codes \${PIPESTATUS[*]}"`;
    const shell = spawn('bash', ['-c', pipeline], { env: { ...set.env, CMD: script } });
    live.push(shell);
    let out = '';
    shell.stdout.on('data', (chunk) => { out += chunk; });
    assert.ok(await until(() => sliceIn(out), 4000), 'CMD never ran');
    started.push(Number(out.match(/build-run(\d+)x/)[1]));
    setMemory(set, 1500);
    assert.ok(await until(() => frozen({ out }), 4000), 'it never went on hold');
    setMemory(set, 900);
    assert.ok(await until(() => out.includes('codes'), 9000), 'it never stopped');
    assert.match(out, /^cleaned\ncodes 75 0$/m);
  });
});
