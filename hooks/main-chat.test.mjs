// Run: node --test hooks/main-chat.test.mjs
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const REPO = join(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { MAX, splitParts } = require('./main-chat.js');
const { cloudParts } = require('./cloud-context.js');
const read = (file) => readFileSync(join(REPO, file), 'utf8');
const settings = JSON.parse(read('settings.json'));
const rules = read('MAIN-CHAT.md');

function contextOf(script, part, env = {}, input = '') {
  const { stdout, status } = spawnSync(process.execPath, [script, String(part)], { encoding: 'utf8', input, env: { ...process.env, ...env } });
  assert.equal(status, 0);

  if (!stdout) return '';
  const { hookEventName, additionalContext } = JSON.parse(stdout).hookSpecificOutput;
  assert.equal(hookEventName, 'SessionStart', 'Claude Code drops context under another event name');

  return additionalContext;
}

function partsWired(config, script, folder) {
  const wired = config.hooks.SessionStart
    .flatMap((entry) => entry.hooks.map((hook) => hook.command))
    .filter((command) => command.includes(script));
  assert.deepEqual(wired, wired.map((_, index) => `node "${folder}/hooks/${script}" ${index}`), 'the exact commands');

  return wired.map((_, index) => index);
}

describe('main chat rules', () => {
  it('WHEN AGENTS.md names the heading to look for THEN MAIN-CHAT.md starts with it', () => {
    const [, heading] = read('AGENTS.md').match(/under the heading "([^"]+)"/);
    assert.ok(rules.startsWith(`# ${heading}\n`), heading);
  });

  it('WHEN a session starts THEN the wired parts together print all of MAIN-CHAT.md', () => {
    const wired = partsWired(settings, 'main-chat.js', '$HOME/.claude');
    assert.deepEqual(wired, splitParts(rules).map((_, index) => index), 'one command per part in settings.json');
    assert.equal(wired.map((part) => contextOf(join(REPO, 'hooks/main-chat.js'), part)).join(''), rules);
  });

  it('WHEN the plugin form runs in a cloud session THEN its wired parts carry the main chat rules too', () => {
    const wired = partsWired(JSON.parse(read('hooks/hooks.json')), 'cloud-context.js', '${CLAUDE_PLUGIN_ROOT}');
    const script = join(REPO, 'hooks/cloud-context.js');
    assert.ok(cloudParts().length <= wired.length, `${cloudParts().length} parts, ${wired.length} wired in hooks.json`);
    const printed = wired.map((part) => contextOf(script, part, { CLAUDE_CODE_REMOTE: 'true' })).join('');
    for (const file of ['AGENTS.md', 'MAIN-CHAT.md', 'skills/grug/SKILL.md']) assert.ok(printed.includes(read(file)), file);
    assert.equal(contextOf(script, 0, { CLAUDE_CODE_REMOTE: '' }), '', 'nothing outside the cloud');
  });

  it('WHEN a part is printed THEN it stays under the length at which Claude Code cuts it', () => {
    for (const part of [...splitParts(rules), ...cloudParts()]) assert.ok(part.length <= MAX, `${part.length} characters: ${part.trim().slice(0, 40)}`);
  });

  it('WHEN a chat starts, clears or compacts THEN the hook runs; a resumed chat still has the text', () => {
    const entry = settings.hooks.SessionStart.find(({ hooks }) => hooks[0].command.includes('main-chat.js'));
    assert.equal(entry.matcher, 'startup|clear|compact');
  });

  it('WHEN MAIN-CHAT.md is missing THEN the first part says so', () => {
    const root = mkdtempSync(join(tmpdir(), 'main-chat-'));
    try {
      mkdirSync(join(root, 'hooks'));
      copyFileSync(join(REPO, 'hooks/main-chat.js'), join(root, 'hooks/main-chat.js'));
      assert.match(contextOf(join(root, 'hooks/main-chat.js'), 0), /^The main chat rules did not load \(ENOENT.*Tell the user\.$/);
      assert.equal(contextOf(join(root, 'hooks/main-chat.js'), 1), '');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('WHEN the problem log has a row older than 7 days THEN a chat in this folder is told so, and no other', async () => {
    const root = mkdtempSync(join(tmpdir(), 'main-chat-'));
    const log = join(root, 'state/harness-problems.md');
    const dayBefore = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const row = (date) => `${date} · repo · what broke · what was done\n`;
    const [old, fresh] = [dayBefore(9), dayBefore(2)];
    const reminder = (rows) => `\n\nThe problem log has ${rows} rows, the oldest from ${old}. Offer the user once to go through them with skill:wrap-up.`;
    const here = JSON.stringify({ cwd: root });
    const cases = [
      ['an old and a new row', row(fresh) + row(old), here, reminder(2)],
      ['a row without a date', `no date · repo\n${row(old)}${row(fresh)}`, here, reminder(2)],
      ['only new rows', row(fresh), here, ''],
      ['no log', null, here, ''],
      ['a subfolder', row(old), JSON.stringify({ cwd: join(root, 'hooks') }), ''],
      ['no input', row(old), '', ''],
    ];
    try {
      for (const folder of ['hooks', 'state']) mkdirSync(join(root, folder));
      copyFileSync(join(REPO, 'hooks/main-chat.js'), join(root, 'hooks/main-chat.js'));
      writeFileSync(join(root, 'MAIN-CHAT.md'), '# Rules\n');
      for (const [name, text, input, line] of cases) {
        rmSync(log, { force: true });
        if (text !== null) writeFileSync(log, text);
        assert.equal(contextOf(join(root, 'hooks/main-chat.js'), 0, {}, input), `# Rules\n${line}`, name);
      }
      // The input stays open: the rules must come all the same.
      const open = spawn(process.execPath, [join(root, 'hooks/main-chat.js'), '0'], { timeout: 10_000 });
      let printed = '';
      open.stdout.on('data', (chunk) => { printed += chunk; });
      await once(open, 'close');
      assert.match(printed, /# Rules/, 'an input that nobody closes');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('WHEN an agent loads AGENTS.md THEN it gets the pointer and none of the moved sections', () => {
    const shared = read('AGENTS.md') + read('CLAUDE.md');
    assert.ok(shared.includes('Heading not there → your first tool call, before any other work or answer, is Read `~/.claude/MAIN-CHAT.md`. Subagents never read it.'));
    for (const [heading] of rules.matchAll(/^## .+$/gm)) assert.ok(!shared.includes(`\n${heading}\n`), heading);
  });
});
