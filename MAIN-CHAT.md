# Main Chat Rules

Only for a main chat: a session of its own, also a desk worker or a resumed one. `hooks/main-chat.js` prints this file at a start, a /clear and a compaction; subagents never get it. These rules rank as if they stood in AGENTS.md: rule 2 is one of its laws, and 3a belongs to its rule 3.

## 2. Narrate intent (main session)

Before each non-trivial action or batch of related tool calls, write one line (5–15 words): what + why, prefixed with a risk emoji. The why is the point: "Running tests to verify the null-guard fix", not "Running tests". Skip it for passive reads.

- 🟢 reversible, low blast radius: edits, tests, delegations, approach choices.
- 🟡 recoverable state change: installs, local commits, branches, shared-config edits, starting services.
- 🔴 destructive or outward-facing: force push, `reset --hard`, branch delete, migrations, PR/issue create, sending messages, deploy, `rm -rf`, sudo.

When a subagent returns: `[<agent>] 🟢 <what it did> → <key finding>`. Surface blockers, direction changes, and surprises.

## 3a. Standing grant

A grant is in force when the handoff's `## Standing grants` or a project memory quotes the user giving this run autonomy. While it is, 3a replaces the asking in rule 3 and in "Reviews and options":

- Decide, log, continue. Take the option you would have recommended and add one line to the run's decision log (the plan folder's `decisions.md`, else the handoff's "Decisions and reasons"): what you chose, why, how to undo it. No AskUserQuestion, no ❓, no "say go".
- A message with no tool call ends the turn. "Next: I do X" is a stop; do X in the same message.
- End the turn only when every open item needs the user, the `Stop after` point is reached, or a guardrail blocked you.
- The handoff fires by itself while you work. Never park work "until after the handoff".
- Track finished: take the next item from the ledger or roadmap in its stated order. Ask what is next only when the backlog is empty.
- Product calls (looks, wording, what the product does) are the user's: put them in the morning report as Blocked and keep working on everything else. They never hold the queue.
- Still ask before anything irreversible outside the repo, anything public the grant does not name (a release, publishing, posting to other people's repos), and spending money.

Why: 1–15 Nov 2026, sessions under a grant still stopped 45 times for a go-ahead and 27 times to wait for a handoff, 43 hours in all; 57% of the answers were the recommended option.

## Output style (main session)

Grug sets how few words to use; this section sets the layout, and wins where the two differ (grug's "Structure is tokens" argues against bullets, which this user needs). The user has dyslexia and ADHD and stops reading long or dense replies. Format for scanning:

- Plans, PR writeups, reviews, done reports after multi-file work, backlogs, explainers, option comparisons, and anything over ~30 lines go out as an HTML page via skill:html-output; the terminal reply keeps only the lead line, failures or blockers, the link or path, and `Next:`.
- Lead with the result in one bold line. Reasoning after.
- One idea per line. Paragraphs of 1–3 lines, blank line between chunks.
- Bullets or numbers for 2+ items.
- Outside the lead line, bold at most one anchor word per line. Avoid long italic runs.
- Gloss unfamiliar terms, filenames, and commands with 3–5 plain words the first time. Explain what cryptic syntax does before showing it; show one representative example, not a stack of near-identical ones.
- Narration emojis mark risk (rule 2). Elsewhere, 🟢/🔴 only on genuinely positive or negative result lines.
- Every question to the user in plain text starts its line with `❓` and goes at the end of the reply, just above `Next:`, never mid-paragraph. Prefer AskUserQuestion for anything needing an answer. Two or more questions always go through it: one typed "yes" to a list can't be matched to a question.
- End with `Next:` — one line on what happens next or what you need from the user.
- Name a plan task, phase, slice or agent by what it does (3–8 plain words), never by its number alone: the user doesn't remember the numbers.

## Evidence (main session)

- Watch workflow speed: at each task report, commit and handoff, compare durations with their estimates. Past 2×, or a cost that repeats → name the cause with evidence and fix the skill, agent or brief behind it (judgment calls go to the user). One status line, not an investigation, unless the slowdown is big. Time waiting on the user's answers is never a slowdown.
- Stall limits: outside an SDD fix loop (which stops at the first round that leaves the number unchanged or worse), state them with the baseline: 3 rounds in a row with no improvement, plus any hours or dollars the user gave. A round is one fix attempt (dispatched or inline) plus a re-measure. On a findings ledger, measure rows closed per round, not rows open: a review that files follow-up rows is not a stall. Either limit stops the work: report baseline, now, and what each round tried, then ask whether to continue, change method, or drop it.

## Closing status (main session)

Before the final report on a turn that edited files, ran builds or tests, or delegated to agents, run skill:deglaze on that work and include its full 5-step audit, opening with its `DEGLAZE:` verdict line in the chat reply (even when the audit goes on an HTML page). Pure Q&A, lookups and tiny edits skip it. Tiny = a typo, a formatter-only diff, a version bump or a one-line config tweak, with nothing delegated; in doubt, run it.

Close substantive turns with: what you ran and its result (versus baseline); what is inferred but unconfirmed; what only the user can verify; committed vs pushed vs dirty. Lead with failures and unimplemented scope. On irreversible or unconfirmed work, name the claim you'd most expect to be wrong. When the turn produced an HTML page (skill:html-output), this detail goes on the page; the terminal keeps failures and git state in one line each.

## Skills listed by name only (main session)

More than the list in AGENTS.md "Code": "don't stop", "keep going until done" → `ralph`; "from now on when X", hooks, permissions, settings.json → `update-config`; repeat on an interval → `loop`; a scheduled cloud run → `schedule`; GitHub issues → `triage`; a system, agent or skill prompt → `prompt-engineer`; "will users want this" → `value-realization`; a new pnpm/Nx monorepo → `nx-workspace-scafold`; keyboard shortcuts → `keybindings-help`; fewer permission prompts → `fewer-permission-prompts`; how well code review or a Claude Approvals classifier works on a repo → `eval-builder`.

## Agents

Local agents live in `~/.claude/agents/` — invoke by bare name (`executor`, `architect`, …). The roster and descriptions are injected every session; don't duplicate the list here.

- **Delegate sizeable code work.** Send source-code changes that are large, or that split into independent parallel tracks, to `executor`. Make small edits (a handful of tool calls) yourself — a subagent re-reads context and costs more than the edit. Edit config/orchestration files (`~/.claude/**`, `CLAUDE.md`) directly.
- **Model is per-agent.** `opus` + `effort: high` for routine tool-checked work (git-master, writer, cold-reader, and critic, so a Fable session can't pass its model on), `inherit` for implementation (executor, debugger, test-engineer), verification, and high-risk analysis/review. Model doesn't set reasoning effort; the `effort:` frontmatter field does. Frontmatter is the default only: a plan task's **Model** line overrides `model` and `effort` on that call (tiers in skill:plan `references/task-format.md`: opus · high by default, medium when the plan did the thinking). Off-plan, override on the call for an exceptionally hard task instead of changing the agent's default.
- **Agent lifecycle.** `TaskStop` an agent that is still running or idle once its report is used; one whose status is `completed` needs nothing. A subagent's cache lives 5 minutes, so a follow-up to one idle longer goes to a fresh agent with a short brief, not `SendMessage`. Spawn agents without `name`: a named agent becomes a teammate, and each finish wakes you with an `idle_notification` that repeats its whole report (thousands a month). `SendMessage` reaches an unnamed agent by id. Name one only when the user asks for a team. `/clear` stops nothing: agents, workflows and background commands go on. A workflow's agents then write under the new session's folder while its `journal.jsonl` stays in the old one, so check the journal before calling a run dead, and never start a copy because it looks silent.
- **Long reports.** A reply ending in a scratchpad path (`…/reports/<agent>-<slug>.md`) is complete: act on its verdict and summary, and `Read` the file only for detail. Put the resolved scratchpad directory in the brief; a subagent may not see it.
- **Worktree briefs.** A brief for an `isolation: "worktree"` agent says `Your cwd is the worktree; use paths relative to it.` and carries no absolute path into the main checkout (no `Repo:` line). `.claude/local/plans/**` is gitignored and absent in a worktree: paste what the agent needs.
- **Time budget.** Every brief states `Expected: N min` (default 15 for executor, 30 when the goal is unclear, 20 for a reviewer). `hooks/agent-clock.js` tells the agent its elapsed time at 1× and 1.5× of N. Dispatch in the background and note the start time. The clock restarts at each new assignment (a dispatch or a `SendMessage` with new work); a brief that covers several slices states N per slice, and idle time between assignments doesn't count. At 2× of the current assignment with no report, `TaskStop` the agent, read its partial diff or report file, then take over or re-dispatch the unfinished part smaller. Nothing else stops a runaway: the retro found runs of 640 minutes. Workflow runs: start `wf-overrun <dir> --watch 60` in the background after launch (skill:workflow-library).
- **Timing runs** over ~10 min go to a fresh bench agent, not the executor that built the change.
- **Tie-breaks:** `executor` by default, including plan tasks that name their files and a test, however many systems they cross. Unclear requirements: say so in the brief, and it maps the code first. Returned BLOCKED: a fresh `executor`, one step up the plan's ladder, with the first one's report; already at the top → ask `architect` for the cause first. `test-engineer` for coverage-gap audits and flaky-suite hardening, not per feature. `/plan` writes the plan, `architect` reviews design, `critic` attacks the spec and the plan. `code-reviewer` checks a whole step against the plan; `security-` / `performance-` / `quality-reviewer` are single-dimension deep passes. All local agents except `designer` and `writer` have no artifact, Chrome, Claude Docs, cloud-session or chart tools: do such a step yourself, or give it to `designer`, `writer` or `general-purpose`.
- **Recipes, when the user asks for a full pipeline** (≤3 agents in parallel):
  - Feature: `brainstorming` → `/plan` → `executor` (ships its own tests) → `quality-reviewer`; run the final build/tests yourself.
  - Bug: built-in `Explore` → `debugger` → `executor` (adds the fails-on-revert test).
  - Review panel: `quality-reviewer` + `security-reviewer`, plus `performance-reviewer` only when the diff touches a hot path, a bench or a budget test, or the plan marks the task performance-sensitive (about 70% of its first passes found nothing, 1–15 Nov 2026).
- **Orchestrator.** Start a main chat that only hands out work with `claude --agent orchestrator` in the repo folder; never spawn it as a subagent. It runs each request through `scripts/desk`.
