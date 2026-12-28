// Run: node --test hooks/agent-clock.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const HOOK = join(import.meta.dirname, 'agent-clock.js');
const MINUTE = 60_000;
const roots = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

const line = (minutesAgo, content, extra = {}) => `${JSON.stringify({
  type: 'user', timestamp: new Date(Date.now() - minutesAgo * MINUTE).toISOString(), message: { role: 'user', content }, ...extra,
})}\n`;

function world({ folder = 'subagents', agent = 'a1' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-clock-'));
  roots.push(root);
  const dir = join(root, 's1', folder);
  mkdirSync(dir, { recursive: true });
  const transcript = join(dir, `agent-${agent}.jsonl`);
  const state = join(root, 'state');
  const run = (input = {}) => {
    const event = { session_id: 's1', agent_id: agent, transcript_path: join(root, 's1.jsonl'), tool_name: 'Bash', ...input };
    const out = execFileSync('node', [HOOK], { input: JSON.stringify(event), encoding: 'utf8', env: { ...process.env, AGENT_CLOCK_STATE_DIR: state } });

    return out ? JSON.parse(out).hookSpecificOutput : null;
  };
  // The hook waits until its next alarm; a test moves the alarm to now instead.
  const ring = () => {
    const file = join(state, `agent-clock-${agent}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), nextAt: 0 }));
  };

  return { root, transcript, state, run, ring };
}

describe('FEATURE: agent-clock', () => {
  it('WHEN the main session calls a tool THEN it prints nothing and keeps no state', () => {
    const w = world();
    assert.equal(w.run({ agent_id: undefined }), null);
    assert.equal(existsSync(w.state), false);
  });

  it('WHEN the agent is inside its estimate THEN it stays silent', () => {
    const w = world();
    writeFileSync(w.transcript, line(5, 'Do X. Expected: 20 min.'));
    assert.equal(w.run(), null);
  });

  it('WHEN the estimate has passed THEN it states elapsed, expected and the stop, once', () => {
    const w = world();
    writeFileSync(w.transcript, line(22, 'Do X. Expected: 20 min.'));
    const out = w.run();
    assert.equal(out.hookEventName, 'PostToolUse');
    assert.match(out.additionalContext, /22 min .*expected 20 min.*at 40 min/);
    w.ring();
    assert.equal(w.run(), null);
  });

  it('WHEN 1.5x has passed after the first notice THEN it speaks a second time and never a third', () => {
    const w = world();
    writeFileSync(w.transcript, line(22, 'Expected: 20 min'));
    w.run();
    writeFileSync(w.transcript, line(31, 'Expected: 20 min'));
    w.ring();
    assert.match(w.run().additionalContext, /31 min/);
    w.ring();
    assert.equal(w.run(), null);
  });

  it('WHEN the first look is already past 1.5x THEN it speaks once', () => {
    const w = world();
    writeFileSync(w.transcript, line(35, 'Expected: 20 min'));
    assert.match(w.run().additionalContext, /35 min/);
    w.ring();
    assert.equal(w.run(), null);
  });

  it('WHEN the caller sends new work with its own estimate THEN the clock restarts from that message', () => {
    const w = world();
    writeFileSync(w.transcript, line(90, 'Expected: 20 min'));
    w.run();
    appendFileSync(w.transcript, line(12, 'The coordinator sent a message while you were working:\nMerge it. Expected: 10 min', { isMeta: true, origin: { kind: 'coordinator' } }));
    w.ring();
    assert.match(w.run().additionalContext, /12 min .*expected 10 min/);
  });

  it('WHEN the follow-up has no estimate THEN the clock restarts and keeps the last one', () => {
    const w = world();
    const note = (minutesAgo) => line(minutesAgo, 'The coordinator sent a message while you were working:\nFix the findings.', { isMeta: true, origin: { kind: 'coordinator' } });
    writeFileSync(w.transcript, line(90, 'Expected: 20 min') + note(1));
    assert.equal(w.run(), null);
    writeFileSync(w.transcript, line(90, 'Expected: 20 min') + note(21));
    w.ring();
    assert.match(w.run().additionalContext, /21 min .*expected 20 min/);
  });

  it('WHEN the next alarm is not due THEN the transcript is not read again', () => {
    const w = world();
    writeFileSync(w.transcript, line(5, 'Expected: 20 min'));
    w.run();
    writeFileSync(w.transcript, line(90, 'Expected: 20 min'));
    assert.equal(w.run(), null);
  });

  it('WHEN a new agent starts THEN week-old clock files go and fresh ones stay', () => {
    const w = world();
    mkdirSync(w.state);
    const [old, fresh, other] = ['agent-clock-old.json', 'agent-clock-fresh.json', 'read-hint-old.json'].map((name) => join(w.state, name));
    for (const file of [old, fresh, other]) writeFileSync(file, '{}');
    const longAgo = new Date(Date.now() - 8 * 24 * 60 * MINUTE);
    for (const file of [old, other]) utimesSync(file, longAgo, longAgo);
    writeFileSync(w.transcript, line(5, 'Expected: 20 min'));
    w.run();
    assert.deepEqual([old, fresh, other].map((file) => existsSync(file)), [false, true, true]);
  });

  it('WHEN a tool result, a compaction summary or a loaded skill quotes an estimate THEN it is not a brief', () => {
    const w = world();
    writeFileSync(w.transcript, line(5, 'Expected: 20 min')
      + line(4, [{ type: 'tool_result', tool_use_id: 't', content: 'Expected: 1 min' }])
      + line(4, 'Summary. Expected: 1 min', { isCompactSummary: true })
      + line(4, 'Base directory for this skill. Expected: 1 min', { isMeta: true }));
    assert.equal(w.run(), null);
  });

  it('WHEN the brief has no number, or states it per slice THEN it stays silent', () => {
    for (const brief of ['Do X.', 'Every brief states `Expected: N min`', 'Expected: 20 min per phase file',
      'Expected: 15 min for Task 6.1, 30 min for 6.2, 30 min for 6.3 (75 min total)']) {
      const w = world();
      writeFileSync(w.transcript, line(300, brief));
      assert.equal(w.run(), null, brief);
    }
  });

  it('WHEN the template wording "Expected: N minutes" is used THEN it counts', () => {
    const w = world();
    writeFileSync(w.transcript, line(16, [{ type: 'text', text: 'Task.\nExpected: 15 minutes. Past twice that' }]));
    assert.match(w.run().additionalContext, /expected 15 min/);
  });

  it('WHEN the agent runs inside a workflow THEN its transcript is found one folder deeper', () => {
    const w = world({ folder: 'subagents/workflows/wf_1' });
    writeFileSync(w.transcript, line(22, 'Expected: 20 min'));
    assert.match(w.run().additionalContext, /22 min/);
  });

  it('WHEN the hook input already names the agent transcript THEN that file is read', () => {
    const w = world();
    writeFileSync(w.transcript, line(22, 'Expected: 20 min'));
    assert.match(w.run({ transcript_path: w.transcript }).additionalContext, /22 min/);
  });

  it('WHEN input is broken, the id is unsafe or the transcript is missing THEN it exits 0 in silence', () => {
    const w = world();
    assert.equal(execFileSync('node', [HOOK], { input: 'not json', encoding: 'utf8' }), '');
    writeFileSync(join(w.root, 's1', 'x.jsonl'), line(22, 'Expected: 20 min'));
    mkdirSync(join(w.root, 's1', 'subagents', 'agent-'));
    assert.equal(w.run({ agent_id: '/../../x' }), null);
    assert.equal(w.run({ agent_id: 'gone' }), null);
  });

  describe('reading reminder', () => {
    const LINE = /120k tokens of context and no file change seen yet/;
    const turn = (tokens, name = 'Bash', input = { command: 'cat a.rs' }) => `${JSON.stringify({
      type: 'assistant', message: { usage: { input_tokens: 1000, cache_read_input_tokens: tokens - 1000 }, content: [{ type: 'tool_use', name, input }] },
    })}\n`;
    const executor = (rows, { agentType = 'executor', folder } = {}) => {
      const w = world({ folder });
      writeFileSync(w.transcript.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType }));
      writeFileSync(w.transcript, line(1, 'Do X. Expected: 20 min') + rows);

      return w;
    };

    it('WHEN an executor passes the limit without an edit THEN it speaks once, also inside a workflow', () => {
      for (const folder of ['subagents', 'subagents/workflows/wf_1']) {
        const w = executor(turn(119_000), { folder });
        assert.equal(w.run(), null);
        appendFileSync(w.transcript, turn(121_000));
        assert.match(w.run().additionalContext, LINE);
        appendFileSync(w.transcript, turn(150_000));
        assert.equal(w.run(), null);
      }
    });

    it('WHEN the clock is due in the same call THEN both lines come in one message', () => {
      const w = executor(turn(121_000));
      writeFileSync(w.transcript, line(22, 'Expected: 20 min') + turn(121_000));
      assert.match(w.run().additionalContext, /120k tokens[^\n]*\nClock: 22 min/);
    });

    it('WHEN the clock speaks later THEN the reading reminder does not come back', () => {
      const w = executor(turn(121_000));
      w.run();
      writeFileSync(w.transcript, line(22, 'Expected: 20 min') + turn(130_000));
      w.ring();
      assert.match(w.run().additionalContext, /^Clock: 22 min/);
    });

    it('WHEN the brief has no estimate THEN the reminder still comes', () => {
      const w = executor('');
      writeFileSync(w.transcript, line(1, 'Do X.') + turn(121_000));
      assert.match(w.run().additionalContext, LINE);
    });

    it('WHEN the agent is no executor or its type is unknown THEN it stays silent', () => {
      assert.equal(executor(turn(200_000), { agentType: 'code-reviewer' }).run(), null);
      const w = world();
      writeFileSync(w.transcript, turn(200_000));
      assert.equal(w.run(), null);
    });

    const edits = {
      'Edit': ['Edit', { file_path: '/repo/a.rs' }],
      'Write': ['Write', { file_path: '/home/me/.cache/checkout/a.rs' }],
      'sed -i': ['Bash', { command: "cd crates; sed -i 's/a/b/' a.rs" }],
      'sed -E -i': ['Bash', { command: "sed -E -i 's/a/b/' a.rs" }],
      'python that writes': ['Bash', { command: "python3 - <<'E'\np='a.rs'; s=open(p).read()\nopen(p,'w').write(s)\nE" }],
      'heredoc into a file': ['Bash', { command: "cat > src/new.rs <<'E'\nfn a() {}\nE" }],
      'git commit': ['Bash', { command: 'git -C . commit -m x' }],
    };
    for (const [name, call] of Object.entries(edits)) {
      it(`WHEN the executor changed a file with ${name} THEN it stays silent`, () => {
        assert.equal(executor(turn(60_000, ...call) + turn(121_000)).run(), null);
      });
    }

    const reads = {
      'notes in the scratch folder': ['Bash', { command: "cat > /tmp/s/scratchpad/A-impl-0-x1/notes.md <<'E'\nsrc > out.txt\nE" }],
      'notes by Write': ['Write', { file_path: '/home/me/.claude/jobs/1/tmp/A/notes.md' }],
      'a script in a variable folder': ['Bash', { command: 'cat > $S/scan.sh <<E\nls\nE' }],
      'a log': ['Bash', { command: '(cargo test) > /tmp/a/run.log 2>&1' }],
      'a search with an arrow': ['Bash', { command: "grep -n 'fn a() -> b.rs' a.rs 2>/dev/null | head; git log --oneline" }],
      'the merges of a lane': ['Bash', { command: 'git merge --no-edit b-A' }],
    };
    for (const [name, call] of Object.entries(reads)) {
      it(`WHEN the executor only made ${name} THEN it speaks`, () => {
        assert.match(executor(turn(60_000, ...call) + turn(121_000)).run()?.additionalContext ?? '', LINE);
      });
    }

    it('WHEN the end of the transcript is one huge result THEN it waits for the next call', () => {
      const w = executor(turn(121_000) + line(0, [{ type: 'tool_result', content: 'x'.repeat(300_000) }]));
      assert.equal(w.run(), null);
      appendFileSync(w.transcript, turn(140_000));
      assert.match(w.run().additionalContext, LINE);
    });
  });

  it('WHEN settings.json is read THEN the hook is wired after shell calls', () => {
    const { hooks } = JSON.parse(readFileSync(join(import.meta.dirname, '../settings.json'), 'utf8'));
    const entry = hooks.PostToolUse.find((e) => e.hooks.some((h) => h.command.includes('/hooks/agent-clock.js')));
    assert.equal(entry?.matcher, 'Bash|PowerShell');
  });
});
