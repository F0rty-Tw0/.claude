import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'claude-resume');
const TZ = 'Europe/Copenhagen';
const SESSION = 'abcdef12-3456';
const UNIT = 'claude-resume-abcdef12';
const SUFFIX = ' Start any gate or build with run_in_background and wait with ~/.claude/scripts/await-exit <log> 260.';
const BARE_TOOLS = ['bash', 'env', 'date', 'mkdir', 'rm', 'cat', 'stat', 'head', 'cut', 'tr', 'nice', 'touch', 'printf', 'sed'];
// 2026-12-14 19:00 CET, and the noon before it.
const AT = 1797271200;
const LIMIT_AT = 1797163200;
const dir = mkdtempSync(join(tmpdir(), 'claude-resume-'));
// fire adds 10 to the niceness it starts with; cpu-lock already runs this suite at 19, the cap.
const startNice = Number(spawnSync('nice', { encoding: 'utf8' }).stdout);
const NICE = Math.min(startNice + 10, 19);

after(() => rmSync(dir, { recursive: true, force: true }));

const which = (tool) => spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim();

function stub(bin, name, body) {
  const file = join(bin, name);
  writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(file, 0o755);
}

// One case: a temp HOME, a stub bin/ that logs each call, and a work dir with a space.
function fresh({ systemctlExit = 0 } = {}) {
  const root = mkdtempSync(join(dir, 'case-'));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const work = join(root, 'w dir');
  const log = join(root, 'calls.log');
  for (const path of [home, bin, work]) mkdirSync(path);
  stub(bin, 'systemd-run', `echo "$0 $*" >> '${log}'`);
  stub(bin, 'systemctl', `echo "$0 $*" >> '${log}'\nexit ${systemctlExit}`);
  stub(bin, 'claude', `echo "$0 $* nice=$(nice) cwd=$PWD" >> '${log}'\necho 'claude ran'`);
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, TZ };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
  const stateFile = join(home, '.claude/state/resume', `${SESSION}.env`);

  return { root, home, bin, work, env, calls, stateFile };
}

// A PATH of symlinks to the listed tools only, so the machine's systemd-run is out of reach.
function bare(root, extra) {
  const bin = mkdtempSync(join(root, 'bare-'));
  for (const tool of BARE_TOOLS) symlinkSync(which(tool), join(bin, tool));
  for (const [name, target] of Object.entries(extra)) symlinkSync(target, join(bin, name));

  return bin;
}

function cr(env, ...args) {
  return spawnSync(SCRIPT, args, { env, encoding: 'utf8' });
}

const when = (now, text) => cr({ HOME: dir, PATH: process.env.PATH, TZ, CLAUDE_RESUME_NOW: String(now) }, 'when', '--reset-text', text);

function arm(c, { handoff, now = LIMIT_AT, transcript = join(c.root, 't.jsonl') } = {}) {
  const extra = handoff === undefined ? [] : ['--handoff', handoff];
  const env = { ...c.env, CLAUDE_RESUME_NOW: String(now) };

  return cr(env, 'arm', '--session', SESSION, '--cwd', c.work, '--transcript', transcript, '--at', String(AT), ...extra);
}

// A transcript whose mtime is LIMIT_AT + offset seconds.
function transcriptAt(c, offset) {
  const file = join(c.root, 't.jsonl');
  writeFileSync(file, '{}\n');
  utimesSync(file, LIMIT_AT + offset, LIMIT_AT + offset);

  return file;
}

function sourced(file) {
  const read = spawnSync('bash', ['-c', 'source "$1"; printf "%s\\n" "$CWD" "$AT" "$CLAUDE_BIN"', '_', file], { encoding: 'utf8' });

  return read.stdout.split('\n').slice(0, 3);
}

describe('claude-resume', () => {
  it('when: a dated text this year', () => {
    const out = when(1795176000, 'resets Nov 23, 7pm (Europe/Copenhagen)');
    assert.equal(out.stdout, '1795456800\n');
  });

  it('when: late-December text naming early January → next year (Review Focus 4)', () => {
    const out = when(1798459200, 'resets Jan 2, 7pm (Europe/Copenhagen)');
    assert.equal(out.stdout, '1798912800\n');
  });

  it('when: time-only text, today if ahead, else tomorrow; minutes parse', () => {
    assert.equal(when(1797163200, 'resets 7pm (Europe/Copenhagen)').stdout, '1797184800\n');
    assert.equal(when(1797190200, 'resets 7pm (Europe/Copenhagen)').stdout, '1797271200\n');
    assert.equal(when(1797163200, 'resets Dec 14, 6:30am (Europe/Copenhagen)').stdout, '1797226200\n');
  });

  it('when: no match → exit 2', () => {
    assert.equal(when(1797163200, 'resets soon').status, 2);
  });

  it('arm: systemd-run argv with the arming PATH, state file with CLAUDE_BIN, printed line', () => {
    const c = fresh();
    const out = cr(c.env, 'arm', '--session', SESSION, '--cwd', '/w dir', '--transcript', '/w/t.jsonl', '--at', String(AT), '--handoff', '~/.claude/handoffs/h.md');
    assert.equal(out.status, 0, out.stderr);
    assert.equal(out.stdout, `armed ${UNIT} ${AT}\n`);
    const runLine = `${c.bin}/systemd-run --user --unit=${UNIT} --setenv=PATH=${c.env.PATH} --on-calendar=2026-12-14 19:05:00 --timer-property=AccuracySec=30s -- ${SCRIPT} fire --session ${SESSION}`;
    const stopLine = `${c.bin}/systemctl --user stop ${UNIT}.timer`;
    // An earlier timer for the same session goes first, so a re-arm for a new reset can reuse the unit name.
    assert.equal(c.calls(), `${stopLine}\n${runLine}\n`);
    assert.deepEqual(sourced(c.stateFile), ['/w dir', String(AT), `${c.bin}/claude`]);
  });

  it('arm: exit 3 without systemd-run; exit 3 when claude is not on PATH', () => {
    const c = fresh();
    const noSystemd = cr({ ...c.env, PATH: bare(c.root, { claude: join(c.bin, 'claude') }) }, 'arm', '--session', SESSION, '--cwd', c.work, '--transcript', '/t', '--at', String(AT));
    assert.equal(noSystemd.status, 3);
    assert.equal(noSystemd.stderr, 'claude-resume: no systemd-run\n');

    const noClaude = cr({ ...c.env, PATH: bare(c.root, { 'systemd-run': join(c.bin, 'systemd-run') }) }, 'arm', '--session', SESSION, '--cwd', c.work, '--transcript', '/t', '--at', String(AT));
    assert.equal(noClaude.status, 3);
    assert.equal(noClaude.stderr, 'claude-resume: claude not on PATH\n');
    assert.equal(existsSync(c.stateFile), false);
  });

  it('fire: does nothing when cancelled, when the off-file exists, or when the transcript moved', () => {
    const cancelled = fresh();
    assert.equal(cr(cancelled.env, 'fire', '--session', SESSION).status, 0);
    assert.equal(cancelled.calls(), '');

    const off = fresh();
    assert.equal(arm(off, { transcript: transcriptAt(off, 30) }).status, 0);
    writeFileSync(join(off.home, '.claude/state/auto-resume.off'), '');
    assert.equal(cr(off.env, 'fire', '--session', SESSION).status, 0);
    assert.doesNotMatch(off.calls(), /claude /);
    assert.equal(existsSync(off.stateFile), true);

    const moved = fresh();
    assert.equal(arm(moved, { transcript: transcriptAt(moved, 61) }).status, 0);
    assert.equal(cr(moved.env, 'fire', '--session', SESSION).status, 0);
    assert.doesNotMatch(moved.calls(), /claude /);
  });

  it('fire: runs claude -p with the handoff prompt, or --resume with the resume text, once', () => {
    const handoff = fresh();
    assert.equal(arm(handoff, { handoff: 'H', transcript: transcriptAt(handoff, 30) }).status, 0);
    const fired = cr(handoff.env, 'fire', '--session', SESSION);
    assert.equal(fired.status, 0, fired.stderr);
    const prompt = `Continue from the handoff in H: read it, run its Verify command, then do its Next step.${SUFFIX}`;
    assert.ok(handoff.calls().includes(`${handoff.bin}/claude -p ${prompt} nice=${NICE} cwd=${handoff.work}\n`), handoff.calls());
    assert.equal(readFileSync(join(handoff.home, '.cache/claude-resume', `${UNIT}.log`), 'utf8'), 'claude ran\n');
    assert.equal(existsSync(handoff.stateFile), false);
    const before = handoff.calls();
    assert.equal(cr(handoff.env, 'fire', '--session', SESSION).status, 0);
    assert.equal(handoff.calls(), before);

    const resume = fresh();
    assert.equal(arm(resume, { transcript: transcriptAt(resume, 30) }).status, 0);
    assert.equal(cr(resume.env, 'fire', '--session', SESSION).status, 0);
    const line = resume.calls().split('\n').find((call) => call.startsWith(`${resume.bin}/claude `));
    assert.ok(line.startsWith(`${resume.bin}/claude --resume ${SESSION} -p The usage limit has reset (hit at 13:00). `), line);
    assert.ok(line.endsWith(`${SUFFIX} nice=${NICE} cwd=${resume.work}`), line);
  });

  it('fire: uses CLAUDE_BIN from the state file when PATH lacks the stub (as under systemd)', () => {
    const c = fresh();
    assert.equal(arm(c, { transcript: transcriptAt(c, 30) }).status, 0);
    const fired = cr({ ...c.env, PATH: '/usr/bin:/bin' }, 'fire', '--session', SESSION);
    assert.equal(fired.status, 0, fired.stderr);
    assert.match(c.calls(), new RegExp(`^${c.bin}/claude --resume ${SESSION} -p `, 'm'));
  });

  it('cancel: stops the timer unit and removes the state file; a missing unit is fine', () => {
    const c = fresh();
    assert.equal(arm(c).status, 0);
    assert.equal(cr(c.env, 'cancel', '--session', SESSION).status, 0);
    assert.ok(c.calls().endsWith(`${c.bin}/systemctl --user stop ${UNIT}.timer\n`), c.calls());
    assert.equal(existsSync(c.stateFile), false);

    const missing = fresh({ systemctlExit: 5 });
    assert.equal(cr(missing.env, 'cancel', '--session', SESSION).status, 0);
  });
});
