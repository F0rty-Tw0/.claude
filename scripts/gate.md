# gate — a repo's own tiered, cached gate

`~/.claude/scripts/gate task|full [--base <ref>] [--status <path>] [--no-cache] [--dry-run]` runs the checks a repo
declares, in two tiers:

- `task`: the touched files and what depends on them. Run per task and per fix round.
- `full`: the repo's whole suite, as CI runs it. Run once before a PR or a merge.

A green result is cached under a content key, so a second run of the same tree (a reviewer, another worktree) is a
hit in seconds.

## Opt-in

A repo opts in with `<repo root>/.claude/gate.json`, committed with the code: the tiers mirror CI, so they are
versioned with it. Without the file, gate exits 3 with:

```
gate: no .claude/gate.json in <root>; see ~/.claude/scripts/gate.md
```

## Launch rule

- Launch gate alone, in the background, and wait for it the way AGENTS.md says (a log that ends with `EXIT=<n>`,
  short foreground waits).
- Never wrap gate in `cpu-lock`: it wraps each heavy step itself in `~/.claude/scripts/cpu-lock gate`, which takes a
  build slot plus the shared lock.
- `--dry-run` prints `DRY <name>: <command>` for each step it would run and writes nothing (no log, cache entry or
  status file). Use it to check what a config selects.

## Config, version 1

Every field:

```json
{
  "version": 1,
  "base": "origin/master",
  "env": { "VK_DRIVER_FILES": "/usr/share/vulkan/icd.d/lvp_icd.x86_64.json" },
  "setup": ["pnpm install --frozen-lockfile"],
  "toolchain": ["lua -v"],
  "cacheInputs": ["crates/sb-core/tests/fixtures/local/**"],
  "task": {
    "steps": [{ "name": "fmt", "run": "cargo fmt --all -- --check", "heavy": false }],
    "cargo": { "profile": "uitest", "clippyArgs": ["--all-targets", "--", "-D", "warnings"], "doctests": true,
               "groups": [{ "packages": ["sb-gpui"], "env": {}, "nextestArgs": ["--retries", "1"] }] },
    "nx": { "targets": ["lint", "test", "typecheck"] }
  },
  "full": { "steps": [{ "name": "test sb-core", "run": "cargo test -p sb-core --profile uitest", "timeoutMin": 60 }] },
  "merge": { "target": "master", "mode": "pr", "batch": 4 }
}
```

| Field | Meaning |
|---|---|
| `version` | Must be `1`. |
| `base` | Ref the task tier diffs against (via its merge-base with `HEAD`). `--base` wins over it; without both, `origin/HEAD`. |
| `env` | Variables added to every step's environment and to the `toolchain` commands. Part of the cache key. |
| `setup` | Commands run on a cache miss only, before the first step, each as a light step named `setup: <cmd>`. A red setup makes the run red and no tier step runs. |
| `toolchain` | Extra commands whose exit code and stdout go into the cache key (for example `lua -v`). |
| `cacheInputs` | Globs of files whose content goes into the key even when they are gitignored (fixtures, generated data). |
| `task.steps` | Declared steps of the task tier, run first, filtered by `when`. |
| `task.cargo` | The cargo generator (below). Needs `Cargo.toml` at the repo root and a working `cargo nextest`. |
| `task.nx` | The nx generator (below). Needs `nx.json` at the repo root. `targets` is a non-empty list. |
| `full.steps` | Steps of the full tier, run verbatim in order, as CI runs them. No generator, no `when`. |
| `merge` | Not read by gate. `merge-batch` reads `target` (branch) and `mode` (`pr` or `local`); `batch` (default 4) is the queue size at which the orchestrator starts the merger. |

A tier needs at least one step or (task tier only) a generator. Asking for a tier the file does not define exits 3.

### Step fields

- `name` and `run` are required. `run` executes through `bash -c` in the repo root; it is trusted like the repo's CI.
- `heavy` defaults to true. A heavy step runs as `~/.claude/scripts/cpu-lock gate bash -c '<run>'`; a light one as
  `bash -c '<run>'`. Mark only quick, low-CPU steps (fmt checks, linters on a few files) `"heavy": false`.
- `timeoutMin` defaults to 60. On timeout gate kills the step's process group (TERM, then KILL after 10 s); the step's
  status is `timeout`, which counts as red.
- A step that exits 75 was stopped by the build slot to free memory, or failed after a hold that may be the cause; its
  status is `stopped`, which is not red. Run gate again.
- `when` (task tier only) is a list of globs. The step runs only when a touched file still on disk matches one. Globs do not match
  dot-dirs through `**`: write `.hidden/**/*.lua` for those.
- `env` (optional) adds variables for this step only.

Placeholders in `run`:

- `{base}`: the merge-base sha.
- `{files}`: the touched files that still exist and match the step's `when` (all of them without one), each
  single-quoted for the shell.

### Validation

Each of these exits 3 and names the field: invalid JSON; `version` other than 1; a tier with no steps or generators;
a step without `name` or `run`; `when`, `setup`, `cacheInputs` or `toolchain` not a list; `task.cargo` without a
root `Cargo.toml`; `task.nx` without `nx.json`; `task.cargo` while `cargo nextest --version` fails.

## Task tier vs full tier

The task tier works on the **touched files**: `git diff <merge-base>...HEAD`, plus uncommitted changes, plus untracked
files that are not ignored. It runs `task.steps` (filtered by `when`), then the generated steps. The full tier runs
`full.steps` as written and ignores touched files.

### cargo generator

1. Each touched file maps to the workspace member whose directory is its longest prefix (`cargo metadata --no-deps`).
2. A root `Cargo.toml`, `Cargo.lock`, `.cargo/**`, `rust-toolchain*`, `clippy.toml` or `rustfmt.toml` selects every
   member.
3. The set is closed over workspace reverse dependents of any dep kind (the full `cargo metadata` resolve graph), so a
   core change also tests the crates built on it.
4. Generated steps, all heavy, packages sorted by name:
   - `clippy`: `cargo clippy -p A -p B <clippyArgs>`;
   - `nextest`: `cargo nextest run -p … --no-fail-fast [--cargo-profile <profile>]` for selected packages outside
     every group;
   - `nextest <first package of the group>`: the same, for each group with a selected package, with the group's `env`
     and its `nextestArgs` appended;
   - `doctest`: `cargo test --doc -p …` when `doctests` is true, for selected packages that have doctests (a lib
     target).
5. No package selected → no cargo step.

### nx generator

One heavy step `nx affected`:
`pnpm exec nx affected -t <targets> --files='<touched, comma-separated>' --parallel=${BUILD_JOBS:-4}`. Nx's own graph
adds the dependents. `BUILD_JOBS` comes from the build slot. No touched file → no nx step.

## Examples

**cargo** (a Rust workspace; a GPU UI crate retries once):

```json
{
  "version": 1,
  "base": "origin/master",
  "env": { "VK_DRIVER_FILES": "/usr/share/vulkan/icd.d/lvp_icd.x86_64.json" },
  "task": {
    "steps": [{ "name": "fmt", "run": "cargo fmt --all -- --check", "heavy": false }],
    "cargo": { "profile": "uitest", "clippyArgs": ["--all-targets", "--", "-D", "warnings"], "doctests": true,
               "groups": [{ "packages": ["sb-gpui"], "nextestArgs": ["--retries", "1"] }] }
  },
  "full": { "steps": [
    { "name": "clippy", "run": "cargo clippy --workspace --all-targets -- -D warnings" },
    { "name": "test", "run": "cargo nextest run --workspace --cargo-profile uitest", "timeoutMin": 90 }
  ] }
}
```

**nx** (a pnpm Nx workspace):

```json
{
  "version": 1,
  "base": "origin/main",
  "setup": ["pnpm install --frozen-lockfile"],
  "task": { "nx": { "targets": ["lint", "test", "typecheck"] } },
  "full": { "steps": [{ "name": "all", "run": "pnpm exec nx run-many -t lint test typecheck build" }] }
}
```

**commands** (Lua, or anything without a generator):

```json
{
  "version": 1,
  "base": "origin/main",
  "toolchain": ["lua -v", "luacheck --version"],
  "task": { "steps": [{ "name": "luacheck", "run": "luacheck {files}", "when": ["**/*.lua"], "heavy": false }] },
  "full": { "steps": [{ "name": "luacheck", "run": "luacheck .", "heavy": false }, { "name": "busted", "run": "busted" }] }
}
```

## Known-red tests

Gate parses no test names: a step is green on exit 0, stopped on 75 and red otherwise. A test known to fail is skipped
in the code with the runner's own skip marker, and the marker names its ticket:

- Rust: `#[ignore = "known-red: <ticket>"]`.
- JS/TS: `test.skip` / `it.skip`, with a `// known-red: <ticket>` comment on the line above.
- Other runners: their own skip mechanism, with the same `known-red: <ticket>` text.

`grep -rn 'known-red:'` lists every one. No expiry is enforced; the ticket is the only reminder.

## Cache

The key is a sha256 over: the tier; a hash of the work tree (tracked plus untracked, non-ignored files) taken before
setup; each step's name, final command, merged env and packages; the merge-base; the content of `Cargo.lock`,
`pnpm-lock.yaml`, `rust-toolchain*` and every `cacheInputs` match; toolchain output (`rustc -vV` and
`cargo nextest --version` when `Cargo.toml` exists, `node --version` and `pnpm --version` when `package.json` exists,
then each `toolchain` command); `gate.json`; and the gate script itself.

- Entries live in `GATE_CACHE_DIR` (default `~/.cache/gate-cache`) as `<key>.json`, `<key>.log` and `<key>.lock`.
  Only green runs are stored. Entries untouched for 14 days are removed at the start of a run; other names in
  the dir are never touched.
- Runs with the same key queue on `<key>.lock`: the second waits for the first and then reads its hit.
- `--no-cache` skips the lookup; a green result is still stored.
- After the steps gate hashes the tree again. A step that changed it makes the run `unstable` (exit 4), not cached.

The key does **not** cover system libraries (mesa, GPU drivers, libc and the like) or environment variables outside
`env`. If a result depends on one of those, add a `toolchain` command that prints its version, or run `--no-cache`.

## Output

stdout carries `▶ <name>` and `✔|✘ <name> <secs>s` per step, then one status line:

```
GATE <tier> <green|red|unstable|stopped|aborted> key=<12> tree=<12> steps=<n> failed=<names|-> cached=<yes|no> secs=<n> log=<path> json=<path>
```

Step output goes to the `log=` file, not to stdout.

The status JSON goes to `--status <path>`, default `<git dir>/gate/<tier>-last.json` (per worktree). It is deleted
at start and written atomically at the end, so `test -e <path>` never sees a stale result:
`{version, tier, status, key, tree, base, head, cached, startedAt, finishedAt, log, steps: [{name, cmd, exit, secs,
status}]}`.

Every run that reaches the lookup appends one line to `GATE_RUNS_FILE` (default `~/.claude/state/gate-runs.jsonl`):
`{start, end, repo, tier, exit, cached, log}`. A hit has `end` equal to `start`.

| Exit | Meaning |
|---|---|
| 0 | green |
| 1 | red or timeout |
| 2 | usage error |
| 3 | config error, not opted in, or tool missing |
| 4 | unstable: a step changed the tree |
| 75 | stopped: a step was stopped to free memory, or failed after a hold, and no other step is red; nothing cached, run gate again |
| 143 | SIGTERM, SIGINT or SIGHUP: the step's group is killed, status `aborted`, nothing cached |

## Reviewer reuse

A reviewer runs `gate task` on the reviewed tree with the default base. The same tree and base give a hit in seconds
with `cached=yes` and the same `key=` as the implementer's run. That hit counts as the reviewer's re-run: the key pins
tree, toolchain, commands and runner.
