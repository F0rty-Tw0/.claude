#!/usr/bin/env bash
# Cloud session setup: mirrors this repo into ~/.claude so cloud sessions get what local ones do
# (CLAUDE.md, AGENTS.md, MAIN-CHAT.md, agents, skills, commands, hooks, scripts, settings).
#
# Environment setup script (claude.ai → environment → setup script):
#   /opt/node22/bin/claude plugin marketplace add F0rty-Tw0/.claude; git -C ~/.claude/plugins/marketplaces/f42 pull -q --ff-only; bash ~/.claude/plugins/marketplaces/f42/scripts/cloud-setup.sh || /opt/node22/bin/claude plugin install f42@f42; true
# `;` after `add`: a failed add (marketplace already known) still pulls and runs the clone on disk.
# The pull matters: the environment keeps its old clone between sessions, and `add` on an existing clone
# pulls nothing, so without it this script and the mirror stay at the first setup's commit. It is a plain
# git pull because `claude plugin marketplace update f42` left a session at dfcdd73 after #51 merged. A
# failed pull still runs the clone on disk.
# Commit identity: also set GIT_AUTHOR_NAME/EMAIL and GIT_COMMITTER_NAME/EMAIL in the environment's variables,
# so commits are the user's even when this script runs stale.
# The plugin is only the fallback: with both, every agent and skill loads twice (executor + f42:executor),
# so the merge below disables it.
set -euo pipefail

src="$(cd "$(dirname "$0")/.." && pwd)"
dst="$HOME/.claude"
[ "$src" -ef "$dst" ] && { echo "cloud-setup: $dst is the repo itself, nothing to do"; exit 0; }
mkdir -p "$dst"

# Settings: merge ours over what the harness and marketplace add wrote. Dropped keys belong to the cloud
# session (model, permission mode) or need a local machine (status line, LSP and HUD plugins, remote control).
[ -f "$dst/settings.json" ] || echo '{}' >"$dst/settings.json"
trap 'rm -f "$dst/settings.json.tmp"' EXIT
has_rtk=$(command -v rtk >/dev/null && echo 1 || echo 0)
gitconfig="$dst/cloud.gitconfig"
git_name="Artiom Tofan"
git_email="60610474+F0rty-Tw0@users.noreply.github.com"
jq -s --arg has_rtk "$has_rtk" --arg gitconfig "$gitconfig" '
  (.[1].enabledPlugins // {} | with_entries(select(.value == false))) as $off
  # `*` replaces arrays, so start hooks of the harness are added back; ours of an earlier run are not.
  | (.[0].hooks.SessionStart // [] | map(select(all(.hooks[]; .command // "" | contains("/.claude/hooks/") | not)))) as $start
  | (.[1]
    | del(.model, .permissions, .defaultMode, .statusLine, .enabledPlugins, .extraKnownMarketplaces, .remoteControlAtStartup)
    # No rtk in the image: an rtk hook, if one is wired, would fail. cpu-guard is dropped with it; until
    # 2026-11-15 it put rtk in front of heavy commands. It now checks PATH first, so this could be relaxed.
    | if $has_rtk == "1" then . else
        .hooks.PreToolUse |= map(select(all(.hooks[]; .command | test("^rtk |cpu-guard") | not)))
      end
    # Git identity: see cloud.gitconfig below.
    | .env.GIT_CONFIG_GLOBAL = $gitconfig
  ) as $ours
  | .[0] * $ours
  | .hooks.SessionStart = $start + $ours.hooks.SessionStart
  # Keep the plugins switched off locally (f42@synced: the stale copy claude.ai syncs in), and the f42 plugin,
  # which the mirror replaces.
  | .enabledPlugins += $off + {"f42@f42": false}
' "$dst/settings.json" "$src/settings.json" >"$dst/settings.json.tmp"

# Files: the whole checkout except git metadata and settings. Copied only after the merge succeeded, so a
# failure leaves ~/.claude untouched and the plugin fallback doesn't load on top of a half mirror.
# Harness files in ~/.claude stay.
tar -C "$src" --exclude=./.git --exclude=./settings.json --exclude=./settings.local.json -cf - . | tar -C "$dst" -xf -
# The harness commits as Claude <noreply@anthropic.com> and rewrites ~/.gitconfig at worker start, so GitHub
# squash-merges add `Co-authored-by: Claude`. GIT_CONFIG_GLOBAL (set in the merged env) points git here instead:
# the harness file is included first, so its later rewrites still apply, then the user identity wins. Unsigned,
# because the harness signing key is not on the GitHub account of the user (a signed commit shows Unverified).
# Not GIT_CONFIG_COUNT/KEY_n: the harness already uses those slots for credential and insteadOf settings.
cat >"$gitconfig" <<EOF
[include]
	path = $HOME/.gitconfig
[user]
	name = $git_name
	email = $git_email
[commit]
	gpgsign = false
EOF
# In a fresh session Claude reads settings.json before this script writes it, and the Bash tool's shell snapshot
# keeps only PATH, so GIT_CONFIG_GLOBAL above reaches Bash only after a worker restart. This git shim in
# ~/.local/bin (ahead of /usr/bin on the cloud PATH, the harness's too) sets the same values as `-c` options on every
# git call from the start. `-c` wins over the config files for unscoped reads, while `git config --global` reads and
# writes (the harness's included) still use ~/.gitconfig.
# ponytail: workaround for harness startup order; drop it, and rm ~/.local/bin/git, once settings env applies to a
# fresh session.
shim_dir="$HOME/.local/bin"
shim="$shim_dir/git"
# The real git: first on PATH that is not the shim. -ef also catches `…/bin/`, `//root/…` and symlinked aliases.
real_git=
set -f # split PATH on `:` only, no globbing
IFS=:
for d in $PATH; do
  [ -n "$d" ] && [ -x "$d/git" ] && ! [ "$d" -ef "$shim_dir" ] && ! [ "$d/git" -ef "$shim" ] && { real_git="$d/git"; break; }
done
unset IFS
set +f
# Only replace our own shim (or a link): a real git someone installed in ~/.local/bin stays.
if [ -n "$real_git" ] && { [ -L "$shim" ] || ! [ -e "$shim" ] || grep -qF 'Written by f42' "$shim"; }; then
  mkdir -p "$shim_dir"
  rm -f "$shim" # never write through a symlink (it could point at the real git)
  cat >"$shim" <<EOF
#!/bin/sh
# Written by f42 scripts/cloud-setup.sh: commit as the user, unsigned. See that script.
exec "$real_git" -c "user.name=$git_name" -c "user.email=$git_email" -c commit.gpgsign=false "\$@"
EOF
  chmod +x "$shim"
fi
mv "$dst/settings.json.tmp" "$dst/settings.json"

echo "cloud-setup: mirrored $src → $dst (rtk: $has_rtk)"
