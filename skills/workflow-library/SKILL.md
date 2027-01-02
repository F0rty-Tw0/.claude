---
name: workflow-library
description: Points Workflow script authors at the versioned library in ~/.claude/workflows: shared RULES.md and the DAG lane template. Use before writing or launching a Workflow script that runs plan tasks, builds, gates or reviews in any repo.
---

# Workflow library

The library lives in git at `~/.claude/workflows/`: `RULES.md` (rules every workflow agent gets) and `lane.js` (DAG lane: impl → gate → review → fix per task).

- **API reference:** skill:workflow-authoring.
- **Rules:** read `~/.claude/workflows/RULES.md` and pass its text as `args.rules`. Ad-hoc scripts prefix it to every agent prompt too, followed by `Expected: <N> min`.
- **Plan execution:** only when the user authorized commits for this run (lane agents commit; lane.js refuses `commit` other than `true`): `Workflow({name: 'lane', args})`. A `scriptPath` is refused unless the Workflow tool returned it or it lies in the working directory or an added one.
  - `args = {rules, commit: true, tasks: [{id, title, brief, needs, expectedMin, check}], gate: {cmd, expectedMin} | null, models, maxParallel, maxFixRounds}`. `maxParallel` 1 works in this session's own checkout; 2 or more gives each task its own worktree. Left out, it is 3.
  - Returns `{done: [{id, branch, commit, tree}], failed: [{id, stage, reason, log}], stopped: [id], skipped: [{id, because}]}`. After a task returns BLOCKED nothing new starts, so `because` can name a task that the skipped one does not need.
  - Parse the plan's tasks and `Needs:` lines into `args.tasks`.
  - `gate.cmd` is `~/.claude/scripts/gate task` when the repo has `.claude/gate.json`, else `gate: null`. `gate: null` also when the session is tied to a worktree and `maxParallel` is above 1; run the gate after the merges.
  - After merging lanes into your own branch yourself (merge-batch runs its own gate), before any reviewer of the merged tree or the next lane starts, run one build of the merged tree (`~/.claude/scripts/cpu-lock gate <the repo's typecheck>`; Rust: `cargo check --workspace --all-targets`) and the repo's guard tests (tests that scan all code). Red: repair it in the main session first.
  - After the run, queue `done[].branch` (last `branch@commit` per branch, needs order) to `merge-batch`. A desk request merges them into its own branch instead.
- **Watchdog:** right after launch, start `~/.claude/scripts/wf-overrun <dir> --watch 60` with `run_in_background`.
  - `<dir>` comes from the Workflow result, else `ls -d ~/.claude/projects/*/*/subagents/workflows/wf_<runId-prefix>*`.
  - On a row: `TaskStop <agentId>` (probe 2026-12-13: TaskStop works on a workflow agent id and the script gets `null`; lane marks the task stopped and skips its dependents), then restart the watcher.
  - The watcher ends by itself (exit 1, reason on stderr): 10 min after the run's last journal write once no agent is open, or after 60 quiet min when no row can come (no journal, or no open agent with a readable `Expected:`). No `TaskStop` needed. If the run is resumed after that, start a new one.
  - After a /clear the journal stays in the old session's dir; a resume can also copy it to the new session's dir and go on there. Use the dir whose `journal.jsonl` was written last, and restart a watcher left on the other one; wf-overrun reads the sibling sessions' transcripts itself.
- **Agent type:** name an `agentType` on every `agent()` call (`executor` builds, `code-reviewer` or `critic` checks). The default workflow agent also carries the artifact, browser and docs tools; leave the type out only for a step that needs them.
- **Models:** `opus` on every routine role (impl, gate, review, fix), never `fable`; gate `effort: 'low'`.
- Edit the library in git (`~/.claude/workflows/`); never copy it into `/tmp` or `~/.cache`.
