import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

const REPO = join(import.meta.dirname, '..');
const homes = [];

// The script mirrors its whole checkout. In the cloud that is a clean clone; the live ~/.claude also holds
// transcripts and handoffs (15 GB on 2026-11-15), and mirroring that once per setUp never finished. So run the
// script from a copy that holds only what git would clone, plus new files not yet committed.
function cleanCheckout() {
  const src = mkdtempSync(join(tmpdir(), 'cloud-setup-src-'));
  homes.push(src);
  const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  for (const file of listed.stdout.split('\0').filter((file) => file && existsSync(join(REPO, file)))) {
    mkdirSync(dirname(join(src, file)), { recursive: true });
    cpSync(join(REPO, file), join(src, file));
  }
  return src;
}
const SCRIPT = join(cleanCheckout(), 'scripts', 'cloud-setup.sh');

const HARNESS_START = { hooks: [{ type: 'command', command: 'harness-start.sh' }] };

// Fresh cloud home (what the harness and `claude plugin marketplace add` leave), then the script.
function setUp({ withRtk, failingJq = false }) {
  const home = mkdtempSync(join(tmpdir(), 'cloud-setup-'));
  homes.push(home);
  const dst = join(home, '.claude');
  mkdirSync(dst);
  const harness = {
    extraKnownMarketplaces: { f42: { source: { source: 'github', repo: 'F0rty-Tw0/.claude' } } },
    enabledPlugins: { 'f42@f42': true, 'other@mkt': true },
    effortLevel: 'low',
    harnessOnly: 1,
    env: { HARNESS_ENV: '1' },
    hooks: { SessionStart: [HARNESS_START] },
  };
  writeFileSync(join(dst, 'settings.json'), JSON.stringify(harness));
  // What the cloud harness writes to ~/.gitconfig.
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Claude\n\temail = noreply@anthropic.com\n[commit]\n\tgpgsign = true\n' +
    '[url "https://github.com/"]\n\tinsteadOf = git@github.com:\n');
  writeFileSync(join(dst, 'stop-hook-git-check.sh'), 'harness');
  const bin = join(home, 'bin');
  mkdirSync(bin);
  if (withRtk) {
    writeFileSync(join(bin, 'rtk'), '#!/bin/sh\n');
    chmodSync(join(bin, 'rtk'), 0o755);
  }
  if (failingJq) {
    writeFileSync(join(bin, 'jq'), '#!/bin/sh\nexit 5\n');
    chmodSync(join(bin, 'jq'), 0o755);
  }
  const env = { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  const result = spawnSync('bash', [SCRIPT], { env, encoding: 'utf8' });
  const settings = JSON.parse(readFileSync(join(dst, 'settings.json'), 'utf8'));
  const commands = (settings.hooks?.PreToolUse ?? []).flatMap((entry) => entry.hooks.map((hook) => hook.command));
  return { home, dst, result, settings, commands };
}

const { home, dst, result, settings, commands } = setUp({ withRtk: false });

describe('cloud-setup', () => {
  after(() => homes.forEach((home) => rmSync(home, { recursive: true, force: true })));

  it('WHEN run THEN it exits 0', () => assert.equal(result.status, 0, result.stderr));

  it('WHEN run THEN memory files, agents and skills land in ~/.claude and harness files stay', () => {
    for (const file of ['CLAUDE.md', 'AGENTS.md', 'MAIN-CHAT.md', 'agents/executor.md', 'skills/grug/SKILL.md', 'hooks/nul-guard.js']) {
      assert.ok(existsSync(join(dst, file)), file);
    }
    assert.ok(!existsSync(join(dst, '.git')));
    assert.equal(readFileSync(join(dst, 'stop-hook-git-check.sh'), 'utf8'), 'harness');
  });

  it('WHEN merged THEN harness keys stay, ours land, and session-owned keys are dropped', () => {
    assert.ok(settings.extraKnownMarketplaces.f42);
    assert.equal(settings.harnessOnly, 1);
    assert.equal(settings.env.COLD_CACHE_GUARD, 'on');
    assert.equal(settings.effortLevel, 'high', 'ours wins over the harness value');
    assert.deepEqual(Object.keys(settings.extraKnownMarketplaces), ['f42']);
    for (const key of ['model', 'permissions', 'defaultMode', 'statusLine', 'remoteControlAtStartup']) assert.ok(!(key in settings), key);
    assert.ok(!existsSync(join(dst, 'settings.json.tmp')));
  });

  it('WHEN rtk is missing THEN the rtk and cpu-guard hooks are dropped and the rest kept', () => {
    assert.ok(!commands.some((command) => /^rtk |cpu-guard/.test(command)), commands.join('\n'));
    assert.ok(commands.some((command) => command.includes('nul-guard.js')));
    assert.ok(commands.some((command) => command.includes('commit-attribution-guard.js')));
  });

  it('WHEN merged THEN the main chat rules hook and the trimmed skill list land', () => {
    const ours = JSON.parse(readFileSync(join(REPO, 'settings.json'), 'utf8'));
    assert.ok(ours.hooks.SessionStart.length > 0);
    assert.deepEqual(settings.hooks.SessionStart, [HARNESS_START, ...ours.hooks.SessionStart], 'a start hook of the harness stays');
    assert.deepEqual(settings.skillOverrides, ours.skillOverrides);
  });

  it('WHEN setup runs again THEN no start hook is lost or doubled', () => {
    const fresh = setUp({ withRtk: false });
    const rerun = spawnSync('bash', [SCRIPT], { env: { ...process.env, HOME: fresh.home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(fresh.dst, 'settings.json'), 'utf8')).hooks.SessionStart, fresh.settings.hooks.SessionStart);
  });

  it('WHEN merged THEN the leftover-process hook runs after an Agent call and on each prompt', () => {
    const commandsOf = (entries) => entries.flatMap((entry) => entry.hooks.map((hook) => hook.command));
    assert.equal(settings.hooks.PostToolUse.find((entry) => entry.matcher === 'Agent')?.hooks[0].command, 'node "$HOME/.claude/hooks/leftover-procs.js"');
    assert.ok(commandsOf(settings.hooks.UserPromptSubmit).includes('node "$HOME/.claude/hooks/leftover-procs.js"'));
    assert.ok(existsSync(join(dst, 'hooks', 'leftover-procs.js')));
  });

  it('WHEN merged THEN git commits as the user, unsigned, and harness git settings stay', () => {
    assert.equal(settings.env.HARNESS_ENV, '1');
    assert.equal(settings.env.GIT_CONFIG_GLOBAL, join(dst, 'cloud.gitconfig'));
    assert.ok(!('GIT_CONFIG_COUNT' in settings.env), 'the harness owns the GIT_CONFIG_COUNT slots');
    // The harness also sets config through GIT_CONFIG_COUNT/KEY_n env slots; those must keep working.
    const env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: settings.env.GIT_CONFIG_GLOBAL,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.interactive', GIT_CONFIG_VALUE_0: 'false' };
    const get = (key) => spawnSync('git', ['config', '--get', key], { env, cwd: home, encoding: 'utf8' }).stdout.trim();
    assert.equal(get('user.name'), 'Artiom Tofan', 'ours wins over the harness Claude identity');
    assert.equal(get('user.email'), '60610474+F0rty-Tw0@users.noreply.github.com');
    assert.equal(get('commit.gpgsign'), 'false');
    assert.equal(get('url.https://github.com/.insteadOf'), 'git@github.com:', 'harness ~/.gitconfig still included');
    assert.equal(get('credential.interactive'), 'false', 'harness env slots untouched');
  });

  // A fresh session: no settings env, only PATH, with the shim folder first (as on the cloud PATH).
  const shimEnv = (home, pathPrefix = join(home, '.local', 'bin')) => {
    const env = { ...process.env, HOME: home, PATH: `${pathPrefix}:${join(home, 'bin')}:/usr/bin:/bin` };
    // Host values would mask a broken shim or shadow the fixture ~/.gitconfig.
    for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_COUNT', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL',
      'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[key];
    return env;
  };
  const execTarget = (home) => readFileSync(join(home, '.local', 'bin', 'git'), 'utf8').match(/^exec "([^"]+)"/m)[1];

  it('WHEN git runs through the shim with no settings env THEN it commits as the user, unsigned', () => {
    const repo = mkdtempSync(join(tmpdir(), 'cloud-setup-repo-'));
    homes.push(repo);
    const git = (...args) => spawnSync('git', args, { env: shimEnv(home), cwd: repo, encoding: 'utf8' });
    assert.equal(git('init', '-q').status, 0);
    const commit = git('commit', '-q', '--allow-empty', '-m', 'probe');
    assert.equal(commit.status, 0, commit.stderr);
    assert.equal(git('log', '-1', '--format=%an|%cn').stdout.trim(), 'Artiom Tofan|Artiom Tofan');
    assert.ok(!git('cat-file', 'commit', 'HEAD').stdout.includes('gpgsig'), 'unsigned');
    assert.equal(git('config', 'user.name').stdout.trim(), 'Artiom Tofan');
    assert.equal(git('config', '--get', 'url.https://github.com/.insteadOf').stdout.trim(), 'git@github.com:');
  });

  it('WHEN the harness runs git config --global through the shim THEN it writes ~/.gitconfig and the user still wins', () => {
    const fresh = setUp({ withRtk: false });
    const git = (...args) => spawnSync('git', args, { env: shimEnv(fresh.home), cwd: fresh.home, encoding: 'utf8' });
    assert.equal(git('config', '--global', 'user.name', 'Claude Again').status, 0);
    assert.match(readFileSync(join(fresh.home, '.gitconfig'), 'utf8'), /name = Claude Again/);
    assert.doesNotMatch(readFileSync(join(fresh.dst, 'cloud.gitconfig'), 'utf8'), /Claude Again/);
    assert.equal(git('config', 'user.name').stdout.trim(), 'Artiom Tofan');
  });

  it('WHEN setup re-runs with the shim folder on PATH in another spelling THEN the shim never execs itself', () => {
    const fresh = setUp({ withRtk: false });
    const rerun = spawnSync('bash', [SCRIPT], { env: shimEnv(fresh.home, `${join(fresh.home, '.local', 'bin')}/`), encoding: 'utf8' });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.ok(!execTarget(fresh.home).includes('.local/bin'), execTarget(fresh.home));
    const version = spawnSync('git', ['--version'], { env: shimEnv(fresh.home), encoding: 'utf8', timeout: 5000 });
    assert.equal(version.status, 0, 'git answers instead of looping');
  });

  it('WHEN the shim path is a symlink THEN setup replaces the link and leaves its target alone', () => {
    const fresh = setUp({ withRtk: false });
    const shim = join(fresh.home, '.local', 'bin', 'git');
    const target = join(fresh.home, 'target');
    writeFileSync(target, 'untouched');
    rmSync(shim);
    symlinkSync(target, shim);
    const rerun = spawnSync('bash', [SCRIPT], { env: { ...process.env, HOME: fresh.home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.equal(readFileSync(target, 'utf8'), 'untouched');
    assert.ok(!lstatSync(shim).isSymbolicLink());
  });

  it('WHEN ~/.local/bin/git is a file setup did not write THEN it stays', () => {
    const fresh = setUp({ withRtk: false });
    const shim = join(fresh.home, '.local', 'bin', 'git');
    writeFileSync(shim, '#!/bin/sh\necho mine\n');
    const rerun = spawnSync('bash', [SCRIPT], { env: { ...process.env, HOME: fresh.home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(rerun.status, 0, rerun.stderr);
    assert.equal(readFileSync(shim, 'utf8'), '#!/bin/sh\necho mine\n');
  });

  it('WHEN merged THEN both f42 plugin copies and the locally disabled plugins are off, and the harness ones stay', () => {
    assert.equal(settings.enabledPlugins['f42@f42'], false);
    assert.equal(settings.enabledPlugins['f42@synced'], false, 'the claude.ai-synced copy');
    assert.equal(settings.enabledPlugins['cc-plugin-telemetry@builtin'], false);
    const on = Object.entries(settings.enabledPlugins).filter(([, enabled]) => enabled).map(([id]) => id);
    assert.deepEqual(on, ['other@mkt'], 'a harness plugin stays on and nothing of ours turns on');
  });

  it('WHEN rtk is installed THEN the cpu-guard hook stays and no hook rewrites every command through rtk', () => {
    const withRtk = setUp({ withRtk: true });
    assert.equal(withRtk.result.status, 0, withRtk.result.stderr);
    // The rtk rewrite hook was removed on 2026-11-15: in auto mode a rewrite voids the permission review.
    assert.ok(!withRtk.commands.includes('rtk hook claude'));
    assert.ok(withRtk.commands.some((command) => command.includes('cpu-guard.js')));
  });

  it('WHEN the settings merge fails THEN it exits non-zero and ~/.claude is left as it was', () => {
    const failed = setUp({ withRtk: false, failingJq: true });
    assert.notEqual(failed.result.status, 0);
    assert.ok(!existsSync(join(failed.dst, 'CLAUDE.md')), 'nothing copied, so the plugin fallback loads alone');
    assert.ok(!existsSync(join(failed.dst, 'settings.json.tmp')));
    assert.deepEqual(failed.settings.enabledPlugins, { 'f42@f42': true, 'other@mkt': true });
  });
});
