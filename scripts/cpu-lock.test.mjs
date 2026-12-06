import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const LOCK_SCRIPT = join(import.meta.dirname, 'cpu-lock');
const dir = mkdtempSync(join(tmpdir(), 'cpu-lock-'));
// CPU_LOCK_HELD dropped: a suite run under `cpu-lock gate` would otherwise mark every call as nested.
const { CPU_LOCK_HELD, ...outer } = process.env;
const env = { ...outer, CPU_LOCK_FILE: join(dir, 'l.lock') };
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

describe('cpu-lock', () => {
  after(() => rmSync(dir, { recursive: true, force: true }));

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
});
