import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const LOCK_SCRIPT = join(import.meta.dirname, 'cpu-lock');
const dir = mkdtempSync(join(tmpdir(), 'cpu-lock-'));
// Own slice: the memory cases must not lower the ceiling of real jobs.
const SLICE = `cpulocktest${process.pid}.slice`;
// CPU_LOCK_HELD dropped: a suite run under `cpu-lock gate` would otherwise mark every call as nested.
// Slot env dropped too: a suite run under cpu-lock gate inherits BUILD_SLOT_HELD and would bypass the slots.
const { CPU_LOCK_HELD, BUILD_SLOT_HELD, BUILD_SLOT_OFF, BUILD_SLOT_CAPPED, BUILD_CAPS, BUILD_CAP_MB, RUN_SIZE, DBUS_SESSION_BUS_ADDRESS, ...outer } = process.env;
// DBUS_SESSION_BUS_ADDRESS dropped too: it is off inside a capped run, and a test here checks that cpu-lock turns it off.
// Own slot dir: without it the 1-3 s timeouts would queue behind the real ~/.cache/build-slot.
// Missing meminfo and CPU files skip those checks: on a busy machine every case would queue and time out.
const env = { ...outer, CPU_LOCK_FILE: join(dir, 'l.lock'), BUILD_SLOT_DIR: join(dir, 'slots'), BUILD_GAP_S: '0', BUILD_SLOT_MEMINFO: join(dir, 'no-meminfo'), BUILD_SLOT_CPUSTAT: join(dir, 'no-stat'), BUILD_CAPS: 'off', CPU_LOCK_SLICE: SLICE };
const noUserManager = spawnSync('systemctl', ['--user', 'show', '-p', 'Version'], { stdio: 'ignore' }).status !== 0 && 'no systemd user manager';
const call = (secs, ...args) => spawnSync('timeout', [String(secs), LOCK_SCRIPT, ...args], { env, encoding: 'utf8' });
// 1 s for calls that must block; 3 s for calls that must finish, so a slow start under load is no flake.
const run = (...args) => call(1, ...args);
const runOk = (...args) => call(3, ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const held = () => spawnSync('flock', ['-n', '-x', env.CPU_LOCK_FILE, 'true']).status !== 0;
const flocks = () => spawnSync('pgrep', ['-a', '-x', 'flock'], { encoding: 'utf8' }).stdout;
// The gate's own `flock -o` must be running too: cpu-lock's brief `flock -n` probe alone can read as held.
const gateHolds = () => flocks().includes(`flock -o -s ${env.CPU_LOCK_FILE}`) && held();
async function untilHeld() {
  for (let tries = 0; tries < 100 && !gateHolds(); tries++) await sleep(20);
  assert.ok(gateHolds(), 'the gate never took the lock');
}
const benchWaits = () => flocks().includes(`flock -o -x ${env.CPU_LOCK_FILE}`);
async function untilBenchWaits() {
  for (let tries = 0; tries < 100 && !benchWaits(); tries++) await sleep(20);
  assert.ok(benchWaits(), 'the bench never queued for the lock');
}
const exitOf = (child) => new Promise((resolve) => child.on('exit', resolve));
// unref: a pending bound must not keep the test process alive after the child exited.
const timedOut = (ms) => new Promise((resolve) => setTimeout(resolve, ms, 'timed out').unref());
async function untilQueued(child) {
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  for (let tries = 0; tries < 150 && !/build-slot: queued/.test(stderr); tries++) await sleep(20);
  assert.match(stderr, /build-slot: queued/, 'the gate never queued for a build slot');
}
const hasUserSystemd = spawnSync('systemctl', ['--user', 'show', '--value', '-p', 'ControlGroup', '--', '-.slice']).status === 0;
// Prints the cap of the slice that CMD runs in.
const READ_CAP = 'cat "/sys/fs/cgroup$(sed "s|^0::\\(.*\\.slice\\)/.*|\\1|" /proc/self/cgroup)/memory.max"';
const stampMs = (name) => Number(readFileSync(join(dir, name), 'utf8'));

describe('cpu-lock', () => {
  after(() => {
    rmSync(dir, { recursive: true, force: true });
    spawnSync('systemctl', ['--user', 'stop', SLICE], { stdio: 'ignore' });
    spawnSync('systemctl', ['--user', 'revert', SLICE], { stdio: 'ignore' });
  });

  it('WHEN a gate command runs THEN a second gate runs alongside and a bench waits, saying so', async () => {
    const gate = spawn(LOCK_SCRIPT, ['gate', 'sleep', '2'], { env });
    await untilHeld();
    assert.equal(runOk('gate', 'true').status, 0);
    const bench = run('bench', 'true');
    assert.equal(bench.status, 124);
    assert.match(bench.stderr, /waiting for the bench lock/);
    gate.kill();
  });

  it('WHEN a bench waits behind a gate THEN a new gate yields to it', async () => {
    const gate = spawn(LOCK_SCRIPT, ['gate', 'sleep', '3'], { env });
    await untilHeld();
    const bench = spawn(LOCK_SCRIPT, ['bench', 'true'], { env });
    await untilBenchWaits();
    const late = run('gate', 'true');
    assert.equal(late.status, 124);
    assert.match(late.stderr, /a bench holds or waits for the lock; gate yields/);
    gate.kill();
    bench.kill();
  });

  it('WHEN a gate runs a nested gate while a bench waits THEN the nested gate runs instead of deadlocking', async () => {
    const nestedCall = `sleep 1; timeout 3 ${LOCK_SCRIPT} gate echo nested-ran`;
    const outerGate = spawn(LOCK_SCRIPT, ['gate', 'bash', '-c', nestedCall], { env });
    let stdout = '';
    outerGate.stdout.on('data', (chunk) => { stdout += chunk; });
    const exited = new Promise((resolve) => outerGate.on('exit', resolve));
    await untilHeld();
    const bench = spawn(LOCK_SCRIPT, ['bench', 'true'], { env });
    await untilBenchWaits();
    assert.equal(await exited, 0);
    assert.equal(stdout.trim(), 'nested-ran');
    bench.kill();
  });

  it('WHEN a gate command exits leaving a background child THEN the lock is free for a bench', async () => {
    // stdio ignored: an inherited pipe would make spawnSync wait for the child too.
    spawnSync(LOCK_SCRIPT, ['gate', 'bash', '-c', 'sleep 2 & true'], { env, stdio: 'ignore' });
    assert.equal(runOk('bench', 'true').status, 0);
    await sleep(2000);
  });

  it('WHEN flock is not installed THEN the command runs unlocked with its own exit code', () => {
    const noFlock = { CPU_LOCK_FILE: env.CPU_LOCK_FILE, PATH: dir };
    const result = spawnSync('/bin/bash', [LOCK_SCRIPT, 'gate', process.execPath, '-e', 'process.stdout.write("ran"); process.exit(3)'], { env: noFlock, encoding: 'utf8' });
    assert.deepEqual([result.status, result.stdout], [3, 'ran']);
  });

  it('WHEN flock is not installed THEN the command runs unlocked and says so', () => {
    const bin = mkdtempSync(join(tmpdir(), 'nobin-'));
    after(() => rmSync(bin, { recursive: true, force: true }));
    symlinkSync(spawnSync('which', ['bash'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'bash'));
    const r = spawnSync(LOCK_SCRIPT, ['gate', '/bin/echo', 'hi'], { env: { PATH: bin, HOME: bin }, encoding: 'utf8' }); // cpu-lock:8 reads $HOME under set -u
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), 'hi');
    assert.match(r.stderr, /flock not found, running unlocked/);
  });

  it('WHEN a gate runs THEN CMD holds a build slot', () => {
    assert.equal(runOk('gate', 'sh', '-c', 'echo $BUILD_SLOT_HELD').stdout.trim(), '1');
  }); // red before the change: prints ''

  it('WHEN a gate is nested (CPU_LOCK_HELD=1) THEN it takes no slot', () => {
    const r = spawnSync('timeout', ['3', LOCK_SCRIPT, 'gate', 'sh', '-c', 'echo $BUILD_SLOT_HELD'], { env: { ...env, CPU_LOCK_HELD: '1' }, encoding: 'utf8' });
    assert.equal(r.stdout.trim(), '');
  }); // pin: green before and after; kills a re-entry test that ignores CPU_LOCK_HELD

  it('WHEN BUILD_SLOT_OFF=1 THEN the gate runs CMD without a slot', () => {
    const r = spawnSync('timeout', ['3', LOCK_SCRIPT, 'gate', 'sh', '-c', 'echo ran$BUILD_SLOT_HELD'], { env: { ...env, BUILD_SLOT_OFF: '1' }, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout.trim()], [0, 'ran']);
  }); // red without the BUILD_SLOT_OFF clause: cpu-lock and build-slot exec each other until the timeout (124)

  it('WHEN a gate is queued for a slot while a bench waits THEN CMD starts only after the bench ran', async () => {
    const roomForOne = join(dir, 'room-for-one');
    writeFileSync(roomForOne, 'MemAvailable: 7340032 kB\n');
    const slotEnv = { ...env, BUILD_SLOT_MEMINFO: roomForOne };
    const first = spawn(LOCK_SCRIPT, ['gate', 'sleep', '3'], { env: slotEnv });
    const firstExit = exitOf(first);
    await untilHeld();
    const queued = spawn(LOCK_SCRIPT, ['gate', 'sh', '-c', `date +%s%3N > ${join(dir, 'b.start')}`], { env: slotEnv });
    const queuedExit = exitOf(queued);
    await untilQueued(queued);
    const bench = spawn('flock', ['-o', '-x', env.CPU_LOCK_FILE, 'sh', '-c', `sleep 1; date +%s%3N > ${join(dir, 'bench.end')}`]);
    const benchExit = exitOf(bench);
    await untilBenchWaits();
    const status = await Promise.race([queuedExit, timedOut(15000)]);

    assert.equal(status, 0);
    assert.ok(stampMs('b.start') >= stampMs('bench.end'), 'the queued gate ran before the bench finished');
    await Promise.all([benchExit, firstExit]);
  }); // red before the change: B never queues (no slots), the queued wait times out

  it('WHEN a gate or a bench runs without a cap of its own THEN CMD is in the shared slice, outside the scope of its caller', { skip: noUserManager }, () => {
    for (const mode of ['gate', 'bench']) assert.match(runOk(mode, 'cat', '/proc/self/cgroup').stdout, new RegExp(`/${SLICE}/`), mode);
    const leftover = spawnSync(LOCK_SCRIPT, ['bench', 'cat', '/proc/self/cgroup'], { env: { ...env, BUILD_SLOT_CAPPED: '1' }, encoding: 'utf8' });
    assert.match(leftover.stdout, new RegExp(`/${SLICE}/`), 'inherited BUILD_SLOT_CAPPED');
  });

  it('WHEN a gate or a bench runs in the shared slice THEN CMD has no session bus, over which Chrome would leave the slice', { skip: noUserManager }, () => {
    for (const mode of ['gate', 'bench']) assert.equal(runOk(mode, 'sh', '-c', 'echo "$DBUS_SESSION_BUS_ADDRESS"').stdout, 'disabled:\n', mode);
  });

  it('WHEN a gate or a bench runs THEN Nx leaves no daemon and no copy of its binary behind, unless the caller wants them', () => {
    const seen = 'echo "$NX_DAEMON $NX_SKIP_NATIVE_FILE_CACHE"';
    const { NX_DAEMON, NX_SKIP_NATIVE_FILE_CACHE, ...plain } = env;
    const wanted = { ...plain, NX_DAEMON: 'true', NX_SKIP_NATIVE_FILE_CACHE: 'false' };
    for (const mode of ['gate', 'bench']) {
      const printed = (given) => spawnSync('timeout', ['3', LOCK_SCRIPT, mode, 'sh', '-c', seen], { env: given, encoding: 'utf8' }).stdout.trim();
      assert.equal(printed(plain), 'false true', mode);
      assert.equal(printed(wanted), 'true false', mode);
    }
  });

  it('WHEN CMD outgrows the memory ceiling THEN only CMD is killed and its caller goes on', { skip: noUserManager }, () => {
    const grow = `${LOCK_SCRIPT} gate ${process.execPath} -e 'Buffer.alloc(600 * 1024 * 1024, 1); console.log("survived")'; echo "caller alive, exit $?"`;
    const r = spawnSync('timeout', ['10', 'bash', '-c', grow], { env: { ...env, CPU_LOCK_MEM_MAX: '300M', CPU_LOCK_SWAP_MAX: '0' }, encoding: 'utf8' });
    assert.doesNotMatch(r.stdout, /survived/);
    assert.match(r.stdout, /caller alive, exit 1(37|43)/);
  });

  it('WHEN no ceiling is given THEN it is 60% of RAM; a later override wins, also after the slice stopped', { skip: noUserManager }, () => {
    const ceiling = () => Number(spawnSync('systemctl', ['--user', 'show', SLICE, '-p', 'MemoryMax', '--value'], { encoding: 'utf8' }).stdout);
    const { CPU_LOCK_MEM_MAX, ...plain } = env;
    spawnSync(LOCK_SCRIPT, ['gate', 'true'], { env: plain });
    assert.ok(Math.abs(ceiling() / totalmem() - 0.6) < 0.01, `ceiling is ${ceiling()}`);
    spawnSync('systemctl', ['--user', 'stop', SLICE]);
    spawnSync(LOCK_SCRIPT, ['gate', 'true'], { env: { ...env, CPU_LOCK_MEM_MAX: '300M' } });
    assert.equal(ceiling(), 300 * 1024 * 1024);
  });

  it('WHEN the caller of a bench is stopped THEN the lock stays taken for as long as CMD runs', { skip: noUserManager }, async () => {
    const terminal = `cpulocktest-terminal-${process.pid}.scope`;
    const bench = spawn('systemd-run', ['--user', '--scope', '-q', '--collect', `--unit=${terminal}`, LOCK_SCRIPT, 'bench', 'sleep', '2'], { env });
    const exited = exitOf(bench);
    await untilBenchWaits();
    await sleep(200);
    spawnSync('systemctl', ['--user', 'stop', terminal]);
    assert.ok(held(), 'CMD outlived its lock');
    await exited;
  }); // red on the first version: flock sat in the scope of the terminal, CMD in its own

  it('WHEN CMD holds dollar signs THEN it reaches the shell exactly as typed', () => {
    const script = 'dir=/safe; echo "${dir}/x $dir ${REF}"; [ "$$" -gt 1 ] && echo pid-ok';
    for (const mode of ['gate', 'bench']) {
      const r = spawnSync('timeout', ['3', LOCK_SCRIPT, mode, 'bash', '-c', script], { env: { ...env, REF: '$(echo injected)' }, encoding: 'utf8' });
      assert.equal(r.stdout, '/safe/x /safe $(echo injected)\npid-ok\n', mode);
    }
  }); // red on the first version: systemd-run expanded ${dir} to nothing, so "${dir}/*" became "/*"

  it('WHEN CMD holds a secret THEN the scope description, which systemd logs, does not', { skip: noUserManager }, () => {
    const r = runOk('gate', 'sh', '-c', ': canary-secret; systemctl --user show -p Description --value "$(sed "s#.*/##" /proc/self/cgroup)"');
    assert.equal(r.stdout.trim(), 'cpu-lock gate');
  });

  it('WHEN a call is nested THEN it stays in the scope of its parent', { skip: noUserManager }, () => {
    const [parent, nested] = runOk('gate', 'sh', '-c', `cat /proc/self/cgroup; ${LOCK_SCRIPT} gate cat /proc/self/cgroup`).stdout.trim().split('\n');
    assert.match(parent, new RegExp(`/${SLICE}/`));
    assert.equal(nested, parent);
  });

  it('WHEN the ceiling cannot be set THEN CMD runs without one and cpu-lock says so', { skip: noUserManager }, () => {
    const r = spawnSync('timeout', ['3', LOCK_SCRIPT, 'gate', 'echo', 'ran'], { env: { ...env, CPU_LOCK_MEM_MAX: '18GB' }, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout.trim()], [0, 'ran']);
    assert.match(r.stderr, /running without a memory ceiling/);
  });

  it('WHEN there is no systemd user manager THEN CMD still runs, with its own exit code', () => {
    const r = spawnSync('timeout', ['3', LOCK_SCRIPT, 'gate', 'sh', '-c', 'echo ran; exit 3'], { env: { ...env, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/none` }, encoding: 'utf8' });
    assert.deepEqual([r.status, r.stdout.trim()], [3, 'ran']);
  });

  it('WHEN a gate or a bench has a cap of its own THEN it stays in that slice, unnamed in the journal, and the ceiling is set all the same', { skip: noUserManager }, () => {
    const { BUILD_CAPS: off, ...cappedEnv } = env;
    const seen = ': canary-secret; cat /proc/self/cgroup; systemctl --user show -p Description --value "$(sed "s#.*/##" /proc/self/cgroup)"';
    for (const mode of ['gate', 'bench']) {
      spawnSync('systemctl', ['--user', 'stop', SLICE]);
      const r = spawnSync('timeout', ['5', LOCK_SCRIPT, mode, 'sh', '-c', seen], { env: { ...cappedEnv, BUILD_CAP_MB: '100', CPU_LOCK_MEM_MAX: '300M' }, encoding: 'utf8' });
      const [cgroup, description] = r.stdout.trim().split('\n');
      assert.match(cgroup, /\/build-run\d+x\d+\.slice\/[^/]+$/, mode);
      assert.match(description, /^build-slot (normal|big)$/, mode);
      const ceiling = spawnSync('systemctl', ['--user', 'show', SLICE, '-p', 'MemoryMax', '--value'], { encoding: 'utf8' }).stdout.trim();
      assert.equal(ceiling, String(300 * 1024 * 1024), mode);
    }
  }); // red on a plain merge of the two: the scope of cpu-lock took a gate out of its cap

  it('WHEN a bench runs THEN it has the big cap, and keeps the niceness and job settings of the caller', { skip: !hasUserSystemd }, () => {
    const { BUILD_CAPS: off, ...cappedEnv } = env;
    const seen = `${READ_CAP}; echo "$(nice) [$BUILD_JOBS$CARGO_BUILD_JOBS$NEXTEST_TEST_THREADS$BUILD_SLOT_HELD]"`;
    const plain = spawnSync('nice', { encoding: 'utf8' }).stdout.trim();
    const inherited = [env.BUILD_JOBS, env.CARGO_BUILD_JOBS, env.NEXTEST_TEST_THREADS].join('');
    const bench = spawnSync('timeout', ['3', LOCK_SCRIPT, 'bench', 'bash', '-c', seen], { env: cappedEnv, encoding: 'utf8' });
    assert.equal(bench.stderr, '');
    assert.equal(bench.stdout, `${11 * 1024 ** 3}\n${plain} [${inherited}]\n`);
  });
});
