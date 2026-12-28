// Run: node --test scripts/team-noise.test.mjs
import { test } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';

const mainChat = readFileSync(new URL('../MAIN-CHAT.md', import.meta.url), 'utf8');

test('Task 6.2 MAIN-CHAT.md: agents are spawned without name', () => {
  const bullet = mainChat.split('\n').find((l) => l.includes('**Agent lifecycle.**'));
  assert.match(bullet, /Spawn agents without `name`/);
  assert.match(bullet, /idle_notification/);
  assert.match(bullet, /SendMessage` reaches an unnamed agent by id/);
  assert.match(bullet, /Name one only when the user asks for a team/);
});
