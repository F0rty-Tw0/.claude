// Run: node --test hooks/main-chat.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

function contextOf(script, part, env = {}) {
  const { stdout, status } = spawnSync(process.execPath, [script, String(part)], { encoding: 'utf8', env: { ...process.env, ...env } });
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

  it('WHEN an agent loads AGENTS.md THEN it gets the pointer and none of the moved sections', () => {
    const shared = read('AGENTS.md') + read('CLAUDE.md');
    assert.ok(shared.includes('Heading not there → your first tool call, before any other work or answer, is Read `~/.claude/MAIN-CHAT.md`. Subagents never read it.'));
    for (const [heading] of rules.matchAll(/^## .+$/gm)) assert.ok(!shared.includes(`\n${heading}\n`), heading);
  });
});
