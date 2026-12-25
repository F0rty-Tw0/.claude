---
name: workflow-library
description: Points Workflow script authors at the versioned library in ~/.claude/workflows: shared RULES.md and the DAG lane template. Use before writing or launching a Workflow script that runs plan tasks, builds, gates or reviews in any repo.
---

# Workflow library

The library lives in git at `~/.claude/workflows/`: `RULES.md` (rules every workflow agent gets) and `lane.js` (DAG lane: impl → gate → review → fix per task).

- **API reference:** skill:workflow-authoring.
- **Rules:** read `~/.claude/workflows/RULES.md` and pass its text as `args.rules`. Ad-hoc scripts prefix it to every agent prompt too, followed by `Expected: <N> min`.
- **Plan execution:** only when the user authorized commits for this run (lane agents commit; lane.js refuses `commit` other than `true`): `Workflow({scriptPath: <absolute path of ~/.claude/workflows/lane.js>, args})`.
  - `args = {rules, commit: true, tasks: [{id, title, brief, needs, expectedMin, check}], gate: {cmd, expectedMin} | null, models, maxParallel, maxFixRounds}`.
  - Returns `{done: [{id, branch, commit, tree}], failed: [{id, stage, reason, log}], stopped: [id], skipped: [{id, because}]}`.
  - Parse the plan's tasks and `Needs:` lines into `args.tasks`.
  - `gate.cmd` is `~/.claude/scripts/gate task` when the repo has `.claude/gate.json`, else `gate: null`. `gate: null` also when the session is tied to a worktree and `maxParallel` is above 1; run the gate after the merges.
  - After the run, queue `done[].branch` (last `branch@commit` per branch, needs order) to `merge-batch`. A desk request merges them into its own branch instead.
- **Watchdog:** right after launch, start `~/.claude/scripts/wf-overrun <dir> --watch 60` with `run_in_background`.
  - `<dir>` comes from the Workflow result, else `ls -d ~/.claude/projects/*/*/subagents/workflows/wf_<runId-prefix>*`.
  - On a row: `TaskStop <agentId>` (probe 2026-12-13: TaskStop works on a workflow agent id and the script gets `null`; lane marks the task stopped and skips its dependents), then restart the watcher.
  - `TaskStop` the watcher when the run completes.
  - A run resumed in another session keeps later transcripts in that session's dir: wf-overrun reports those agents as `no-transcript` and never flags them.
- **Models:** `opus` on every routine role (impl, gate, review, fix), never `fable`; gate `effort: 'low'`.
- Edit the library in git (`~/.claude/workflows/`); never copy it into `/tmp` or `~/.cache`.
