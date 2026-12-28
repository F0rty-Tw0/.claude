---
name: flow
description: Drives a feature from idea to merged code through brainstorm, plan, execute, review, and finish stages with gates. Use for 'flow', 'autopilot', 'full auto', 'ship this', 'build me X end-to-end', or 'take this from idea to done'.
version: 1.0.0
---

# Flow (Unified SDLC Pipeline)

Flow takes work from idea to merged, verified code. It routes to one skill per stage and runs execution either autonomous or supervised (human-checkpointed). `autopilot` means `flow --auto`.

## Pipeline

```
IDEATE   ->   PLAN   ->   EXECUTE          ->   REVIEW       ->   FINISH
brainstorm    plan        auto | supervised     code-review      finish-branch
```

Handoff can interrupt any stage (see Handoff chain).

## Usage

```
flow "<idea or task>"          # full pipeline, auto-detect execution mode
flow --auto "<task>"           # force autonomous execution
flow --supervised "<task>"     # force human-checkpointed execution
flow --from plan "<task>"      # skip ideate, start at planning
flow --plan-only "<idea>"      # stop after a plan is produced
flow --stacked "<task>"        # build PR slices in overlap with earlier slices' gates and CI
flow --stacked --resume <plan folder>   # continue a stacked run in a new session
flow --stacked --tick <plan folder>     # internal: the stacked loop's wake prompt (references/stacked.md Waiting)
```

## Stage Routing

1. **IDEATE** — If the request is a vague idea, an open design question, or "build me X" with unclear shape, invoke `Skill("brainstorming")` to explore approaches and write a spec. A concrete, scoped behavior change gets brainstorming's short pass; only typos, config tweaks, version bumps, formatter-only diffs, and bug fixes skip this stage. Under `--auto`, brainstorming's cold-reader and critic checks still run, but step 5's write-back doesn't wait for a reply (only critical unknowns ask) and the spec goes to PLAN without the user-review pause, as the PLAN gate already does.
2. **PLAN** — `Skill("plan")` turns the idea/spec into a work plan (interview by default, or `--consensus` for a Planner -> Architect -> Critic loop on high-stakes work). Produces a plan folder under `.claude/local/plans/`.
3. **EXECUTE** — Branch on mode (see Mode Selection):
   - **Autonomous** -> `Skill("ralph")` with the plan folder path. Independent components run in parallel via `dispatching-parallel-agents`.
   - **Supervised** -> `Skill("subagent-driven-development")` with the plan (fresh subagent + spec check per task).
   - **Stacked** (`--stacked`) -> the per-slice loop in `references/stacked.md`, running either mode above in Slice mode.
   - Workers (subagents from SDD or ralph, and any teammate messages) report into the orchestrator's context, so read verdicts and summaries, not diffs.
4. **REVIEW** — first build the proof bundle (`code-review` `proof` mode) and pass it as the PR text, with the line `Full check: runs after this review`; then `Skill("code-review")`. Triage feedback with `code-review-receiving`. The full check runs once, after the last fix (Stage Gates).
5. **FINISH** — `Skill("finishing-a-development-branch")` to integrate, merge, and clean up the branch/worktree. Several authorized branches from one run (lanes, parallel agents) → one `merge-batch` call, not one merge and gate each.

## Mode Selection (EXECUTE stage)

Default to **autonomous** for well-scoped, low-blast work. Switch to **supervised** when ANY of:

- touches auth, payments, data migrations, or other security-sensitive paths
- has several substantial parts of new logic (judge by the logic to write, not files touched: a rename threaded through 30 files is small), or has unclear/contested acceptance criteria
- you want to review each task before the next begins

`--auto` / `--supervised` override the heuristic.

`flow --stacked` needs a PR Slices table in the plan (`plan` `references/task-format.md`, PR Slices) and user-authorized commits; missing either → stop and say which. The launch also counts as the user's consent to per-slice worktrees.

## Stage Gates

Do not advance a stage until its gate holds; if a gate can't be met, stop and report rather than proceed on a weak artifact.

| Stage    | Gate before moving on                                                      |
| -------- | -------------------------------------------------------------------------- |
| IDEATE   | A spec that passed brainstorming's `cold-reader` agent and critic checks exists (typo, config, bump, format, or bug fix -> skip); interactive mode waits for the user's spec review, `--auto` continues |
| PLAN     | Plan folder under `.claude/local/plans/` with testable acceptance criteria; interactive mode links the saved plan and waits for the user to review it (approving the idea or scope doesn't approve an unseen plan); `--auto` continues without the pause |
| EXECUTE  | All plan tasks done; `build` exit 0; the tests the change touches, lint and the guard tests (tests that scan all code) pass (real output); a repo with `.claude/gate.json`: `gate task` green; every task whose **Real use** is not none ran it on the real app, and the orchestrator Read its screenshot or output (skill:run); a failure goes back to EXECUTE |
| REVIEW   | `code-review` verdict is not BLOCK; findings fixed or dismissed; after the last fix, the full check green once, as open-pr Step 0 item 4 runs it (branches that go to `merge-batch` in local mode: its `gate full` is this check); every acceptance criterion mapped to the proof bundle; a TRUNK verdict stops for human sign-off, even in `--auto`, unless the user's standing yes, as the desk's `agreement.json` holds it, plainly gives the sign-off in advance for the repo of the reviewed change and the review has no blocker and no proof gap |
| FINISH   | Branch merged/PR opened and workspace/worktree cleaned up                  |

Under `flow --stacked`, the EXECUTE, REVIEW and FINISH gates run per slice, as defined in `references/stacked.md`; the Real use check runs per slice too.

## Cross-cutting

- **Isolation:** before EXECUTE on non-trivial work, ensure an isolated workspace via `using-git-worktrees`.

## Batched merges

Approved branches from one run (lanes, parallel agents, a `lane.js` `done` list) integrate through `~/.claude/scripts/merge-batch`, launched alone in the background (never inside `cpu-lock`). A lane hands back `branch@sha` and ends; it never waits on a merge lock. One item per branch: when several `done` entries share a branch, queue only the last `branch@commit`.

- Start the merger when the queue reaches `merge.batch` (default 4), when the last building lane ends, or when a queued branch is 36 h old. APPROVEs that arrive while it runs wait for the next batch.
- On return: merged → drop; `moved`, `conflict`, `culprit` or `depends` → a fix task for that lane with its log; `red` → the `unmerged` items stay queued with no automatic retry and one fix task gets the batch log; `base-red` → one fix task on the target, and the queue holds until the target is green.
- `publish-partial` → re-queue the rest (their trees are cached). A branch GitHub called behind first gets `git merge --no-edit <remote>/<target>` and a plain push (never force) under a grant that names pushing (else ask), then goes back in the queue with its new sha. `publish-blocked` → run the printed command once the blocker is gone; a dirty main root is the user's (under a grant put it under Blocked, else ask).
- No branch lives over 48 h unmerged (`merge-batch --stale`). A branch at 48 h still unapproved is in no queue: under a grant, queue its reviewed prefix when every task commit on it is green, or split the remaining tasks into a new lane, and log the choice as a Decision; without a grant, ping the user.

## Handoff chain

Context fills -> the handoff-trigger mod runs `/handoff` in place of auto-compaction -> `/clear` -> the continuation reads the handoff. (Not the plan phase files' `## Handoff` section, which is for plan authors.)

- At launch, record the user's grants (their words, with date) and any stop point, so each `/handoff` carries them under `## Standing grants` / `## Stop after` (skill:handoff; copied forward unchanged down the chain). Flow writes no handoff itself. The resumed run honours both before its first action and does not ask again.
- `--stacked` D8 is the same mechanism: fixed lines plus the user's launch words (`references/stacked.md`).
- **Stop after:** if the user named a stage or any stop point ("stop after PLAN"), flow reports there and does not go past it. A Stop after in a handoff binds the continuation.

## Non-Goals

- Need only one stage? Invoke it directly (`plan`, `ralph`, `code-review`, ...).
- Flow does not implement code itself.
