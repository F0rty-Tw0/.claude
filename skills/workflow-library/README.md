# workflow-library

Pointer skill for the versioned Workflow library in `~/.claude/workflows/`.

## What the library holds

- `workflows/RULES.md`: the rules every workflow agent gets (time budget, waiting on long runs, own scratch folder, cpu-lock wrapping, which checks to run, commits, plan-review and model limits).
- `workflows/lane.js`: a Workflow script that runs plan tasks as a DAG. Per task it runs impl, then an optional gate, then review, with bounded fix rounds. Needs run first, and at most `maxParallel` tasks run at once.
- `workflows/lane.test.mjs`: node:test suite for `lane.js`, `RULES.md` and the two files of this skill.
- `scripts/wf-overrun`: watchdog that lists workflow agents running past 2× their `Expected:` minutes. With `--watch` it ends by itself after the run does.

## Running and watching a lane

1. Read `RULES.md` and pass its text as `args.rules`.
2. Launch `Workflow({name: 'lane', args})`. A `scriptPath` is refused unless the Workflow tool returned it or it lies in the working directory or an added one. `maxParallel` 1 works in this session's own checkout; 2 or more gives each task its own worktree.
3. Start `wf-overrun <transcript dir> --watch 60` in the background.
4. On an overrun row, `TaskStop` that agent id. The lane marks the task stopped and skips its dependents.
5. When the run completes, queue the `done` branches to `merge-batch`. Or merge them into your own branch yourself: then build the merged tree once and run the guard tests, before any review or the next lane.

The skill file has the full `args` and return shapes.
