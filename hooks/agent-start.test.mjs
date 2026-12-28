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
  for (const [name, value] of Object.entries(settings.skillOverrides).filter(([key]) => !key.startsWith('anthropic-skills:'))) {
    it(`WHEN ${name} is trimmed in the skill list THEN it exists, and a skill can still load by name`, () => {
      const isSkill = BUILTIN.includes(name) || existsSync(join(REPO, 'skills', name, 'SKILL.md'));
      assert.ok(isSkill || existsSync(join(REPO, 'commands', `${name}.md`)), 'no such skill or command');
      if (isSkill) assert.equal(value, 'name-only', 'flow, plan and agents could not load it');
    });
  }

  it('WHEN a skill loses its description THEN AGENTS.md says what to load it for', () => {
    const line = read('AGENTS.md').split('\n').find((text) => text.startsWith('- Skills listed without a description still load by name.'));
    for (const name of ['playwright-best-practices', 'deflaky', 'angular-developer', 'modern-web-guidance', 'frontend-design', 'pnpm-best-practices', 'dataviz', 'claude-api']) {
      assert.ok(line.includes(`\`${name}\``), name);
      assert.equal(settings.skillOverrides[name], 'name-only', name);
    }
  });
});
