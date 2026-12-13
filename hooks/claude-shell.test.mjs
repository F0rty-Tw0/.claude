import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const snippet = new URL('../linux/claude-shell.zsh', import.meta.url).pathname;
const hasZsh = spawnSync('zsh', ['-c', 'true']).status === 0;
const zsh = (env, line) => spawnSync('zsh', ['-fc', `source ${snippet}; ${line}`], { env, encoding: 'utf8' });

test('agent shell: unmatched glob and arithmetic text pass through literally', { skip: !hasZsh }, () => {
  for (const arg of ['/nonexistent/x*', '100*141/118', 'review_v3/txt_*']) {
    const r = zsh({ CLAUDECODE: '1', PATH: process.env.PATH }, `echo ${arg}`);
    assert.equal(r.status, 0, arg);
    assert.equal(r.stdout.trim(), arg);
  }
});
test('human shell: still errors on an unmatched glob', { skip: !hasZsh }, () => {
  const r = zsh({ PATH: process.env.PATH }, 'echo /nonexistent/x*');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no matches found/);
});
const zshenv = new URL('../linux/.zshenv', import.meta.url);
// zsh -c (no -f) reads $ZDOTDIR/.zshenv first, as the Claude Code tool shell does with ~/.zshenv.
const viaZshenv = (env) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-shell-'));
  const text = readFileSync(zshenv, 'utf8');
  assert.equal(text.split('~/.claude/linux/claude-shell.zsh').length - 1, 2); // the -r guard and the source
  writeFileSync(join(dir, '.zshenv'), text.replaceAll('~/.claude/linux/claude-shell.zsh', snippet));
  try { return spawnSync('zsh', ['-c', 'echo /nonexistent/x*'], { env: { PATH: process.env.PATH, ZDOTDIR: dir, ...env }, encoding: 'utf8' }); }
  finally { rmSync(dir, { recursive: true, force: true }); }
};
test('agent shell: .zshenv makes an unmatched glob literal under zsh -c', { skip: !hasZsh }, () => {
  const r = viaZshenv({ CLAUDECODE: '1' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), '/nonexistent/x*');
});
test('human shell: .zshenv leaves zsh strict without CLAUDECODE', { skip: !hasZsh }, () => {
  const r = viaZshenv({});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no matches found/);
});
test('zshenv backup sources the snippet, zshrc no longer does, AGENTS.md carries the find rule', () => {
  assert.match(readFileSync(zshenv, 'utf8'), /^\[\[ -r ~\/\.claude\/linux\/claude-shell\.zsh \]\] && source ~\/\.claude\/linux\/claude-shell\.zsh\n$/);
  assert.doesNotMatch(readFileSync(new URL('../linux/.zshrc', import.meta.url), 'utf8'), /claude-shell\.zsh/);
  assert.match(readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8'), /find \.\/-/);
});
