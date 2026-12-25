import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'wf-overrun');
const NOW = '2026-12-13T12:00:00.000Z';
const root = mkdtempSync(join(tmpdir(), 'wf-overrun-'));

// Spawned directly, not via node, so a missing script gives status null in every case.
const run = (args) => spawnSync(SCRIPT, args, { encoding: 'utf8' });

const minutesBefore = (iso, min) => new Date(Date.parse(iso) - min * 60000).toISOString();

const ago = (min) => minutesBefore(NOW, min);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freshDir = () => mkdtempSync(join(root, 'wf-'));

function journalLines(agents) {
  const started = agents.map((a) => JSON.stringify({ type: 'started', agentId: a.id, label: a.label }));
  const closed = agents.filter((a) => a.closedBy);
  const closings = closed.map((a) => JSON.stringify({ type: a.closedBy, agentId: a.id }));
  const lines = [JSON.stringify({ type: 'launched' }), ...started, ...closings];

  return `${lines.join('\n')}\n`;
}

function writeTranscript(dir, agent) {
  const message = { role: 'user', content: agent.content };
  const first = JSON.stringify({ timestamp: agent.start, message });
  writeFileSync(join(dir, `agent-${agent.id}.jsonl`), `${first}\n{"type":"assistant"}\n`);
}

// An agent without a start gets no transcript.
function fixture(dir, agents) {
  writeFileSync(join(dir, 'journal.jsonl'), journalLines(agents));
  agents.filter((a) => a.start).forEach((agent) => writeTranscript(dir, agent));

  return dir;
}

function oneAgent(overrides) {
  const agent = { id: 'a1', label: 'impl:T1', start: ago(21), content: 'rules\nExpected: 10 min\nwork', ...overrides };

  return fixture(freshDir(), [agent]);
}

function lastWritten(min, ...file) {
  const time = new Date(Date.now() - min * 60000);
  utimesSync(join(...file), time, time);
}

function sessionDir(project, session) {
  const dir = join(project, session, 'subagents', 'workflows', 'wf_x');
  mkdirSync(dir, { recursive: true });

  return dir;
}

function runAsync(args, killAfter = 8000) {
  const child = spawn(SCRIPT, args);
  const started = performance.now();
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), killAfter);
    const finish = (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, elapsed: performance.now() - started });
    };
    child.on('close', finish);
    child.on('error', () => finish(null));
  });
}

after(() => rmSync(root, { recursive: true, force: true }));

describe('wf-overrun', () => {
  it('1. WHEN an open agent is past 2× Expected THEN one tab row and exit 0', () => {
    const r = run([oneAgent({}), '--now', NOW]);

    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'a1\timpl:T1\t21m of 10m\n');
  });

  it('2. WHEN it is under 2× THEN no row and exit 1', () => {
    const r = run([oneAgent({ start: ago(19) }), '--now', NOW]);

    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
  });

  it('3. WHEN the agent has a result line THEN it is ignored however old', () => {
    const r = run([oneAgent({ start: ago(500), closedBy: 'result' }), '--now', NOW]);

    assert.equal(r.status, 1, r.stderr);
    assert.equal(r.stdout, '');
  });

  it('4. WHEN the prompt has no Expected line THEN stderr no-expected <id> and exit 1', () => {
    const r = run([oneAgent({ content: 'rules\nwork' }), '--now', NOW]);

    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /no-expected a1/);
  });

  it('5. WHEN content is an array of text blocks THEN Expected is still read', () => {
    const content = [{ type: 'text', text: 'rules' }, { type: 'text', text: 'Expected: 5 min' }];
    const r = run([oneAgent({ start: ago(11), content }), '--now', NOW]);

    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'a1\timpl:T1\t11m of 5m\n');
  });

  it('6. WHEN --factor 3 THEN the threshold moves', () => {
    const under = run([oneAgent({ start: ago(21) }), '--now', NOW, '--factor', '3']);
    const over = run([oneAgent({ start: ago(31) }), '--now', NOW, '--factor', '3']);

    assert.equal(under.status, 1, under.stderr);
    assert.equal(over.status, 0, over.stderr);
    assert.equal(over.stdout, 'a1\timpl:T1\t31m of 10m\n');
  });

  it('7. WHEN the journal is missing or args are bad THEN exit 2', () => {
    const empty = run([freshDir()]);
    const dir = oneAgent({});

    assert.equal(empty.status, 2);
    assert.match(empty.stderr, /no journal/);
    assert.equal(run([]).status, 2);
    assert.equal(run([dir, '--factor', 'x']).status, 2);
    assert.equal(run([dir, '--now', 'notadate']).status, 2);
    assert.equal(run([dir, '--give-up', '0']).status, 2);
  });

  // Kills: watch exits 1 or 2 while waiting; watch reads the files once only.
  it('8. WHEN --watch 1 runs on a dir whose journal appears later THEN it waits and exits 0 on the first overrun', async () => {
    const dir = freshDir();
    const agent = { id: 'w1', label: 'impl:W', content: 'Expected: 10 min' };
    const child = runAsync([dir, '--watch', '1']);
    await sleep(1000);
    fixture(dir, [{ ...agent, start: minutesBefore(new Date().toISOString(), 1) }]);
    await sleep(1500);
    fixture(dir, [{ ...agent, start: minutesBefore(new Date().toISOString(), 30) }]);
    const r = await child;

    assert.equal(r.status, 0);
    assert.ok(r.elapsed < 5000, `took ${r.elapsed} ms`);
    assert.match(r.stdout, /^w1\timpl:W\t30m of 10m\n$/);
  });

  it('9. WHEN every agent has a result and the journal is quiet for 10 min THEN --watch says why and exits 1', async () => {
    const dir = oneAgent({ closedBy: 'result' });
    lastWritten(11, dir, 'journal.jsonl');
    const r = await runAsync([dir, '--watch', '1'], 3000);

    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^wf-overrun: run ended: [^\n]+\n$/);
  });

  it('10. WHEN no open agent has a readable Expected and nothing is written for 60 min THEN --watch exits 1', async () => {
    const noExpected = { id: 'n1', label: 'impl:N', start: ago(90), content: 'rules' };
    const noTranscript = { id: 'n2', label: 'impl:M' };
    const dir = fixture(freshDir(), [noExpected, noTranscript]);
    lastWritten(61, dir, 'journal.jsonl');
    lastWritten(61, dir, 'agent-n1.jsonl');
    const r = await runAsync([dir, '--watch', '1'], 3000);

    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^wf-overrun: gave up: [^\n]+\n$/m);
  });

  it('11. WHEN the journal never appears THEN --watch exits 1 after --give-up minutes from its start', async () => {
    const r = await runAsync([freshDir(), '--watch', '1', '--give-up', '0.025']);

    assert.equal(r.status, 1, r.stderr);
    assert.ok(r.elapsed > 1500, `took ${r.elapsed} ms`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^wf-overrun: gave up: no journal [^\n]+\n$/);
  });

  // Kills: a limit that ignores the journal's age, a readable Expected, or a transcript in a sibling session.
  it('12. WHEN the run can still give a row THEN --watch keeps going', async () => {
    const betweenAgents = oneAgent({ closedBy: 'result' });
    lastWritten(9, betweenAgents, 'journal.jsonl');

    const readable = oneAgent({ start: new Date().toISOString(), content: 'Expected: 90 min' });
    lastWritten(600, readable, 'journal.jsonl');
    lastWritten(600, readable, 'agent-a1.jsonl');

    const project = freshDir();
    const stillWriting = fixture(sessionDir(project, 'old'), [{ id: 'a1', label: 'impl:T1' }]);
    lastWritten(600, stillWriting, 'journal.jsonl');
    writeTranscript(sessionDir(project, 'new'), { id: 'a1', start: ago(1), content: 'rules' });

    const watches = [betweenAgents, readable, stillWriting].map((dir) => runAsync([dir, '--watch', '1'], 2500));
    const results = await Promise.all(watches);

    assert.deepEqual(results.map((r) => r.signal), ['SIGTERM', 'SIGTERM', 'SIGTERM'], results.map((r) => r.stderr).join('\n'));
  });

  it('13. WHEN the transcript is in a sibling session folder THEN it is found, and the earliest brief starts the clock', () => {
    const project = freshDir();
    const dir = fixture(sessionDir(project, 'old'), [{ id: 'a1', label: 'impl:T1' }]);
    writeTranscript(sessionDir(project, 'new-1'), { id: 'a1', start: ago(5), content: 'summary quotes Expected: 10 min' });
    writeTranscript(sessionDir(project, 'new-2'), { id: 'a1', start: ago(21), content: 'Expected: 10 min' });
    const r = run([dir, '--now', NOW]);

    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'a1\timpl:T1\t21m of 10m\n');
  });

  it('14. WHEN the first record has no timestamp THEN the first dated brief counts', () => {
    const dir = oneAgent({});
    const message = { role: 'user', content: 'Expected: 10 min' };
    const records = [{ type: 'api-request-blob', message }, { type: 'user', timestamp: ago(21), message }];
    writeFileSync(join(dir, 'agent-a1.jsonl'), records.map((r) => JSON.stringify(r)).join('\n'));
    const r = run([dir, '--now', NOW]);

    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, 'a1\timpl:T1\t21m of 10m\n');
  });

  it('15. WHEN only a loaded skill or the agent itself says Expected THEN it is not the brief', () => {
    const dir = oneAgent({});
    const content = 'Expected: 1 min';
    const skill = { timestamp: ago(21), isMeta: true, message: { role: 'user', content } };
    const own = { timestamp: ago(21), message: { role: 'assistant', content } };
    writeFileSync(join(dir, 'agent-a1.jsonl'), [skill, own].map((r) => JSON.stringify(r)).join('\n'));
    const r = run([dir, '--now', NOW]);

    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /no-expected a1/);
  });

  // A stopped or dead agent gets a `failed` line and never a `result`.
  it('16. WHEN an overrun agent has a failed line THEN no row, and --watch ends as for a finished run', async () => {
    const dir = oneAgent({ start: ago(500), closedBy: 'failed' });
    lastWritten(11, dir, 'journal.jsonl');
    const once = run([dir, '--now', NOW]);
    const watched = await runAsync([dir, '--watch', '1'], 3000);

    assert.equal(once.status, 1, once.stdout);
    assert.equal(watched.status, 1, watched.stdout);
    assert.equal(watched.stdout, '');
    assert.match(watched.stderr, /^wf-overrun: run ended: [^\n]+\n$/);
  });
});
