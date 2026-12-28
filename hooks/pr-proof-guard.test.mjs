// Run: node --test hooks/pr-proof-guard.test.mjs
import { after, describe, it, test } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const hook = fileURLToPath(new URL('./pr-proof-guard.js', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'pr-proof-guard-'));
const PROOF = '# t\n\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n$ node --test\nok\n';
// Commands are bash, where a backslash escapes, so paths spliced into them use forward slashes (Windows accepts both).
const toShellPath = (path) => path.replaceAll('\\', '/');
const okBody = toShellPath(join(dir, 'ok.md'));
const badBody = toShellPath(join(dir, 'bad.md'));
writeFileSync(okBody, PROOF);
writeFileSync(badBody, '# t\nno proof here\n');
writeFileSync(join(dir, 'my ok.md'), PROOF);
mkdirSync(join(dir, 'sub'));
writeFileSync(join(dir, 'sub', 'only-in-sub.md'), PROOF);
after(() => rmSync(dir, { recursive: true, force: true }));

// HOME points at the temp dir so `~/ok.md` resolves there; the hook input's cwd is the temp dir unless a case overrides it.
const run = (command, { cwd = dir, spawnCwd, env = {} } = {}) => spawnSync('node', [hook], {
  input: JSON.stringify({ tool_input: { command }, ...(cwd ? { cwd } : {}) }),
  env: { ...process.env, HOME: dir, ...env },
  cwd: spawnCwd,
  encoding: 'utf8',
});

const ALLOW = 0;
const BLOCK = 2;
const heredocBody = (proof) => `gh pr create --title x --body "$(cat <<'EOF'\nsummary with "quotes" and (#9) parens\n\n${proof}\n$ node --test\nEOF\n)"`;
const cases = [
  // valid bodies
  ['heredoc body with proof', "gh pr create --title x --body \"$(cat <<'EOF'\nsummary\n\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n$ node --test\nEOF\n)\"", ALLOW],
  ['heredoc body with quotes and parens', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b'), ALLOW],
  ['inline body opening with the heading', 'gh pr create --draft --title x --body "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nblockers: ..."', ALLOW],
  ['edit body with proof', 'gh pr edit 5 --body "x\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok"', ALLOW],
  ['--body= form with proof', 'gh pr create --body="x\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok"', ALLOW],
  ['full check with its result', heredocBody('## Proof\nNo screenshots: cli\n- Before: a\n- After: b\n- Full check: `make test` → 12 passed'), ALLOW],
  ['full check not run on a draft', heredocBody('## Proof\nNo screenshots: cli\n- Before: a\n- After: b\n- Full check: not run'), ALLOW],
  ['prose that names the waiting line', heredocBody('## Proof\nNo screenshots: cli\n- Before: a\n- After: the line "Full check: runs after this review" is gone'), ALLOW],
  ['full check still waiting', heredocBody('## Proof\nNo screenshots: cli\n- Before: a\n- After: b\n- Full check: runs after this review'), BLOCK],
  ['full check still waiting, bold', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n**Full check:** runs after this review'), BLOCK],
  ['full check still waiting, bold word, colon outside', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- **Full check**: runs after this review'), BLOCK],
  ['full check still waiting, value in backticks', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- Full check: `runs after this review`'), BLOCK],
  ['full check still waiting, bold value', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- Full check: **runs after this review**'), BLOCK],
  ['full check still waiting, checkbox', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- [ ] Full check: runs after this review'), BLOCK],
  ['full check still waiting, table row', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n| Full check | runs after this review |'), BLOCK],
  ['full check still waiting, whole line in backticks', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- `Full check: runs after this review`'), BLOCK],
  ['full check still waiting, command named after it', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- Full check: runs after this review (`gate full` on HEAD)'), BLOCK],
  ['full check still waiting, words after the quoted value', heredocBody('## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- Full check: `runs after this review` once approved'), BLOCK],
  ['full check still waiting in an edit', 'gh pr edit 5 --body "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\n- Full check: runs after this review"', BLOCK],
  ['body file with proof', `gh pr create -t x --body-file ${okBody}`, ALLOW],
  ['--body-file= form', `gh pr create --body-file=${okBody}`, ALLOW],
  ['body file under ~', 'gh pr create --body-file ~/ok.md', ALLOW],
  ['quoted body file path with spaces', "gh pr create --body-file 'my ok.md'", ALLOW],
  ['relative body file against hook cwd', 'gh pr create -F ok.md', ALLOW],
  ['relative body file against process cwd', 'gh pr create -F ok.md', ALLOW, { cwd: null, spawnCwd: dir }],
  ['relative body file after leading cd', 'cd sub && gh pr create --body-file only-in-sub.md', ALLOW],
  ['--body "$(cat file)"', 'gh pr create --title x --body "$(cat ok.md)"', ALLOW],
  ['stdin body from preceding heredoc', "cat <<'EOF' | gh pr create --title x -F -\nsummary\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok\nEOF", ALLOW],
  ['stdin body from attached heredoc', "gh pr create --body-file - <<'EOF'\nsummary\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok\nEOF", ALLOW],
  ['stdin body from pipe', "printf '## Proof\\nNo screenshots: cli\\nBefore: a\\nAfter: b\\nok' | gh pr create -F -", ALLOW],
  ['stdin body from printf with \\n before the heading', "printf 'summary\\n\\n## Proof\\nNo screenshots: cli\\nBefore: a\\nAfter: b\\nok\\n' | gh pr create -F -", ALLOW],
  ['stdin body from echo pipe', "echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b' | gh pr create -F -", ALLOW],
  ['stdin body from cat file pipe', 'cat ok.md | gh pr create -F -', ALLOW],
  ['stdin body from < redirect', 'gh pr create -F - < ok.md', ALLOW],
  ['stdin body from here-string', "gh pr create -F - <<< '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b'", ALLOW],
  ['relative body file after leading cd ;', 'cd sub; gh pr create --body-file only-in-sub.md', ALLOW],
  ['relative body file after leading cd into an env-var dir', 'cd "$HOME/sub" && gh pr create --body-file only-in-sub.md', ALLOW],
  ['last body flag wins (proof last)', 'gh pr create --body nope --body "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok"', ALLOW],
  ['heredoc closed as EOF) on one line, judged by its text', "gh pr create --body \"$(cat <<'EOF'\nsum\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok\nEOF)\"", ALLOW],
  ['escaped quote inside double quotes', 'echo "a \\" ; gh pr create --fill"', ALLOW],
  ['writing a different file before reading the body file', 'echo x > other.md && gh pr create -F ok.md 2>/dev/null', ALLOW],
  // not a PR body at all
  ['edit that does not touch the body', 'gh pr edit 5 --add-label bug', ALLOW],
  ['edit label ending in -b', 'gh pr edit 5 --remove-label wip-b x', ALLOW],
  ['edit title containing -b', 'gh pr edit 5 --title "fix plan-b bug"', ALLOW],
  ['edit milestone ending in -b', 'gh pr edit 5 --milestone release-b 2', ALLOW],
  ['other gh pr command', 'gh pr view 5', ALLOW],
  ['unrelated command', 'git status', ALLOW],
  ['empty command', '', ALLOW],
  ['--help', 'gh pr create --help', ALLOW],
  ['-h', 'gh pr create -h', ALLOW],
  ['mention inside echo', "echo 'run gh pr create later'", ALLOW],
  ['mention inside commit message', "git commit -m 'docs: gh pr create needs proof'", ALLOW],
  ['mention inside heredoc file write', "cat > notes.md <<'EOF'\nthen gh pr create\nEOF", ALLOW],
  ['mention inside grep pattern', 'grep -rn "gh pr create" skills', ALLOW],
  ['unquoted mention not at command position', 'echo run gh pr create later', ALLOW],
  ['separator inside quotes', "echo 'first; gh pr create'", ALLOW],
  ['heredoc line starting with the command', "cat > notes.md <<'EOF'\ngh pr create --fill\nEOF", ALLOW],
  ['mention inside a comment', 'ls # && gh pr create', ALLOW],
  // missing proof
  ['body without proof', 'gh pr create --title x --body "just a summary"', BLOCK],
  ['heredoc body without proof', heredocBody('no heading'), BLOCK],
  ['--fill', 'gh pr create --fill', BLOCK],
  ['no body at all', 'gh pr create --title x', BLOCK],
  ['edit body without proof', 'gh pr edit 5 --body "new text"', BLOCK],
  ['edit with attached short body flag', 'gh pr edit 5 -bnope', BLOCK],
  ['--body= form without proof', 'gh pr create --body=nope', BLOCK],
  ['body file without proof', `gh pr create -t x -F ${badBody}`, BLOCK],
  ['missing body file', 'gh pr create -t x --body-file /nope.md', BLOCK],
  ['stdin body without proof', 'echo nope | gh pr create -F -', BLOCK],
  ['literal backslash-n is not a newline', 'gh pr create --body "summary\\n## Proof\\nNo screenshots: cli\\nBefore: a\\nAfter: b\\nok"', BLOCK],
  // proof outside the body does not count
  ['proof in the title', 'gh pr create --title "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b" --body "nothing"', BLOCK],
  ['proof in the title, no body', "gh pr create --title '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b'", BLOCK],
  ['proof in an earlier command', "echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b' && gh pr create --body nope", BLOCK],
  ['proof in a trailing comment', "gh pr create --body 'nope' # '## Proof'", BLOCK],
  ['last body flag wins (proof first)', 'gh pr create --body "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok" --body nope', BLOCK],
  ['proof in an unrelated heredoc', "cat > x <<'A'\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nA\ngh pr create --body \"$(cat <<'B'\nno\nB\n)\"", BLOCK],
  // stdin: only this invocation's own stdin source counts
  ['stdin proof in an earlier command', "echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b' >/dev/null; echo nope | gh pr create -F -", BLOCK],
  ['stdin proof in a later command', "echo nope | gh pr create -F - ; echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b'", BLOCK],
  ['stdin proof mid-line after the invocation', 'echo nope | gh pr create -F - && echo x## Proof', BLOCK],
  ['stdin proof mid-line in the pipe source', "echo 'x## Proof' | gh pr create -F -", BLOCK],
  ['stdin with no source', 'gh pr create -F -', BLOCK],
  ['stdin proof in the previous command, no pipe', "echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b'; gh pr create -F -", BLOCK],
  ['stdin proof before ||, not a pipe', "echo '## Proof\nNo screenshots: cli\nBefore: a\nAfter: b' || gh pr create -F -", BLOCK],
  ['stdin from cat file pipe without proof', 'cat bad.md | gh pr create -F -', BLOCK],
  ['stdin from < redirect without proof', 'gh pr create --body-file - < bad.md', BLOCK],
  ['stdin from here-string without proof', 'gh pr create -F - <<< nope', BLOCK],
  // an unterminated `<<word` masks nothing
  ['misread << in quoted python', 'python3 -c "print(1<<y)\nprint(2)" && gh pr create --fill', BLOCK],
  ['unterminated heredoc', 'cat <<EOF\nx\ngh pr create --fill', BLOCK],
  // invocation shapes
  ['rtk-rewritten command', 'rtk gh pr create -b "x"', BLOCK],
  ['rtk proxy', 'rtk proxy gh pr create -b "x"', BLOCK],
  ['chained after cd', 'cd repo && gh pr create --title x --body "x"', BLOCK],
  ['path-prefixed gh', '/usr/bin/gh pr create --body nope', BLOCK],
  ['env assignment prefix', 'GH_TOKEN=x gh pr create --body nope', BLOCK],
  ['-R global flag', 'gh -R o/r pr create --body nope', BLOCK],
  ['--repo global flag', 'gh --repo o/r pr create --body nope', BLOCK],
  ['command substitution', 'url=$(gh pr create --body nope)', BLOCK],
  ['subshell', '(gh pr create --body nope)', BLOCK],
  ['new alias', 'gh pr new --body nope', BLOCK],
  ['if/then', 'if true; then gh pr create --fill; fi', BLOCK],
  ['loop do', 'for i in 1; do gh pr create --fill; done', BLOCK],
  ['else', 'if false; then :; else gh pr create --fill; fi', BLOCK],
  ['negation', '! gh pr create --fill', BLOCK],
  ['brace group', '{ gh pr create --fill; }', BLOCK],
  ['time', 'time gh pr create --fill', BLOCK],
  ['command builtin', 'command gh pr create --fill', BLOCK],
  ['nohup', 'nohup gh pr create --fill', BLOCK],
  ['env with assignments', 'env GH_PAGER=cat A=1 gh pr create --fill', BLOCK],
  ['timeout', 'timeout 60 gh pr create --fill', BLOCK],
  ['sudo', 'sudo gh pr create --fill', BLOCK],
  ['stacked wrappers', 'sudo env A=1 nohup timeout 5s gh pr create --fill', BLOCK],
  ['--repo between pr and verb', 'gh pr --repo o/r create --fill', BLOCK],
];

for (const [name, command, expected, opts] of cases) {
  test(`${expected === ALLOW ? 'allows' : 'blocks'}: ${name}`, () => {
    const { status, stderr } = run(command, opts);
    assert.strictEqual(status, expected, stderr);
  });
}

// The Proof section needs a before/after pair of the change running: Before:/After: lines or a `| Before | After |` table.
writeFileSync(join(dir, 'nopair.md'), '# t\n\n## Proof\nNo screenshots: cli\n- Tests: `node --test` → 9 pass\n');
// The proof template's text pair must pass on its own: screenshot table rows stripped so they can't carry it, and the
// opt-out line a non-UI PR adds in their place.
const template = readFileSync(new URL('../skills/code-review/templates/pr-proof.md', import.meta.url), 'utf8');
const templateText = template.split('\n').filter((line) => !line.startsWith('|')).join('\n').replace('## Proof\n', '## Proof\nNo screenshots: cli\n');
writeFileSync(join(dir, 'waiting.md'), templateText);
// A finished body: the full check has its result.
writeFileSync(join(dir, 'template.md'), templateText.replace(/^(\*\*Full check:\*\*) .*$/m, '$1 `make test` → 12 passed'));
const pairCases = [
  ['bullet lines', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- Before: `cli x` → error\n- After: `cli x` → ok"', ALLOW],
  ['bold labels', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n**Before:** shot\n**After:** shot"', ALLOW],
  ['screenshot table', 'gh pr create --attach a.png --attach b.png --body "x\n## Proof\n| | Before | After |\n|---|---|---|\n| home | ![a](a.png) | ![b](b.png) |"', ALLOW],
  ['gap written on the Before line', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- Before: not captured — new repo\n- After: ok\n- Not verified: before"', ALLOW],
  ['pair in the details block under Proof', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- Tests: ok\n<details>\n\nBefore: a\nAfter: b\n</details>"', ALLOW],
  ['proof template text pair, no table', 'gh pr create -F template.md', ALLOW],
  ['parenthetical before the colon', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\nBefore (base abc123):\nold\nAfter (head def456):\nnew"', ALLOW],
  ['bold word, colon outside', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n**Before**: a\n**After**: b"', ALLOW],
  ['lowercase labels', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- before: a\n- after: b"', ALLOW],
  ['pair after a fence that prints a ## line', 'gh pr create -F - <<\'EOF\'\nx\n## Proof\nNo screenshots: cli\n```\n## Heading in output\n```\n- Before: a\n- After: b\nEOF', ALLOW],
  ['pair after a ~~~ fence that prints a ## line', 'gh pr create -F - <<\'EOF\'\nx\n## Proof\nNo screenshots: cli\n~~~\n## Heading in output\n~~~\n- Before: a\n- After: b\nEOF', ALLOW],
  ['pair under ### subsections', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n### Tests\nok\n### Before / After\nBefore: a\nAfter: b"', ALLOW],
  ['heading without a pair', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- Tests: `node --test` → 9 pass"', BLOCK],
  ['only an After line', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- After: ok"', BLOCK],
  ['prose mentioning before and after', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\nafter the fix it works, before it did not"', BLOCK],
  ['line-start prose without a colon', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\nAfter the fix it works\nBefore the fix it crashed"', BLOCK],
  ['prose with a colon later in the line', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- After the fix: works\n- Before we merged: broken"', BLOCK],
  ['labels mid-line', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\n- Tests: 3 fail before: 9 pass after: ok"', BLOCK],
  ['parenthetical not followed by a colon', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\nBefore (x) it was\nAfter (y) it is"', BLOCK],
  ['pair above the Proof heading', 'gh pr create --body "Before: a\nAfter: b\n## Proof\nNo screenshots: cli\nok"', BLOCK],
  ['pair in a later section', 'gh pr create --body "x\n## Proof\nNo screenshots: cli\nok\n## Notes\nBefore: a\nAfter: b"', BLOCK],
  ['body file without a pair', 'gh pr create -F nopair.md', BLOCK],
  ['echo pipe without a pair', "echo '## Proof' | gh pr create -F -", BLOCK],
  ['here-string without a pair', "gh pr create -F - <<< '## Proof'", BLOCK],
  ['printf without a pair', "printf '## Proof\\nNo screenshots: cli\\nok' | gh pr create -F -", BLOCK],
];
test('the proof template with its waiting full check is refused', () => {
  const { status, stderr } = run('gh pr create -F waiting.md');
  assert.strictEqual(status, BLOCK, stderr);
  assert.match(stderr, /Full check/);
});
for (const [name, command, expected] of pairCases) {
  test(`pair: ${expected === ALLOW ? 'allows' : 'blocks'}: ${name}`, () => {
    const { status, stderr } = run(command);
    assert.strictEqual(status, expected, stderr);
    if (expected === BLOCK) assert.match(stderr, /no before\/after pair/);
  });
}

test('pair block message says tests alone do not count and how to record a gap', () => {
  const { stderr } = run('gh pr create --body "x\n## Proof\nNo screenshots: cli\nok"');
  assert.match(stderr, /Test-runner output alone does not count/);
  assert.match(stderr, /Before: not captured/);
});

test('a body with no Proof heading gets the heading message, not the pair one', () => {
  const { stderr } = run('gh pr create --body "x"');
  assert.match(stderr, /has no `## Proof` section/);
  assert.doesNotMatch(stderr, /before\/after pair/);
});

// The hook runs before the command, so a body file written by the same command is read stale or missing.
const sameCallWrites = [
  ['new file', "cat > new.md <<'EOF'\n# t\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok\nEOF\ngh pr create --body-file new.md"],
  ['older file without proof', "cat > bad.md <<'EOF'\n# t\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok\nEOF\ngh pr create -F bad.md"],
  ['older file with proof, new heredoc without', "cat > ok.md <<'EOF'\n# t\nno proof now\nEOF\ngh pr create --body-file ok.md"],
  ['append redirect', 'echo x >> ok.md; gh pr create -F ok.md'],
  ['tee -a', `echo x | tee -a ${okBody} && gh pr create -F ok.md`],
  ['$(cat file) body', 'echo x > ok.md && gh pr create --body "$(cat ok.md)"'],
  ['stdin from cat pipe', 'echo x > ok.md; cat ok.md | gh pr create -F -'],
  ['cp over the body file', `cp ${badBody} ok.md && gh pr create -F ok.md`],
  ['cp to a new body file', 'cp bad.md fresh.md && gh pr create -F fresh.md'],
  ['mv onto the body file', 'mv bad.md ok.md; gh pr create --body-file ok.md'],
  ['sed -i on the body file', "sed -i 's/Proof/x/' ok.md && gh pr create -F ok.md"],
  ['clobber redirect', 'echo x >| ok.md && gh pr create -F ok.md'],
  ['written through an env-var path', "cat > \"$HOME/ok.md\" <<'EOF'\n# t\nno proof now\nEOF\ngh pr create -F ~/ok.md"],
];
for (const [name, command] of sameCallWrites) {
  test(`blocks a body file written in the same call: ${name}`, () => {
    const { status, stderr } = run(command);
    assert.strictEqual(status, BLOCK);
    assert.match(stderr, /write the body file in a separate Bash call — the hook reads it before your command runs/i);
  });
}

// Round-two targeted review: each of these kills a mutation that the table above let survive.
const mutationKillers = [
  ['last stdin redirect wins', `gh pr create -F - < ${okBody} < ${badBody}`, BLOCK],
  ['only the invocation\'s own heredoc counts', "cat <<'A' >/dev/null\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nA\ngh pr create -F - <<'B'\nnope\nB", BLOCK],
  ['unterminated stdin heredoc is not a body', 'gh pr create -F - <<EOF\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b', BLOCK],
  ['a write AFTER the invocation is fine', 'gh pr create -F ok.md && echo done > ok.md', ALLOW],
  ['last short -b wins', 'gh pr create -b "## Proof\nNo screenshots: cli\nBefore: a\nAfter: b" -b no', BLOCK],
  ['reading the body via a cat pipe is not a write', 'cat ok.md | gh pr create -F -', ALLOW],
];
for (const [name, command, expected] of mutationKillers) {
  test(`${expected === ALLOW ? 'allows' : 'blocks'}: ${name}`, () => {
    const { status, stderr } = run(command);
    assert.strictEqual(status, expected, stderr);
  });
}

// The Proof section shows screenshots, or a `No screenshots: <why>` line; every local image path needs its own --attach.
const PAIR = '## Proof\nBefore: a\nAfter: b\n';
const NO_SHOT = /has no screenshot/;
const UNATTACHED = /no matching --attach/;
writeFileSync(join(dir, 'shot.md'), `# t\n\n${PAIR}![Home after](shots/home-after.png)\n`);
writeFileSync(join(dir, 'textonly.md'), `# t\n\n${PAIR}`);
const shotCases = [
  ['local image with its --attach', `gh pr create --attach shots/a.png --body "x\n${PAIR}![A after](shots/a.png)"`, ALLOW],
  ['--attach= form with #alt text', `gh pr create --body "x\n${PAIR}![A after](shots/a.png)" --attach='shots/a.png#A after'`, ALLOW],
  ['--attach after a heredoc body', `gh pr create --body "$(cat <<'EOF'\nx\n${PAIR}![A after](shots/a.png)\nEOF\n)" --attach shots/a.png`, ALLOW],
  ['--attach under ~ matches the expanded body path', `gh pr create --attach ~/a.png --body "x\n${PAIR}![A](${toShellPath(join(dir, 'a.png'))})"`, ALLOW],
  ['edit body file with image and --attach', 'gh pr edit 5 -F shot.md --attach shots/home-after.png', ALLOW],
  ['hosted image needs no --attach', `gh pr create --body "x\n${PAIR}![A](https://github.com/user-attachments/assets/1)"`, ALLOW],
  ['hosted <img> needs no --attach', `gh pr create --body "x\n${PAIR}<img alt='A' src='https://x.test/a.png'>"`, ALLOW],
  ['No screenshots line with a reason', `gh pr create --body "x\n${PAIR}No screenshots: no screen until t5c2"`, ALLOW],
  ['bold No screenshots line', `gh pr create --body "x\n${PAIR}- **No screenshots:** CLI only"`, ALLOW],
  ['edit with only a title', 'gh pr edit 5 --title x', ALLOW],
  ['edit with only --attach', 'gh pr edit 5 --attach shots/a.png', ALLOW],
  ['neither screenshot nor opt-out', `gh pr create --body "x\n${PAIR}"`, BLOCK, NO_SHOT],
  ['No screenshots line with no reason', `gh pr create --body "x\n${PAIR}No screenshots:   \nok"`, BLOCK, NO_SHOT],
  ['image only above the Proof section', `gh pr create --body "![A](https://x.test/a.png)\n${PAIR}"`, BLOCK, NO_SHOT],
  ['No screenshots line in a later section', `gh pr create --body "x\n${PAIR}## Notes\nNo screenshots: cli"`, BLOCK, NO_SHOT],
  ['edit body file with text-only proof', 'gh pr edit 5 --body-file textonly.md', BLOCK, NO_SHOT],
  ['local image without --attach', `gh pr create --body "x\n${PAIR}![A after](shots/a.png)"`, BLOCK, UNATTACHED],
  ['local <img> without --attach', `gh pr create --body "x\n${PAIR}<img alt='A' src='shots/a.png'>"`, BLOCK, UNATTACHED],
  ['one of two images attached', `gh pr create --attach shots/a.png --body "x\n${PAIR}![A](shots/a.png) ![B](shots/b.png)"`, BLOCK, /shots\/b\.png/],
  ['--attach of a different path', `gh pr create --attach ./shots/a.png --body "x\n${PAIR}![A](shots/a.png)"`, BLOCK, UNATTACHED],
  ['--attach on an earlier command does not count', `gh pr edit 4 --attach shots/a.png; gh pr create --body "x\n${PAIR}![A](shots/a.png)"`, BLOCK, UNATTACHED],
  ['opt-out does not excuse an unattached image', `gh pr create --body "x\n${PAIR}No screenshots: cli\n![A](shots/a.png)"`, BLOCK, UNATTACHED],
];
for (const [name, command, expected, message] of shotCases) {
  test(`screenshots: ${expected === ALLOW ? 'allows' : 'blocks'}: ${name}`, () => {
    const { status, stderr } = run(command);
    assert.strictEqual(status, expected, stderr);
    if (message) assert.match(stderr, message);
  });
}

test('screenshot block message shows the --attach pattern and the opt-out line', () => {
  const { stderr } = run(`gh pr create --body "x\n${PAIR}"`);
  assert.match(stderr, /--attach \S+-before\.png --attach \S+-after\.png/);
  assert.match(stderr, /No screenshots: <why>/);
});

test('block message shows the heredoc delimiter alone on its line', () => {
  const { stderr } = run('gh pr create --fill');
  assert.match(stderr, /\nEOF\n\)"/);
  assert.doesNotMatch(stderr, /EOF\)/);
  assert.doesNotMatch(stderr, /one-shot flag/);
});

test('block message after a push carries no stale flag advice', () => {
  const { stderr } = run('git push -u origin x && gh pr create --fill');
  assert.doesNotMatch(stderr, /commit.guard|one-shot flag|re-touch/i);
});

const ENVDIR = 'PRG_BODY_DIR';
test('env-var body paths resolve like the shell would', () => {
  for (const cmd of [
    'gh pr create --body-file "$HOME/ok.md"',
    `gh pr create --body-file \${${ENVDIR}}/ok.md`,
    `gh pr create -F $${ENVDIR}/ok.md`,
    'gh pr create --body "$(cat $HOME/ok.md)"',
  ]) assert.strictEqual(run(cmd, { env: { [ENVDIR]: dir } }).status, ALLOW, cmd);
});

test('an env-var path to a body without proof still blocks on the proof, not the path', () => {
  const { status, stderr } = run('gh pr create --body-file "$HOME/bad.md"');
  assert.strictEqual(status, BLOCK);
  assert.doesNotMatch(stderr, /literal path/);
});

test('an unset variable or an unsupported form is still rejected with the existing message', () => {
  for (const cmd of ['gh pr create --body-file "$PRG_NEVER_SET/b.md"', 'gh pr create --body-file "${HOME:-x}/ok.md"', 'gh pr create --body-file "$(pwd)/ok.md"']) {
    const { status, stderr } = run(cmd);
    assert.strictEqual(status, BLOCK, cmd);
    assert.match(stderr, /cannot resolve body file path .* Pass a literal path\./, cmd);
  }
});

const UNRESOLVED = /cannot resolve body file path .* Pass a literal path\./;
test('a variable the command assigns before gh holds the shell\'s value, so the path is rejected', () => {
  for (const cmd of [
    `export PRG_BODY=${badBody} && gh pr create --title t --body-file "$PRG_BODY"`,
    `PRG_BODY=${badBody}; gh pr create -F $PRG_BODY`,
    `PRG_BODY+=.x; gh pr create -F $PRG_BODY`,
    `local PRG_BODY=${badBody}; gh pr create -F "$PRG_BODY"`,
    `declare -x PRG_BODY="${badBody}"; gh pr create -F "\${PRG_BODY}"`,
    `typeset PRG_BODY=${badBody}; gh pr create -F "$PRG_BODY"`,
    `for PRG_BODY in ${badBody}; do gh pr create -F "$PRG_BODY"; done`,
    'read -r PRG_BODY < list.txt && gh pr create -F "$PRG_BODY"',
    'unset PRG_BODY; gh pr create -F "$PRG_BODY"',
    `printf -v PRG_BODY %s ${badBody}; gh pr create -F "$PRG_BODY"`,
    'mapfile -t PRG_BODY < list.txt; gh pr create -F "$PRG_BODY"',
    `HOME=${dir}/sub; gh pr create -F ~/ok.md`,
  ]) {
    const { status, stderr } = run(cmd, { env: { PRG_BODY: okBody } });
    assert.strictEqual(status, BLOCK, cmd);
    assert.match(stderr, UNRESOLVED, cmd);
  }
});

test('a long command full of $VAR words stays fast (assignment scan is linear)', () => {
  const started = Date.now();
  run(`read -r X < f; ls ${'$HOME/x '.repeat(30000)}; gh pr create -F ok.md`);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test('a prefix assignment on gh itself or to another variable leaves the hook value in place', () => {
  for (const cmd of ['PRG_BODY=x gh pr create -F "$PRG_BODY"', 'PRG_OTHER=x; gh pr create -F "$PRG_BODY"']) {
    assert.strictEqual(run(cmd, { env: { PRG_BODY: okBody } }).status, ALLOW, cmd);
  }
});

test('$PWD and $OLDPWD follow the session cwd, not the hook process, so they are rejected', () => {
  for (const cmd of ['gh pr create -F "$PWD/ok.md"', 'gh pr create --body-file ${OLDPWD}/ok.md']) {
    const { status, stderr } = run(cmd, { env: { PWD: dir, OLDPWD: dir } });
    assert.strictEqual(status, BLOCK, cmd);
    assert.match(stderr, UNRESOLVED, cmd);
  }
});

test('block message points at heredoc / --body-file and the session cwd', () => {
  const { stderr } = run('gh pr create --body "x"');
  assert.match(stderr, /heredoc/);
  assert.match(stderr, /--body-file/);
  assert.match(stderr, /session cwd/);
});

test('allows unparseable input', () => {
  assert.strictEqual(spawnSync('node', [hook], { input: 'not json' }).status, ALLOW);
});

const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const nLines = (n) => 'x\n'.repeat(n);
// A repo whose HEAD is one commit past branch `base`; `files` is {name: text} added on top.
const repoAhead = (files) => {
  const repo = mkdtempSync(join(dir, 'repo-'));
  git(repo, 'init', '-q', '-b', 'master');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(repo, 'branch', 'base');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feat');

  return repo;
};
const SIZE_BODY = 'x\n## Proof\nNo screenshots: cli\nBefore: a\nAfter: b\nok';
const create = (body, base = '--base base') => `gh pr create ${base} --body "${body}"`;
const sizeCases = [
  ['801 changed lines', { 'a.txt': nLines(801) }, create(SIZE_BODY), BLOCK, /801 changed lines[\s\S]*Size-exempt: <reason>/],
  ['exactly 800 changed lines', { 'a.txt': nLines(800) }, create(SIZE_BODY), ALLOW],
  ['lockfile lines are not counted', { 'pnpm-lock.yaml': nLines(900), 'a.txt': nLines(10) }, create(SIZE_BODY), ALLOW],
  ['Size-exempt line with a reason', { 'a.txt': nLines(900) }, create(`${SIZE_BODY}\nSize-exempt: generated fixtures`), ALLOW],
  ['Size-exempt line with no reason', { 'a.txt': nLines(900) }, create(`${SIZE_BODY}\nSize-exempt:   \nok`), BLOCK, /changed lines/],
  ['gh pr edit is not size-checked', { 'a.txt': nLines(900) }, `gh pr edit 5 --body "${SIZE_BODY}"`, ALLOW],
  ['gh pr edit with an explicit --base is not size-checked', { 'a.txt': nLines(900) }, `gh pr edit 5 --base base --body "${SIZE_BODY}"`, ALLOW],
  ['non-ASCII lockfile path is not counted', { 'ü/pnpm-lock.yaml': nLines(900) }, create(SIZE_BODY), ALLOW],
  ['NuGet packages.lock.json is not counted', { 'packages.lock.json': nLines(900), 'a.txt': nLines(10) }, create(SIZE_BODY), ALLOW],
  ['--base inside a quoted body is not the base', { 'a.txt': nLines(801) }, create(`${SIZE_BODY}\nrun gh with --base nope`), BLOCK, /801 changed lines/],
  ['--base inside a heredoc body is not the base', { 'a.txt': nLines(801) }, `gh pr create --base base --body "$(cat <<'EOF'\n${SIZE_BODY}\nrun gh with --base nope\nEOF\n)"`, BLOCK, /801 changed lines/],
  ['unknown --base fails open', { 'a.txt': nLines(900) }, create(SIZE_BODY, '--base nope'), ALLOW],
  ['no --base and no origin/HEAD fails open', { 'a.txt': nLines(900) }, create(SIZE_BODY, ''), ALLOW],
  ['cwd that is not a git repo fails open', null, create(SIZE_BODY), ALLOW],
];
for (const [name, files, command, expected, message] of sizeCases) {
  test(`size: ${expected === ALLOW ? 'allows' : 'blocks'}: ${name}`, () => {
    const { status, stderr } = run(command, { cwd: files ? repoAhead(files) : dir });
    assert.strictEqual(status, expected, stderr);
    if (message) assert.match(stderr, message);
  });
}

for (const flag of ['--base=base', '-B base', '-Bbase']) {
  test(`size: reads the base from ${flag}`, () => {
    const { status } = run(create(SIZE_BODY, flag), { cwd: repoAhead({ 'a.txt': nLines(801) }) });
    assert.strictEqual(status, BLOCK);
  });
}

// The child sees process.platform as win32 while its path and os modules stay the host's, and its temp dir is `dir`:
// only the Git Bash mapping (toNativePath, tested in commit-attribution-guard.test.mjs) differs from a plain run, so
// each path.resolve call site is checked on every OS.
describe('FEATURE: pr-proof-guard under Git Bash', () => {
  const preload = join(dir, 'as-win32.cjs');
  writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
  const runAsWin32 = (command) => spawnSync(process.execPath, ['--require', preload, hook], {
    input: JSON.stringify({ tool_input: { command }, cwd: dirname(dir) }),
    env: { ...process.env, HOME: dir, TMPDIR: dir, TEMP: dir, TMP: dir },
    encoding: 'utf8',
  });

  describe('GIVEN a body file with proof in the temp dir', () => {
    it('WHEN --body-file names it as /tmp/ok.md THEN the PR is allowed', () => {
      const { status, stderr } = runAsWin32('gh pr create --body-file /tmp/ok.md');

      assert.strictEqual(status, ALLOW, stderr);
    });

    it('WHEN --body-file is relative after cd /tmp/sub THEN the PR is allowed', () => {
      const { status, stderr } = runAsWin32('cd /tmp/sub && gh pr create --body-file only-in-sub.md');

      assert.strictEqual(status, ALLOW, stderr);
    });

    it('WHEN the same command writes /tmp/ok.md first THEN the block names the mapped file as touched', () => {
      const { status, stderr } = runAsWin32('echo x > /tmp/ok.md && gh pr create -F /tmp/ok.md');

      assert.deepStrictEqual([status, stderr.includes(`touches ${join(dir, 'ok.md')} before gh reads it`)], [BLOCK, true], stderr);
    });
  });

  describe('GIVEN a body file without proof in the temp dir', () => {
    it('WHEN --body-file names it as /tmp/bad.md THEN the PR is blocked for the missing Proof section', () => {
      const { status, stderr } = runAsWin32('gh pr create --body-file /tmp/bad.md');

      assert.deepStrictEqual([status, /no `## Proof` section/.test(stderr)], [BLOCK, true], stderr);
    });
  });
});
