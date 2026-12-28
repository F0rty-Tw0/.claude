// Run: node --test hooks/agent-start.test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const REPO = join(import.meta.dirname, '..');
const read = (file) => readFileSync(join(REPO, file), 'utf8');
const settings = JSON.parse(read('settings.json'));

describe('what agents start with', () => {
  const OWN_CLIENTS = ['mcp__claude-artifacts', 'mcp__claude-in-chrome', 'mcp__claude_ai_Claude_Docs', 'mcp__claude-code-remote', 'mcp__easel'];
  // designer and writer make pages; the orchestrator lists its few tools itself.
  const KEEP_ALL = ['designer', 'writer', 'orchestrator'];
  const agents = readdirSync(join(REPO, 'agents')).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3));

  for (const name of agents.filter((agent) => !KEEP_ALL.includes(agent))) {
    it(`WHEN ${name} starts THEN it has no artifact, browser, docs, cloud or chart tools`, () => {
      const line = read(`agents/${name}.md`).split('---')[1].match(/^disallowedTools: (.+)$/m);
      const denied = line?.[1].split(', ') ?? [];
      assert.deepEqual(OWN_CLIENTS.filter((server) => !denied.includes(server)), []);
    });
  }

  // Not files of this repo; a name in neither place is a typo.
  const BUILTIN = ['claude-api', 'claude-approvals', 'dataviz', 'eval-builder', 'fewer-permission-prompts', 'keybindings-help', 'loop', 'schedule', 'update-config'];
  // Skills of the claude.ai account, seen in the skill list on 2026-12-28.
  const ACCOUNT = ['android-widget-builder', 'built-in-browser', 'chrome-browser', 'computer-use', 'deep-research', 'docs', 'docx', 'google-workspace', 'import-memory', 'iphone-widget-builder', 'morning', 'pdf', 'pptx', 'skill-creator', 'xlsx'].map((name) => `anthropic-skills:${name}`);
  const overrides = Object.entries(settings.skillOverrides);

  it('WHEN a skill is trimmed THEN its value is one Claude Code knows', () => {
    assert.deepEqual(overrides.filter(([, value]) => !['name-only', 'user-invocable-only', 'off'].includes(value)), []);
  });

  it('WHEN an account skill is trimmed THEN it is a known one', () => {
    assert.deepEqual(overrides.map(([name]) => name).filter((name) => name.startsWith('anthropic-skills:') && !ACCOUNT.includes(name)), []);
  });

  for (const [name, value] of overrides.filter(([key]) => !key.startsWith('anthropic-skills:'))) {
    it(`WHEN ${name} is trimmed in the skill list THEN it exists, and a skill can still load by name`, () => {
      const isSkill = BUILTIN.includes(name) || existsSync(join(REPO, 'skills', name, 'SKILL.md'));
      assert.ok(isSkill || existsSync(join(REPO, 'commands', `${name}.md`)), 'no such skill or command');
      assert.equal(value, isSkill ? 'name-only' : 'user-invocable-only', 'a skill must stay loadable for flow, plan and agents');
    });
  }

  // Account skills are left out: their names (docx, pdf, ...) say what they are for.
  it('WHEN a skill loses its description THEN AGENTS.md or MAIN-CHAT.md says what to load it for', () => {
    const lineOf = (file, start) => {
      const line = read(file).split('\n').find((text) => text.startsWith(start));
      assert.ok(line, `${file} has no line that starts with: ${start}`);

      return line;
    };
    const pointers = lineOf('AGENTS.md', '- Skills listed without a description still load by name.') + lineOf('MAIN-CHAT.md', 'More than the list in AGENTS.md "Code":');
    const trimmed = overrides.filter(([name, value]) => value === 'name-only' && !name.startsWith('anthropic-skills:')).map(([name]) => name);
    const pointed = [...new Set([...pointers.matchAll(/[^\s;.:] → `([\w-]+)`/g)].map((match) => match[1]))];
    assert.deepEqual(pointed.sort(), trimmed.sort());
  });
});
