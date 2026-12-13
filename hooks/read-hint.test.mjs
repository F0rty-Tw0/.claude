import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { readTargets, eligible } = createRequire(import.meta.url)('./read-hint.js');

const reads = [
  ['cat a.ts', ['a.ts']],
  ['sed -n 1,80p a.ts && grep x a.ts', ['a.ts']],
  ['head -n 20 src/a.ts | grep x', ['src/a.ts']],
  ['tail -50 log.txt', ['log.txt']],
  ['cd x && cat "my file.ts"', ['my file.ts']],
  ['sed -n 1,5p a.ts b.ts', ['a.ts', 'b.ts']],
  ['cat a.ts 2>/dev/null', ['a.ts']],
  ['cat a.ts 2>&1', ['a.ts']],
  ['cat < a.ts', ['a.ts']],
  ['tail -n +10 a.ts', ['a.ts']],
  ["sed -e 's/x/y/' a.ts", ['a.ts']],
  ["sed --expression='s/x/y/' a.ts", ['a.ts']],
  ['cat a.ts &', ['a.ts']],
  ['cat a.ts # comment', ['a.ts']],
  ['rtk proxy cat a.ts', ['a.ts']],
  ['rtk cat a.ts', ['a.ts']],
  ['sudo cat a.ts', ['a.ts']],
  ['LC_ALL=C cat a.ts', ['a.ts']],
  ['cat a.ts; head a.ts', ['a.ts']],
  ['cat a.ts >&2', ['a.ts']],
  ['head -c 1k a.ts', ['a.ts']],
  ['cat a.ts # c\nhead b.ts', ['a.ts', 'b.ts']],
  ['cat a.ts >; cat b.ts', ['b.ts']],
];
const notReads = [
  "cat <<EOF > file\nhi\nEOF", "cat <<'EOF' > a.ts\nhi\nEOF", "cat <<EOF\nhi\nEOF",
  "cat <<-EOF > run.sh\n\tcat config.json\n\tEOF",
  'cat a.ts > b.ts', 'cat a.ts >> b.ts', 'cat a.ts 1> b.ts', 'cat a.ts &> b.ts', 'cat a.ts >| b.ts',
  'cat a.ts >& out.txt', 'cat 3<a.ts',
  "sed -i 's/a/b/' a.ts", 'echo hi | tee a.ts',
  'git log | head -5', 'ls -la', 'cat -',
  'head -c 200 "$(readlink -f "$(command -v claude)")"', 'cat $(git rev-parse --show-toplevel)/x.ts', 'cat `pwd`/a.ts',
];
for (const [cmd, want] of reads) test(`reads: ${JSON.stringify(cmd)}`, () => assert.deepEqual(readTargets(cmd), want));
for (const cmd of notReads) test(`no hint: ${JSON.stringify(cmd)}`, () => assert.deepEqual(readTargets(cmd), []));
test('a huge command does not overflow the stack', () => assert.equal(readTargets(`cat ${'a '.repeat(5e5)}`).length, 1));

test('CLI never blocks and speaks only when something was read', () => {
  const run = (command) => spawnSync('node', [new URL('./read-hint.js', import.meta.url).pathname],
    { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' });
  const hit = run('sed -n 1,80p a.ts && grep x a.ts');
  assert.equal(hit.status, 0);
  assert.match(JSON.parse(hit.stdout).hookSpecificOutput.additionalContext, /a\.ts.*Read/s);
  const miss = run("cat <<EOF > f\nx\nEOF");
  assert.equal(miss.status, 0);
  assert.equal(miss.stdout, '');
  assert.equal(spawnSync('node', [new URL('./read-hint.js', import.meta.url).pathname], { input: 'not json' }).status, 0);
  const many = JSON.parse(run('cat f1.ts f2.ts f3.ts f4.ts').stdout).hookSpecificOutput.additionalContext;
  assert.match(many, /f1\.ts, f2\.ts, f3\.ts does not/);
  assert.doesNotMatch(many, /f4\.ts/);
});

const OPTS = { cwd: '/home/bob/r', home: '/home/bob', tmp: '/var/folders/T' };
const notEligible = ['$L/x.ts', 'gate.log', '~/.cache/pc2-run/gates/a.sh', '/tmp/claude-1000/x.md', 'out.jsonl',
  'src/*.ts', 'a[1].ts', '`pwd`/a.ts', 'run.log.3', 'shot.PNG', '/var/log/syslog', '/proc/1/status',
  '~/.claude/projects/-home-bob/memory/MEMORY.md', '~/.claude/shell-snapshots/s.sh', '/var/folders/T/x.ts'];
const isEligible = ['src/a.ts', '~/.claude/hooks/a.js', 'README.md', '/home/bob/r/a.ts', 'notes.txt', '../x/logbook.md', '/etc/hosts'];
for (const t of notEligible) test(`not eligible: ${t}`, () => assert.equal(eligible(t, OPTS), false));
for (const t of isEligible) test(`eligible: ${t}`, () => assert.equal(eligible(t, OPTS), true));

// CLI with state: each case gets its own READ_HINT_STATE_DIR and cwd; nothing touches ~/.claude/state.
const hint = (dir, input) => spawnSync('node', [new URL('./read-hint.js', import.meta.url).pathname],
  { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, READ_HINT_STATE_DIR: dir } }).stdout;
const withDir = (body) => {
  const dir = mkdtempSync(join(tmpdir(), 'read-hint-test-'));
  try { body(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const call = (command, extra = {}) => ({ session_id: 's1', cwd: '/r', tool_input: { command }, ...extra });
const DAY = 24 * 60 * 60 * 1000;

test('state: same session hints once per agent and path', () => withDir((dir) => {
  const input = call('cat a.ts');
  assert.match(hint(dir, input), /a\.ts/);
  assert.equal(hint(dir, input), '');
  assert.match(hint(dir, { ...input, agent_id: 'ag1' }), /a\.ts/);
}));
test('state: a relative and an absolute spelling of one file share a key', () => withDir((dir) => {
  assert.match(hint(dir, call('cat a.ts')), /a\.ts/);
  assert.equal(hint(dir, call('cat /r/a.ts')), '');
}));
test('state: no session_id or an unsafe one writes no file and hints every time', () => withDir((dir) => {
  const anonymous = { cwd: '/r', tool_input: { command: 'cat a.ts' } };
  assert.match(hint(dir, anonymous), /a\.ts/);
  assert.match(hint(dir, anonymous), /a\.ts/);
  assert.match(hint(dir, call('cat a.ts', { session_id: '../x' })), /a\.ts/);
  assert.match(hint(dir, call('cat a.ts', { session_id: '../x' })), /a\.ts/);
  assert.deepEqual(readdirSync(dir), []);
}));
test('state: an unreadable state file fails open and is left as is', () => withDir((dir) => {
  const file = join(dir, 'read-hint-s2.json');
  writeFileSync(file, 'not json');
  assert.match(hint(dir, call('cat a.ts', { session_id: 's2' })), /a\.ts/);
  assert.match(hint(dir, call('cat a.ts', { session_id: 's2' })), /a\.ts/);
  assert.equal(readFileSync(file, 'utf8'), 'not json');
}));
test('state: the first write of a new session prunes files older than 7 days', () => withDir((dir) => {
  const now = Date.now();
  writeFileSync(join(dir, 'read-hint-old.json'), '[]');
  writeFileSync(join(dir, 'read-hint-recent.json'), '[]');
  utimesSync(join(dir, 'read-hint-old.json'), new Date(now - 8 * DAY), new Date(now - 8 * DAY));
  utimesSync(join(dir, 'read-hint-recent.json'), new Date(now - DAY), new Date(now - DAY));
  assert.match(hint(dir, call('cat a.ts', { session_id: 's3' })), /a\.ts/);
  assert.deepEqual(readdirSync(dir).sort(), ['read-hint-recent.json', 'read-hint-s3.json']);
}));
test('CLI hints only eligible targets', () => withDir((dir) => {
  const context = JSON.parse(hint(dir, call('cat gate.log a.ts'))).hookSpecificOutput.additionalContext;
  assert.match(context, /a\.ts/);
  assert.doesNotMatch(context, /gate\.log/);
  assert.equal(hint(dir, call('tail -f /tmp/x.log')), '');
}));
