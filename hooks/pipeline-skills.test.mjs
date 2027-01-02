import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

describe('handoff skill', () => {
  const skill = read('skills/handoff/SKILL.md');
  const template = skill.match(/```markdown\n([\s\S]*?)\n```/)[1];
  const headings = [...template.matchAll(/^## (.+)$/gm)].map((m) => m[1]);

  test('template puts Standing grants and Stop after right after Goal', () => {
    const goal = headings.indexOf('Goal');
    assert.deepEqual(headings.slice(goal, goal + 3), ['Goal', 'Standing grants', 'Stop after']);
  });

  test('a grant survives a chain: the next handoff copies the previous one unchanged', () => {
    assert.ok(skill.includes("copy the previous handoff's Standing grants and Stop after unchanged"));
    assert.doesNotMatch(skill, /recorded in a memory file/);
  });

  test('the next session honours both without asking, and the digest never swallows them', () => {
    assert.ok(template.includes('Honour these without asking again.'));
    assert.ok(template.includes('stops there and reports'));
    assert.ok(skill.includes('never move to the sign-off digest'));
  });

  test('grants ride a pointer to a per-chain grants file', () => {
    assert.ok(template.includes('Grants file: <path> (<n> grants; read it before acting)'));
    assert.ok(skill.includes('~/.claude/handoffs/grants/'));
  });
  test('no grant, no pointer: a pointer line reads as a grant', () => {
    assert.match(skill, /With no grant, write `nothing` and no pointer/);
  });
  test('the pointer is what gets copied; the previous grants are not copied again', () => {
    assert.match(skill, /the previous session's grants are already in the file and are not copied again/);
    assert.match(skill, /the Verify command starts with `cat <grants file> &&`/);
  });
  test('Finish checks the size and rewrites once past 20480 bytes', () => {
    const finish = skill.split('## Finish')[1];
    assert.match(finish, /wc -c/);
    assert.match(finish, /20480/);
  });
  test('sign-off digest: was: field, archive file, user: items close only on the user\'s words, no .bak', () => {
    assert.match(skill, /· was: <what to verify>/);
    assert.match(skill, /<project>-SIGNOFFS-archive\.md/);
    assert.match(skill, /closes only as `- \[x\] <id> · closed <date> · user "<their words>" · was: user: …`/);
    assert.match(skill, /never write `\.bak` copies/);
    assert.match(skill, /signoff-sweep <project> --page/);
  });
});

describe('flow skill', () => {
  const skill = read('skills/flow/SKILL.md');
  const readme = read('skills/flow/README.md');
  const stacked = read('skills/flow/references/stacked.md');

  test('describes the handoff chain with grants and stop points', () => {
    const chain = skill.match(/^## Handoff chain$([\s\S]*?)^## /m)[1];
    assert.match(chain, /`## Standing grants` \/ `## Stop after`/);
    assert.match(chain, /Flow writes no handoff itself/);
    assert.match(chain, /^- \*\*Stop after:\*\* if the user named a stage or any stop point/m);
  });

  test('README agrees with SKILL.md: no file-count heuristic, mentions the handoff chain', () => {
    assert.doesNotMatch(readme, /more than 10 files/);
    assert.match(readme, /the handoff chain \(`\/handoff`, `\/clear`, continue\) carries the user's standing grants and stop-after points/);
  });

  test('stacked D8 pairs the Next step line with the Standing grants line and the verbatim launch words', () => {
    const d8 = stacked.match(/^- \*\*D8\*\*[^\n]*$/m)[0];
    assert.match(d8, /`next: flow --stacked --resume <plan folder>` in Next step and `commits authorized: yes \(flow --stacked launch <date>\)`, plus the user's launch words verbatim, under Standing grants/);
  });

  test('EXECUTE requires each task\'s real use, per slice too', () => {
    const execute = skill.split('\n').find((line) => line.startsWith('| EXECUTE'));
    assert.match(execute, /every task whose \*\*Real use\*\* is not none ran it on the real app, and the orchestrator Read its screenshot or output \(skill:run\); a failure goes back to EXECUTE/);
    assert.match(skill, /the Real use check runs per slice too/);
  });
});

describe('test-driven-development skill', () => {
  const skill = read('skills/test-driven-development/SKILL.md');

  test('Verify GREEN runs only the touched tests; the full suite runs once before the PR', () => {
    assert.doesNotMatch(skill, /full test command/);
    assert.ok(skill.includes("Run only the tests the change touches (`~/.claude/scripts/gate task` where the repo has `.claude/gate.json`); the full suite runs once before the PR or merge (AGENTS.md Evidence). Report every failure by name, including ones you didn't cause."));
  });
});

describe('batched merges and gate reuse (H)', () => {
  const sdd = read('skills/subagent-driven-development/SKILL.md');
  const flow = read('skills/flow/SKILL.md');

  test('SDD re-runs gate task with a cache hit and integrates parallel branches through merge-batch', () => {
    assert.ok(sdd.includes("A task's spec check and each fix round re-run only the task's own tests (`gate task` when the repo has `.claude/gate.json`; the reviewer's re-run of it hits the cache)"));
    assert.ok(sdd.includes('Their branches return after review and integrate through one `merge-batch`.'));
  });

  test('flow batches merges at FINISH and keeps Batched merges before Handoff chain', () => {
    assert.ok(flow.includes('Several authorized branches from one run (lanes, parallel agents) → one `merge-batch` call, not one merge and gate each.'));
    const at = flow.indexOf('\n## Batched merges\n');
    assert.ok(at > 0 && at < flow.indexOf('\n## Handoff chain\n'));
    const section = flow.slice(at, flow.indexOf('\n## Handoff chain\n'));
    for (const word of ['36 h', '48 h', 'merge-batch --stale', 'publish-partial', 'publish-blocked', 'base-red', 'depends', 'never force']) assert.ok(section.includes(word), word);
  });

  test('finishing and proof.md reuse a cached gate', () => {
    assert.ok(read('skills/finishing-a-development-branch/SKILL.md').includes('`~/.claude/scripts/gate full` when the repo has `.claude/gate.json` (a cached green for this tree returns at once)'));
    assert.ok(read('skills/code-review/references/proof.md').includes('that hit counts as the re-run'));
  });
});

describe('review first, full check once after it', () => {
  const openPr = read('skills/open-pr/SKILL.md');
  const gate = openPr.match(/^### Step 0: Proof Gate$([\s\S]*?)^### Step 1/m)[1];
  const item = (n) => gate.match(new RegExp(`^${n}\\. [\\s\\S]*?(?=^\\d\\. |^Updating a PR)`, 'm'))[0];
  const pending = 'Full check: runs after this review';

  test('open-pr reviews on touched tests, lint and guard tests; the full check is the one line that may wait', () => {
    const review = item(2);
    assert.match(review, /^2\. \*\*Independent review\*\*/);
    for (const word of ['before/after pair', 'the tests the change touches', 'lint', 'guard tests', 'HEAD sha', 'every number printed this turn', `\`${pending}\``, 'no proof gap', '16 of 20 BLOCKs']) assert.ok(review.includes(word), word);
    assert.doesNotMatch(review, /local CI done/);
  });

  test('open-pr runs the full check once, after the verdict and the last fix, on the merged tree', () => {
    const full = item(4);
    assert.match(full, /^4\. \*\*Full check, once\*\*/);
    for (const word of ['APPROVE', 'skipped review', 'the last fix', '`gate full`', 'newest target branch', 'same tree', 'delta review of the fix', 'scratch worktree', 'under `flow --stacked`', 'no PR on red', 'needs no new review', 'the build, lint and all test files', 'Red on the target alone too', 'dismissed with evidence']) assert.ok(full.includes(word), word);
    assert.match(item(5), /^5\. \*\*Trim for the body\*\*/);
    assert.match(gate, /re-run Step 0 \(1–4\)/);
    assert.match(openPr, /^- Full check: `<cmd>` → <result> @ <head sha> \+ <target sha>/m);
    const stacked = read('skills/flow/references/stacked.md');
    assert.doesNotMatch(stacked, /Step 0 \(1-3\)/);
    assert.equal(stacked.split("open-pr Step 0 (1–4; the green slice gate is item 4's full check").length, 3);
  });

  test('the reviewer takes the waiting full check as complete, and nothing else', () => {
    const sentence = `The line "${pending}" is no proof gap in a PR text sent for review, for a new PR or for new commits on an open one; in the body published on GitHub it must hold a result. All other proof of a PR text is still needed: the touched tests, lint and guard tests with a result.`;
    const step = read('skills/code-review/references/proof.md').split('\n').find((line) => line.startsWith('3. **Re-run**'));
    assert.ok(step.includes(sentence));
    const rule = read('skills/code-review/SKILL.md').split('\n').find((line) => line.startsWith('- **Proof is re-run, not read.**'));
    assert.ok(rule.includes(`"${pending}" is not one in a PR text sent for review`));
    assert.match(read('skills/code-review/templates/pr-proof.md'), /^\*\*Full check:\*\* runs after this review \| /m);
  });

  test('flow gates EXECUTE on the touched tests and REVIEW on the full check', () => {
    const lines = read('skills/flow/SKILL.md').split('\n');
    const execute = lines.find((line) => line.startsWith('| EXECUTE'));
    const review = lines.find((line) => line.startsWith('| REVIEW'));
    assert.match(execute, /`build` exit 0/);
    assert.match(execute, /the tests the change touches, lint and the guard tests/);
    assert.match(execute, /a repo with `\.claude\/gate\.json`: `gate task` green/);
    assert.doesNotMatch(execute, /gate full|full project test suite/);
    assert.match(review, /after the last fix, the full check green once, as open-pr Step 0 item 4 runs it/);
  });
});

describe('no second full check elsewhere', () => {
  test('a plan has no full-suite task, and finishing leaves the full check to the option chosen', () => {
    assert.ok(read('skills/plan/references/task-format.md').includes('The full suite is in no task: it runs once, after the final review and the last fix (skill:open-pr Step 0 item 4)'));
    const finishing = read('skills/finishing-a-development-branch/SKILL.md');
    assert.ok(finishing.includes('A green full check of this HEAD from this session, alone or merged with the newest base, counts: go on.'));
    assert.ok(finishing.includes('The full check then runs once, inside the option chosen in step 4, as skill:open-pr Step 0 item 4 defines it'));
    assert.ok(finishing.includes('no merge or PR on a red suite'));
    assert.ok(finishing.includes('Once its Step 0 holds (review, then the full check), `git push -u origin <feature>`'));
    assert.doesNotMatch(read('skills/dispatching-parallel-agents/SKILL.md'), /Run the full suite/);
  });
});

describe('AGENTS.md Git section (H)', () => {
  test('autonomous runs merge in batches through merge-batch with a 48 h cap', () => {
    const agents = read('AGENTS.md');
    const git = agents.match(/^## Git and PRs$([\s\S]*?)^## /m)[1];
    assert.ok(git.includes('a lane hands back `branch@sha` after review and ends (it never waits on a merge lock)'));
    assert.match(git, /`~\/\.claude\/scripts\/merge-batch`/);
    assert.match(git, /No branch lives over 48 h unmerged \(`merge-batch --stale`\)/);
  });

  test('a branch merged into nightly counts as merged at the cleanup, once nightly is pushed', () => {
    assert.ok(read('AGENTS.md').includes('In a repo with a `nightly` branch, `origin/nightly` counts like `origin/<default>` (user, 2026-12-25); a local `nightly` that is not pushed yet does not.'));
  });
});

describe('CLAUDE.md CPU-heavy runs (H)', () => {
  test('memory and CPU decide how many runs go at once, and a stop for memory is no test failure', () => {
    const notes = read('CLAUDE.md');
    assert.ok(notes.includes('Free memory and CPU decide how many builds or test runs go through the lock at once, all sessions together; the next one waits and says why (`BUILD_SLOT_OFF=1` and a few unwrapped commands skip it, see cpu-guard.js).'));
    assert.ok(notes.includes('it is stopped with exit code 75 ("stopped to free memory"): not a test failure, run it again.'));
  });

  test('each run has a hard memory cap, and the cap line says what to do next', () => {
    assert.ok(read('CLAUDE.md').includes('Each run gets a hard memory cap of 8 GB, or 11 GB for a big one (cargo `--workspace` or three or more `-p`, `nx`, `turbo`). After the line "hit its hard cap" (out of memory, not a test failure), run fewer packages at once or put `RUN_SIZE=big` in front of the command: `RUN_SIZE=big ~/.claude/scripts/cpu-lock gate <cmd>`.'));
    assert.ok(read('CLAUDE.md').includes('or its cap when it has none (so 11 GB, or 14 GB for a big one)'));
  });
});

describe('plan task format', () => {
  test('the task template carries a Real use line and a UI task never says none', () => {
    const format = read('skills/plan/references/task-format.md');
    assert.ok(format.includes('**Real use:** <command that drives the real app or CLI on a real or user-supplied input> → <screenshot or output file the implementer Reads> | none — <why: no user-visible behavior>'));
    assert.match(format, /A UI or product-facing task never says `none`/);
  });
});
