---
name: subagent-driven-development
description: Executes a written plan task by task with a fresh implementer subagent per task, a spec check of each diff, and one final code-review. Use for supervised execution of a plan in this session; small or tightly coupled plans run inline.
---

# Subagent-Driven Development

Execute a plan by dispatching a fresh implementer subagent per task. You check each task's diff against its spec yourself; one code review covers the whole implementation at the end.

**Plan shape:** a plan is a folder (index.md + one `NN-<phase>.md` per phase, per skill:plan `references/task-format.md`); a path to its `index.md` means that folder. During execution read only index.md and the current phase file (Phase close also patches later ones). Any other path ending `.md` is a legacy single-file plan: run it as before, with its checkboxes, Log, and Decisions in that file, report paths `<plan-name>-task-N-r<k>.md`, and no Phase close.

**Slice mode** (`flow --stacked` only, `flow/references/stacked.md`): given a plan folder and slice N, run the Per-task loop over only the tasks tagged `**PR slice:** N`, in plan order. Phase close works as below; a phase that spans slices closes at its last task, in whichever slice. Report files go to `<plan folder>/sdd/task-N.M-r<k>.md`, with `<plan folder>` the absolute path in the main checkout, not the worktree. "After all tasks" changes as marked there. "Before starting" steps 1 and 5 run once at `flow --stacked` launch, not per slice; a concern found then is a ruling. "Before starting" steps 2-3 and every `git` call use the slice worktree (stacked.md Per slice step 1). A stop below (ruling row, protected Handoff patch, unresolved BLOCKED, critical unknown) never asks or ends the turn: it returns to the stacked loop as `blockedOn: "ruling"` (stacked.md User blocks).

**Continuous execution:** do not check in with the user between tasks. Stop only for a BLOCKED status you cannot resolve, genuine blocking ambiguity, a Handoff patch to a protected section (Phase close), or all tasks complete. They asked you to execute the plan, so "Should I continue?" wastes their time.

**Decisions:** non-critical plan conflicts or ambiguities: decide, keep going, and note `Decision: <what> — <why> — <cost if wrong>` in the current phase file's `## Handoff`. Critical unknowns (per the AGENTS.md Unknowns gate) and destructive, security-sensitive, or outward-facing actions still stop.

## Before starting

1. Read the plan once (index.md and every phase file) and review it critically. Raise real concerns (gaps, unclear steps, wrong assumptions) with the user before any code; don't guess past them.
2. Confirm you are not on main/master, or that the user consented to working there. Isolation: skill:using-git-worktrees.
3. Record the plan's base commit (`git rev-parse HEAD`) for the final review.
4. Track progress with index.md's Phases Status and the current phase file's `- [ ]` checkboxes. After compaction, trust them and `git log` over memory; never re-dispatch a ticked task. Resume opens the first phase not `done`; a phase with every task ticked but not `done` gets its Handoff first (Phase close).
**Inline mode:** small plans or tightly coupled tasks — execute them yourself in order, same checks, no implementer subagents. A task whose Model is above the session's model still goes to a subagent.

**Ruling rows** (`Ruling R1`): ask the user with AskUserQuestion when you reach one (a row in the phase file, or a task whose `**After:**` names an unanswered ruling in index.md), record the answer under it, tick it. Never guess past it.

## Per-task loop

Batch small same-shape tasks into one dispatch listing every file and its change; check the diff file by file. Never batch across a phase boundary.

1. First task of a phase → set its Status in index.md to `in progress`. Record the task base: `BASE=$(git stash create); BASE=${BASE:-$(git rev-parse HEAD)}` (snapshots uncommitted work without touching the tree; falls back to HEAD when there is nothing to snapshot). Dispatch an implementer (`./implementer-prompt.md`) with the full task text and scene-setting context. Don't make it read the plan folder. A dispatch carries this task, the interfaces it touches, and the global constraints — never summaries of earlier tasks. Give it a report file path, `.claude/local/sdd/<plan-folder-name>-task-N.M-r<k>.md`. Every dispatch for the task writes a new file: the first dispatch, a re-dispatch after questions or NEEDS_CONTEXT, each fix round (`SendMessage` resume or fresh agent) and an escalation. k is the count of the task's `-r*.md` files already on disk (0 the first time); count on disk, since a compaction or a resume loses an in-memory counter. The brief lists the earlier files as [PRIOR_REPORTS]: a fresh agent has never Read them, so it Reads them and never edits them. The brief states `Expected: <N> min` (the plan's estimate, else 15, or 30 when the task is unclear). Note the dispatch time; at 2× with no report, `TaskStop` it, read the partial diff, and finish inline or re-dispatch the unfinished part.
2. If it asks questions, answer completely, then re-dispatch.
3. Read the task's diff (`git diff $BASE`, after `git add -N <files the task created>` so new files show up) against the task text: missing requirements, unrequested extras. DONE but the diff is empty → the implementer worked on another branch or worktree; don't tick the task. Gaps go through fix rounds (below). Dispatch the spec reviewer (`./spec-reviewer-prompt.md`) only when the diff is too large to check in a handful of reads. For a risky task (shared code, trunk signals) also run a skill:code-review mid-plan checkpoint; otherwise the final review covers it.
4. `TaskStop` the implementer once its task passes the spec check. Tick the task's checkbox and append its line to index.md's `## Log`: `<date> · task N.M <short title> · <model> · <effort> · <done|blocked> · agent <id, or - inline> · retries <n> · <min>m of <Expected>m` (retries n = the task's last round k). The log is how tier choices get checked against real outcomes. Next task, or Phase close after the phase's last one.

Pass the task's **Model** line as the Agent call's `model` and `effort`: the plan asks for it, so the override is sanctioned. No Model line → the agent's frontmatter default.

## Phase close

Phase state and the Handoff follow skill:plan `references/task-format.md` `## Handoff`:

- After the phase's last task is ticked, fill the rest of its `## Handoff` (Decisions are already there), then apply it: grep index.md and all later phase files for every changed interface or file, patch each hit where it sits, and list each patch under **Applied to**.
- A hit in Acceptance Criteria, Global Constraints, Review Focus, or a slice boundary stops for the user; other patches proceed as Decisions.
- Execution stops inside the phase (unresolved BLOCKED, unanswered ruling, the stop above) → Status `blocked`.
- Status `done` only after the Handoff is written and applied. Then open the next phase file.

Implementer dispatches don't change: the Handoff reaches them only through patched task text.

## Implementer status

- **DONE:** proceed to the spec check.
- **DONE_WITH_CONCERNS:** read the concerns. Correctness or scope concerns → address before the spec check. Observations ("file getting large") → note and proceed.
- **NEEDS_CONTEXT:** provide it and re-dispatch.
- **PARTIAL:** the task was bigger than its brief. Read what is left, spec-check the part that is done, and dispatch a fresh `executor` with a smaller brief for the rest. That is not a fix round; a second PARTIAL on the same task → split the task.
- **BLOCKED:** context problem → add context; needs more reasoning → a fresh `executor` one step up the plan's ladder (opus · medium → opus · high; already at high → `architect` for the cause, then a fresh `executor` with its answer); too large → split the task; plan is wrong → escalate to the user.

Never re-dispatch the same prompt to the same agent without changing something.

## Fix rounds

Don't patch gaps yourself, however small: controller fixes skip review. Resume the same implementer with `SendMessage` only if it reported within the last 5 minutes: a subagent's prompt cache lives 5 minutes, and waking it later rebuilds its whole context (349 such rebuilds wrote 53.5M tokens in the week of 2026-10-19). Otherwise dispatch a fresh `executor` with the task text, the findings verbatim, the earlier round reports (to Read) and the new round path, and the `git diff $BASE` command, and `TaskStop` the old one. Every fix brief says: each behavior fix gets a test that fails with the fix reverted; grep for every other path with the same shape and fix those too; re-read the comments, docstrings, plan lines and PR claims in the touched hunks. After 3 rounds, dispatch a fresh `executor` one ladder step up with the earlier round reports (to Read) and the new round path, noting a prior implementer tried N times. Escalate the same way at once when a new finding lands in a function an earlier round already fixed: the fixes are chasing each other, and another round on the same approach won't converge. Escalate at most once per task; after that, a repeat finding goes straight to the round-5 decision. After 5, decide each open finding yourself and record it as a `Decision:`. Open-ended work (no pass/fail in the task text): the brief carries the baseline number and its command; a round that leaves the number unchanged or worse stops the loop and goes to the user.

## After all tasks

1. Run the final review with skill:code-review over `<plan-base>..HEAD` (or the working-tree diff if nothing is committed), passing the plan folder as requirements (index.md then each `NN-*.md` in order, concatenated into code-review's `plan.md`), with its Review Focus lines for the reviewer, and nothing else. In the same message dispatch `quality-reviewer` (`model: opus`, `effort: high`) on the same diff for house conventions, telling it a code-reviewer covers logic: code-review bans style findings, so drift from cheaper implementers would otherwise reach the user unflagged. Skip the code-review half when `node ~/.claude/scripts/convention-only.mjs <plan-base>..HEAD` exits 0 (code-review's Convention-only gate); the `quality-reviewer` pass stays.
2. Re-grade each finding by its effect on a user, not by whether the spec names the trigger; the reviewer's "Declined to judge" lines get the same re-grade. Blockers, Should-fix, and Conventions findings go to one `executor` dispatch carrying the full list, not one fixer per finding; each behavior fix gets a test that fails first (convention fixes need none). Notes go to a "Deferred minors" list in the final message. No second fix wave; anything left goes to the user at finishing. When the fix wave touches files a plan task mutation-tested, re-run those mutants on the fixed code with the same harness before finishing; a table from before the fixes is stale proof.
3. List every decision under "Decisions I made" in the final message, collected from every phase file's `## Handoff`.
4. Finish with skill:finishing-a-development-branch.

Slice mode: skip step 1's code-review (open-pr Step 0 runs it per slice) but keep its `quality-reviewer` pass, on the slice diff `<parent>...<slice>`. Steps 2-3 apply to that slice; what step 2 leaves "to the user at finishing" goes into the slice's push-approval question instead. Skip step 4.

## Rules

- Implementers run one at a time: parallel implementers in one checkout conflict. For truly independent tasks, use skill:dispatching-parallel-agents with per-agent `isolation: "worktree"` instead of this loop (worktrees start from the last commit, so earlier uncommitted tasks are invisible to them). Their branches return after review and integrate through one `merge-batch`.
- Full suite only when necessary: once before opening a PR or merging, after the final review's fix wave (the review itself re-runs only the tests its findings touch). Committing compiles nothing and runs no tests (a formatter check is fine): the task already ran the tests its change touches plus lint and format, and build and the full suite run at the PR gate (skill:meaningful-commits "No Build Per Commit"; user, 2026-12-06: per-commit checks meant ~800 compiles on one refactor). A task's spec check and each fix round re-run only the task's own tests (`gate task` when the repo has `.claude/gate.json`; the reviewer's re-run of it hits the cache). A plan Run line without a target (plan-lint warns) gets its target in the brief, not run as written; the `--no-fail-fast` gate before the PR or merge is the one full run. Why: on 2026-12-05 full runs were 79% of implementer time (173 of 219 min) plus ~1 h 45 of controller re-runs.
- The gate is one run: `--no-fail-fast`, output teed to a log, the real exit code read. Count results from the log, never by running again. A failure in a test the diff doesn't touch → re-run that one binary to tell a flake from a break; a flake gets a follow-up line, not a suite re-run.
- Watch durations: the log line carries `<min>m of <Expected>m`. Past 2× → name the cause in the line (from the report or the agent's test log) and fix the skill, brief or plan that caused it.
- Don't move to the next task with open spec gaps or accept "close enough".
- Implementers follow skill:test-driven-development when the task has a test harness.
