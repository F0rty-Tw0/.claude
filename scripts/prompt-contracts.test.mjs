// Run: node --test scripts/prompt-contracts.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const ROOT = join(import.meta.dirname, '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const VERDICT_LINE = 'VERDICT: APPROVE | CHANGES | BLOCK';
const VERDICT_SENTENCE = "The reply's first line is `VERDICT: APPROVE | CHANGES | BLOCK` (keep one word, e.g. `VERDICT: CHANGES`), before any heading.";
const VERDICT_CARRIERS = ['agents/code-reviewer.md', 'agents/quality-reviewer.md', 'agents/security-reviewer.md', 'agents/performance-reviewer.md',
  'skills/code-review/references/reviewer-prompt.md', 'skills/subagent-driven-development/spec-reviewer-prompt.md'];

describe('2.1 reviewer VERDICT first line', () => {
  for (const name of ['code-reviewer', 'quality-reviewer', 'security-reviewer', 'performance-reviewer']) {
    it(`agents/${name}.md demands the VERDICT line first`, () => {
      assert.ok(read(`agents/${name}.md`).includes(VERDICT_LINE));
      assert.match(read(`agents/${name}.md`), /Repro:/);
    });
  }
  for (const name of ['quality-reviewer', 'security-reviewer', 'performance-reviewer']) {
    it(`agents/${name}.md puts the VERDICT sentence above its first heading`, () => {
      const block = read(`agents/${name}.md`).split('<Output_Format>')[1].split('</Output_Format>')[0];
      const heading = block.search(/^\s*#/m);
      const sentence = block.indexOf(VERDICT_SENTENCE);
      assert.ok(sentence >= 0 && heading >= 0 && sentence < heading, `sentence at ${sentence}, heading at ${heading}`);
    });
  }
  for (const file of VERDICT_CARRIERS) {
    it(`${file} states the VERDICT sentence once, verbatim`, () => {
      const text = read(file);
      assert.ok(text.includes(VERDICT_SENTENCE));
      assert.equal(text.split(VERDICT_LINE).length - 1, 1);
      assert.ok(!text.includes('Open the reply with'), 'a paraphrased second VERDICT rule');
    });
  }
  it('code-review reviewer prompt demands it before the 7 sections', () => {
    assert.ok(read('skills/code-review/references/reviewer-prompt.md').includes(VERDICT_LINE));
    assert.match(read('skills/code-review/references/reviewer-prompt.md'), /Repro:.*BLOCK-KIND: proof|BLOCK-KIND: proof.*Repro:/s);
  });
  it('SDD spec reviewer prompt demands it', () => {
    assert.ok(read('skills/subagent-driven-development/spec-reviewer-prompt.md').includes(VERDICT_LINE));
  });
  it('SDD spec reviewer maps P0/P1 to BLOCK, as code-reviewer does', () => {
    const spec = read('skills/subagent-driven-development/spec-reviewer-prompt.md');
    assert.ok(spec.includes('❌ → CHANGES, or BLOCK for any P0/P1'));
    assert.ok(spec.includes('P0-P3 severity'), 'the report must carry the severity the mapping reads');
  });
  it('critic keeps its own vocabulary', () => {
    const critic = read('agents/critic.md');
    assert.ok(critic.includes('OKAY-WITH-EDITS'));
    assert.ok(!critic.includes('VERDICT: APPROVE'));
  });
});

describe('2.2 long reports go to the scratchpad', () => {
  const agents = read('AGENTS.md');
  it('AGENTS.md carries the path contract and its fallback', () => {
    assert.ok(agents.includes('$CLAUDE_SCRATCHPAD/reports/<agent>-<slug>.md'));
    assert.match(agents, /none → your OS temp dir.{0,80}\+ `\/claude-reports\/`/);
    assert.ok(!agents.includes('/tmp/claude-reports/'));
  });
  it('AGENTS.md drops the old overflow rules', () => {
    assert.ok(!agents.includes('No report files'));
    assert.ok(!agents.includes('SendMessage parts'));
  });
  it('MAIN-CHAT.md tells the caller what a path reply means', () => {
    assert.ok(read('MAIN-CHAT.md').includes('reports/<agent>-<slug>.md'));
  });
  it('code-review reviewer prompt passes the scratchpad dir', () => {
    const prompt = read('skills/code-review/references/reviewer-prompt.md');
    assert.ok(prompt.includes('{SCRATCHPAD_DIR}'));
    assert.ok(prompt.includes('reports/code-reviewer-'));
  });
  it('the reviewer template alone says how to fill its placeholders; code-review points at it', () => {
    assert.match(read('skills/code-review/references/reviewer-prompt.md'), /Fill `\{SCRATCHPAD_DIR\}`.*`\{EXPECTED_MIN\}`.*default 20 min/);
    const skill = read('skills/code-review/SKILL.md');
    assert.ok(skill.includes("fill the template's placeholders"));
    assert.ok(!skill.includes('default 20 min'), 'the budget default lives in one place');
  });
  it('no agent report file sits in the repo root or reports/', () => {
    const stray = /^(code-reviewer|quality-reviewer|security-reviewer|performance-reviewer|critic|architect|debugger)-.+\.md$|\.report\.md$/;
    const dirs = ['.', 'reports'].filter((d) => existsSync(join(ROOT, d)));
    const hits = dirs.flatMap((d) => readdirSync(join(ROOT, d)).filter((f) => stray.test(f)));
    assert.deepEqual(hits, []);
  });
});

describe('2.3 worktree-safe briefs', () => {
  const RULE = 'Your cwd is the worktree; use paths relative to it';
  it('MAIN-CHAT.md and the parallel-dispatch skill state the rule', () => {
    assert.ok(read('MAIN-CHAT.md').includes(RULE));
    assert.ok(read('skills/dispatching-parallel-agents/SKILL.md').includes(RULE));
  });
  it('implementer prompt no longer hands out a bare directory', () => {
    const prompt = read('skills/subagent-driven-development/implementer-prompt.md');
    assert.ok(!prompt.includes('Work from: [directory]'));
    assert.ok(prompt.includes('use paths relative to it'));
  });
  it('implementer prompt names both worktree modes in Work from', () => {
    const prompt = read('skills/subagent-driven-development/implementer-prompt.md');
    assert.ok(prompt.includes('Work from: [isolated worktree: your cwd; use paths relative to it | slice mode: <absolute slice worktree path>, use absolute paths under it and run Bash as `cd <path> && …`]'));
  });
  it('agents/executor.md knows the isolated-worktree error', () => {
    assert.match(read('agents/executor.md'), /isolated in the worktree/);
  });
  it('agents/executor.md scopes relative paths to isolated worktrees', () => {
    const text = read('agents/executor.md');
    assert.ok(text.includes('When your cwd is an isolated worktree (the brief gives no absolute `Work from:` path), work in it with paths relative to it.'));
    assert.ok(!text.includes('- Work in your cwd with paths relative to it.'));
  });
  it('no prompt template carries an absolute Repo: line', () => {
    const files = ['skills/subagent-driven-development/implementer-prompt.md', 'skills/dispatching-parallel-agents/SKILL.md', 'skills/code-review/references/reviewer-prompt.md'];
    for (const f of files) assert.doesNotMatch(read(f), /^\s*Repo:\s*(\/|[A-Za-z]:)/m);
  });
});

describe('2.4 subagent time budget', () => {
  it('MAIN-CHAT.md states the budget and the 2x stop', () => {
    const mainChat = read('MAIN-CHAT.md');
    assert.match(mainChat, /Expected: N min/);
    assert.match(mainChat, /2×.*TaskStop|TaskStop.*2×/s);
    assert.match(mainChat, /restarts.*assignment/s);
  });
  it('SDD loop dispatches with a budget and stops at 2x', () => {
    const sdd = read('skills/subagent-driven-development/SKILL.md');
    assert.match(sdd, /Expected: <N> min/);
    assert.match(sdd, /2×/);
  });
  it('implementer prompt carries the line', () => {
    assert.match(read('skills/subagent-driven-development/implementer-prompt.md'), /Expected: \[N\] minutes/);
  });
  it('parallel dispatch and reviewer prompts carry it', () => {
    assert.match(read('skills/dispatching-parallel-agents/SKILL.md'), /Expected: N min/);
    assert.match(read('skills/code-review/references/reviewer-prompt.md'), /Expected: \{EXPECTED_MIN\} min/);
  });
});

describe('2.5 cold-reader agent', () => {
  const frontmatter = () => read('agents/cold-reader.md').split('---')[1];
  it('exists on opus with a description of 40 words or fewer', () => {
    const fm = frontmatter();
    assert.match(fm, /^model: opus$/m);
    const desc = fm.match(/^description: (.+)$/m)[1];
    assert.ok(desc.split(/\s+/).length <= 40, desc);
  });
  it('is read-only and sees no chat history', () => {
    const fm = frontmatter();
    assert.match(fm, /^disallowedTools:.*Write.*Edit/m);
    assert.match(fm, /no chat history/);
  });
  it('reads only the spec, never the code', () => {
    assert.match(read('agents/cold-reader.md'), /Read only the spec path/);
  });
  it('brainstorming and flow point at it, not general-purpose', () => {
    const tpl = read('skills/brainstorming/spec-document-reviewer-prompt.md');
    assert.ok(tpl.includes('subagent_type: "cold-reader"'));
    assert.ok(!tpl.includes('general-purpose'));
    assert.ok(read('skills/brainstorming/SKILL.md').includes('`cold-reader` agent'));
    assert.ok(read('skills/flow/SKILL.md').includes('`cold-reader` agent'));
  });
  it('touched prompts carry no machine-specific path', () => {
    const files = ['agents/cold-reader.md', 'agents/executor.md', 'AGENTS.md', 'CLAUDE.md', 'MAIN-CHAT.md',
      'skills/brainstorming/SKILL.md', 'skills/dispatching-parallel-agents/SKILL.md', 'skills/code-review/references/reviewer-prompt.md'];
    for (const f of files) assert.doesNotMatch(read(f), /(?<![\w.-])\/home\/[a-z0-9_-]+\/|[A-Z]:\\+Users\\/i);
  });
});

describe('Task 3.1 review-round budget', () => {
  it('critic: second dispatch only after REJECT', () => {
    assert.match(read('agents/critic.md'), /again only after REJECT, never a third time/);
  });
  it('plan: critic loops capped at 2, no old caps left', () => {
    const t = read('skills/plan/SKILL.md');
    assert.match(t, /max 2 rounds; Critic runs again only after REJECT/);
    assert.match(t, /make one re-dispatch/);
    assert.match(t, /stop after 2 Planner\/Architect\/Critic iterations/);
    assert.doesNotMatch(t, /max 5 rounds|up to 3 rounds|after 5 rounds|stop after 5/);
  });
  it('brainstorming: critic step gets one re-dispatch', () => {
    const step = read('skills/brainstorming/SKILL.md').split('\n').find((l) => l.startsWith('11. **Critic check.**'));
    assert.match(step, /make one re-dispatch/);
    assert.doesNotMatch(step, /3 rounds/);
  });
  it('code-review: convention-only gate skips without waiting', () => {
    const t = read('skills/code-review/SKILL.md');
    assert.match(t, /node ~\/\.claude\/scripts\/convention-only\.mjs <range>/);
    assert.match(t, /Review skipped: convention-only diff/);
    assert.match(t, /write no stamp/);
    assert.match(t, /The caller waits for no reviewer/);
  });
  it('code-review: gate is formatter-only and Step 2 carves it out of Always dispatch', () => {
    const t = read('skills/code-review/SKILL.md');
    const gate = t.split('\n').find((l) => l.includes('**Convention-only gate.**'));
    assert.match(gate, /fully explained by the repo's own formatters/);
    assert.match(gate, /A file with no formatter is never cosmetic, whitespace included/);
    assert.doesNotMatch(gate, /whitespace-only/);
    const independence = t.split('\n').find((l) => l.startsWith('2. **Independence.**'));
    assert.match(independence, /Always dispatch[^.]*unless Step 1 reuses a stamp[^.]*or its Convention-only gate exits 0/);
  });
  it('code-review: delta budget on opus, 2 rounds, BLOCK stops', () => {
    const t = read('skills/code-review/SKILL.md');
    assert.match(t, /\*\*Delta budget\.\*\*/);
    assert.match(t, /model: opus/);
    assert.match(t, /at most 2 delta rounds/);
    assert.match(t, /Anything above P3 left after delta round 2 \(a BLOCK, or CHANGES with a P0-P2 finding\) stops for the user/);
    assert.match(read('skills/code-review/references/babysit.md'), /Delta budget/);
  });
  it('open-pr: delta cap, BLOCK stops, skipped review continues', () => {
    const t = read('skills/open-pr/SKILL.md');
    assert.match(t, /At most 2 delta rounds/);
    assert.match(t, /Anything above P3 left after delta round 2 \(a BLOCK, or CHANGES with a P0-P2 finding\) stops for the user: ask, no round 3/);
    assert.match(t, /`Review skipped: convention-only diff` → continue as APPROVE/);
    assert.doesNotMatch(t, /introduced by the previous fix/);
  });
  it('SDD: convention-only diff skips code-review, keeps quality-reviewer', () => {
    const t = read('skills/subagent-driven-development/SKILL.md');
    assert.match(t, /Convention-only gate/);
    assert.match(t, /convention-only\.mjs <plan-base>\.\.HEAD/);
    assert.match(t, /the `quality-reviewer` pass stays/);
  });
});

describe('Task 3.2 PR size cap', () => {
  it('open-pr names the 800-line cap and the exemption marker', () => {
    const t = read('skills/open-pr/SKILL.md');
    assert.match(t, /800 changed lines/);
    assert.match(t, /Size-exempt: <reason>/);
  });
});

describe('Retro A wait and gate reuse in agents', () => {
  it('executor waits with await-exit and leaves the gate to the lane', () => {
    const t = read('agents/executor.md');
    for (const s of ['~/.claude/scripts/await-exit <log> 240', '`timeout: 270000`', 'again on exit 124, one wait per message', 'Never end your turn while the run is going',
      '`Gate: lane`', '`Check:`', "don't run `gate` yourself"]) assert.ok(t.includes(s), s);
  });
  it('code-reviewer reuses gate task as the proof re-run and waits with await-exit', () => {
    const t = read('agents/code-reviewer.md');
    for (const s of ['`.claude/gate.json`', '`~/.claude/scripts/gate task`', 'cache hit', 'tree hash', '~/.claude/scripts/await-exit <log> 240',
      'again on exit 124, one wait per message']) assert.ok(t.includes(s), s);
  });
});

describe('Review before the full check, and a scratch folder per agent', () => {
  it('code-reviewer takes a full check that runs after the review as no proof gap', () => {
    const line = read('agents/code-reviewer.md').split('\n').find((l) => l.startsWith('**Proof re-run.**'));
    assert.ok(line.includes('The line "Full check: runs after this review" is no proof gap in a PR text sent for review, for a new PR or for new commits on an open one; in the body published on GitHub it must hold a result. All other proof of a PR text is still needed: the touched tests, lint and guard tests with a result.'));
  });
  for (const name of ['executor', 'code-reviewer']) {
    it(`agents/${name}.md makes its own scratch folder and keeps the shared root clean`, () => {
      const t = read(`agents/${name}.md`);
      for (const s of ['`mktemp -d <scratchpad>/<name>-XXXX`', '`Scratch folder name:`', 'else the OS temp dir', 'put nothing there but your report in `reports/`']) assert.ok(t.includes(s), s);
    });
  }
});

describe('One guide for Rust style', () => {
  const RUST = '~/.claude/skills/artification/references/rust.md';
  for (const name of ['executor', 'designer', 'test-engineer']) {
    it(`agents/${name}.md reads only rust.md for Rust`, () => {
      assert.ok(read(`agents/${name}.md`).includes(`Rust: read only \`${RUST}\`. Skip for other languages.`));
    });
  }
  it('quality-reviewer takes its Rust checklist from rust.md', () => {
    assert.ok(read('agents/quality-reviewer.md').replace(/\s+/g, ' ').includes(`For Rust the checklist is the bullets of \`${RUST}\`, in order`));
  });
  it('rust.md stays short and lets the repo, rustfmt and clippy win', () => {
    const t = read('skills/artification/references/rust.md');
    assert.ok(t.length < 2600, `${t.length} characters`);
    assert.match(t, /^# Rust Style\n\nThe repo's own rules, rustfmt and clippy win/);
  });
  it('artification sends Rust to rust.md alone', () => {
    const t = read('skills/artification/SKILL.md');
    assert.match(t.split('---')[1], /Rust.*references\/rust\.md/);
    assert.match(t, /^\| Any Rust file\b.*`references\/rust\.md` alone/m);
    assert.match(t, /^## Other languages \(C#, Lua, JS\)$/m);
  });
});

describe('Retro M critic pin', () => {
  it('critic frontmatter pins model: opus and MAIN-CHAT.md lists it with the opus agents', () => {
    assert.match(read('agents/critic.md').split('---')[1], /^model: opus$/m);
    const line = read('MAIN-CHAT.md').split('\n').find((l) => l.includes('**Model is per-agent.**'));
    assert.match(line.split('`inherit`')[0], /critic/);
  });
});

describe('Retro G workflow library', () => {
  it('MAIN-CHAT.md Time budget starts the wf-overrun watcher after a Workflow launch', () => {
    const line = read('MAIN-CHAT.md').split('\n').find((l) => l.includes('**Time budget.**'));
    assert.ok(line.includes('Workflow runs: start `wf-overrun <dir> --watch 60` in the background after launch (skill:workflow-library).'));
  });
  it('workflow-library points at the tracked library in ≤ 40 lines, with a README and no machine path', () => {
    const t = read('skills/workflow-library/SKILL.md');
    assert.ok(t.split('\n').length <= 40);
    for (const s of ['name: workflow-library', 'workflows/RULES.md', 'args.rules', 'lane.js', 'wf-overrun', '--watch 60', 'skill:workflow-authoring', 'fable'])
      assert.ok(t.includes(s), s);
    assert.match(t, /never copy/i);
    assert.ok(existsSync(join(ROOT, 'skills/workflow-library/README.md')));
    assert.doesNotMatch(t, /(?<![\w.-])\/home\/[a-z0-9_-]+\//);
  });
});

describe('SDD per-round report path', () => {
  it('SKILL.md names a new -r<k> file per dispatch in all three path forms', () => {
    const t = read('skills/subagent-driven-development/SKILL.md');
    for (const s of ['-task-N.M-r<k>.md', '<plan-name>-task-N-r<k>.md', 'sdd/task-N.M-r<k>.md', '[PRIOR_REPORTS]', 'already on disk'])
      assert.ok(t.includes(s), s);
    for (const old of ['-task-N.M.md', '-task-N.md', 'sdd/task-N.M.md', 'the report file']) assert.ok(!t.includes(old), old);
    assert.equal(t.split('the earlier round reports (to Read) and the new round path').length - 1, 2);
  });
  it('implementer prompt writes a new file each round and never appends', () => {
    const t = read('skills/subagent-driven-development/implementer-prompt.md');
    for (const s of ['create it\n    with Write', '[PRIOR_REPORTS]', 'never edit them', '-r<k>b.md', 'the new [REPORT_FILE]']) assert.ok(t.includes(s), s);
    assert.doesNotMatch(t, /append/i);
    assert.doesNotMatch(t, /same file/i);
  });
  it('no workflow script or rule names a per-task report path without -r<k>', () => {
    const dir = join(ROOT, 'workflows');
    if (!existsSync(dir)) return;
    const files = readdirSync(dir, { recursive: true }).filter((f) => /\.(js|md)$/.test(f));
    for (const f of files) assert.doesNotMatch(read(join('workflows', f)), /-task-\$\{[^}]+\}\.md/, f);
  });
});

describe('html-output republish', () => {
  it('the cloud bullet fetches the live version and skips an identical publish', () => {
    const line = read('skills/html-output/SKILL.md').split('\n').find((l) => l.startsWith('- `true` (cloud session)'));
    for (const s of ['live version', 'skip the publish', 'get_artifact', 'as the base']) assert.ok(line.includes(s), s);
  });
});

describe('Read less before working', () => {
  const flat = (rel) => read(rel).replace(/\s+/g, ' ');
  it('executor reads the functions it changes, starts by about 100k tokens and keeps notes for after a compaction', () => {
    const t = flat('agents/executor.md');
    for (const s of ['then only the functions you will change', 'Keep the output of one Bash call under about 10,000 characters', 'about 100k tokens of context', 'read more when an edit needs it',
      'before your first edit, write `notes.md` in your scratch folder', 'read this file first, not the source']) assert.ok(t.includes(s), s);
    assert.ok(!t.includes('Read the files you will change first'), 'the old rule without an end');
  });
  it('code-reviewer reads file by file, and the limit never drops a changed line', () => {
    const t = read('agents/code-reviewer.md').split('\n').find((l) => l.startsWith('**Reading.**'));
    for (const s of ['one file at a time', 'at most 80 lines around each hit', 'over 8,000 characters', 'read every changed line', 'A row with an R is a moved file: give both paths']) assert.ok(t.includes(s), s);
  });
  it('script authors put the task into the brief, and planners split a task that needs much reading', () => {
    assert.ok(read('workflows/RULES.md').includes('a brief holds the text of its one task and the plan-wide rules it needs, not the path of the whole plan'));
    assert.ok(read('skills/plan/references/task-format.md').includes('needs more than about 8 files or two crates or packages to be read'));
  });
});
