import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  const finished = agents.filter((a) => a.finished);
  const results = finished.map((a) => JSON.stringify({ type: 'result', agentId: a.id }));
  const lines = [JSON.stringify({ type: 'launched' }), ...started, ...results];

  return `${lines.join('\n')}\n`;
}

function writeTranscript(dir, agent) {
  const message = { role: 'user', content: agent.content };
  const first = JSON.stringify({ timestamp: agent.start, message });
  writeFileSync(join(dir, `agent-${agent.id}.jsonl`), `${first}\n{"type":"assistant"}\n`);
}

function fixture(dir, agents) {
  writeFileSync(join(dir, 'journal.jsonl'), journalLines(agents));
  agents.forEach((agent) => writeTranscript(dir, agent));

  return dir;
}

function oneAgent(overrides) {
  const agent = { id: 'a1', label: 'impl:T1', start: ago(21), content: 'rules\nExpected: 10 min\nwork', ...overrides };

  return fixture(freshDir(), [agent]);
}

function runAsync(args) {
  const child = spawn(SCRIPT, args);
  const started = performance.now();
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });

  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 8000);
    const finish = (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, elapsed: performance.now() - started });
    };
    child.on('exit', finish);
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
    const r = run([oneAgent({ start: ago(500), finished: true }), '--now', NOW]);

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
});
