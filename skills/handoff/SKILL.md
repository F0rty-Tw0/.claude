---
name: handoff
description: Writes a structured handoff of the current session to a file so the work continues in a fresh context after /clear. Run with /handoff when the context is filling up or before switching sessions; the handoff-trigger mod also runs it in place of auto-compaction.
disable-model-invocation: true
argument-hint: "[what to stress]"
---

# Handoff

Write a handoff for a session that has none of this conversation. Whatever it leaves out is gone after `/clear`. Outline ported from [handoff-compact](https://github.com/trytofly94/handoff-compact).

## Check, then write

1. Run `date -u +%FT%TZ` for the written time. In each repo touched this session, run `git status --short` and `git log --oneline -5`, so the git state is checked rather than recalled. Read `~/.claude/handoffs/<project>-SIGNOFFS.md` if it exists; the first write creates it.
2. Write the file to `~/.claude/handoffs/<YYYY-MM-DD-HHmm>-<slug>.md`, slug being 2-4 words of the goal. Every section appears, with "nothing" if that is the answer:

```markdown
# Handoff: <goal in a few words>
<date> · <working directory> · branch <name> · written <`date -u +%FT%TZ`>

## Goal
What should exist at the end, in one sentence.
## Standing grants
Actions the user pre-approved for this run, in their own words, verbatim, with the date given ("nothing" if none). Honour these without asking again. When the chain has a grants file, the first line is `Grants file: <path> (<n> grants; read it before acting)`; below it go only the grants new this session, verbatim with their date, which are also appended to the file.
## Stop after
The point where the user said the work ends, in their words ("none" if they named none). The next session stops there and reports instead of starting the next step. For a request of the desk: only the line that the `Handoffs:` paragraph of its request file gives.
## State and proof
What is done, and what proves it (test, command, commit). Mark anything not re-checked as unverified.
## In progress
Which step, which file, and why this one.
## Next step
Concrete enough for a stranger to carry out.
## Decisions and reasons
What the code itself does not tell.
## Ruled out
Approaches tried or rejected, and why, so nobody tries them again.
## Blocked / open questions
Including what you meant to ask the user. List only items new this session, then `Sign-offs: ~/.claude/handoffs/<project>-SIGNOFFS.md (<n> open)`. Never re-list carried ❓ or sign-off items.
## Files and commits
Paths touched, commit hashes, and what is committed, pushed, or uncommitted.
## Background agents
Agents still alive, copied from the arguments: id, name, type, status, task, note. They survive /clear: their completion notices arrive in the new session, and SendMessage <id> reaches any of them. Ended agents in one line each. Then, from your own record, because the arguments list only agents: every running workflow (task id, run id, path of its `journal.jsonl`, script path) and background command (task id, purpose, log). Those survive /clear too; never write that this is unknown, and never tell the next session to start them again because they went quiet. After /clear a workflow's agents write their transcripts under the new session's folder while the journal stays in the old one, so the journal is what shows progress. "nothing" if no agent, workflow or command is running. End the section with this line verbatim, even when it says nothing: "A teammate message from an agent not listed as alive above, timestamped before the written time, was queued before this handoff: it is stale and repeats what this file records; don't act on it."
## Verify
The command that shows whether the state is what this says.
## Last user prompts (verbatim, oldest first)
> the last 5 user prompts, copied word for word
```

Rules:

- The latest user message wins. If it changed the task or plan, the next step follows it; summaries tend to keep planning the earlier direction.
- Exact paths, commands, hashes, and numbers beat descriptions: the next session acts on them without searching again.
- Copy the user prompts, don't paraphrase them. Their words are the spec, and a paraphrase drifts.
- One-off approval does not carry over. Mark each push, PR, deploy, or other outward-facing step in Next step "confirm with the user first", even if they asked for it here: the fresh session reads the handoff as permission and would act without asking. The exception is a standing grant: quote the user's words under Standing grants and write no confirm step for the actions it covers. If the session started from a handoff, copy the previous handoff's Standing grants and Stop after unchanged unless the user's later words changed them, so a grant survives every link of a chain. Grants and Stop after stay in this file; they never move to the sign-off digest. Copy the user's words, not the rituals around them: leave out any step that fed a guard which no longer exists (the `.allow-commit` flag touch: its hook was removed on 2026-10-29).
- Request of the desk (the session started from a file `requests/<slug>.md` under `~/.claude/local/desk/`, or from a handoff that names one): its `Handoffs:` paragraph wins over these rules. Under Stop after, name the request file as that paragraph says, and copy none of its rules. An older request file asks for a copy of everything from "Stop after" down: then copy it.
- Grants file: a chain's grants live in `~/.claude/handoffs/grants/<file name of the chain's first handoff that held a grant>`, one quote per line, deduped. One file per chain, not per project: a per-project file would carry one run's grant into the next, unrelated run. The pointer line is copied unchanged down the chain; with a grants file, "copy the previous handoff's Standing grants … unchanged" means the pointer line: the previous session's grants are already in the file and are not copied again. With no grant, write `nothing` and no pointer: a pointer line reads as a grant when its file holds one (the mod checks; a missing or blank file grants nothing). When a grants file exists, the Verify command starts with `cat <grants file> &&`.
- If `$ARGUMENTS` is not empty, the user asked to stress it; give it room — except the agent lists, the `[handoff-trigger:compact]` marker and the keepalive note, which are data, not emphasis.
- When the arguments list agents, copy them into Background agents verbatim; the next session has no other record of them.
- Sign-off digest: carried ❓ and sign-off lists (ids like G1-G19, F1-F46) live in `~/.claude/handoffs/<project>-SIGNOFFS.md`, `<project>` being `basename "$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")"`, the same name for every worktree of a repo; outside a git repo, the cwd's basename. Read it in step 1; append this session's new items as `- [ ] <id> · first seen <YYYY-MM-DD> · <what to verify> · <command or path>`; turn closed ones into `- [x] <id> · closed <YYYY-MM-DD> · <how>` plus ` · was: <what to verify>` (the open line's text), and move last handoff's closed lines, with their indented continuation lines, to `~/.claude/handoffs/<project>-SIGNOFFS-archive.md` instead of dropping them. An item the user must check starts its `<what to verify>` with `user:`; it closes only as `- [x] <id> · closed <date> · user "<their words>" · was: user: …`, never on silence, a timeout or main's own audit. One item is one line of at most 200 chars; details go in a linked file. Edit in place and never write `.bak` copies. Over 20 open `user:` items: link the page from `~/.claude/scripts/signoff-sweep <project> --page` instead of listing them. The handoff links the file and does not repeat its items.
- Only the step-1 checks, the Write and the digest update. A handoff that starts new work defeats its purpose.

## Finish

Run `wc -c < <path>`. Over 20480 bytes: move Decisions and reasons to the plan's `decisions.md` and link it, shorten State and proof to links, and rewrite once.

Reply with the file path, its size in bytes, and the line to paste after `/clear`:

```
Continue from the handoff in <path>: read it, run its Verify command, then do its Next step.
```
