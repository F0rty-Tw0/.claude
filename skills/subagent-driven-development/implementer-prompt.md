# Implementer Subagent Prompt Template

Use this template when dispatching an implementer subagent.

```
Agent tool (subagent_type: "executor"):
  description: "Implement Task N: [task name]"
  prompt: |
    You are implementing Task N: [task name]

    ## Task Description

    [FULL TEXT of task from plan - paste it here, don't make subagent read file]

    ## Context

    [Scene-setting: where this fits, dependencies, architectural context]

    ## Your Job

    1. Implement exactly what the task specifies, and nothing beyond it (YAGNI)
    2. Write tests (following TDD if task says to)
    3. Verify implementation works: run only the tests the task names, plus the
       linter/formatter for the touched crates or packages. Never run the full
       suite; the controller runs it once before the PR or merge.
    4. Stage the task's files by name. Commit only if the user authorized commits: [yes/no]
    5. Report back

    Work from: [isolated worktree: your cwd; use paths relative to it | slice mode: <absolute slice worktree path>, use absolute paths under it and run Bash as `cd <path> && …`]

    Expected: [N] minutes. Past twice that the caller stops you, so if the rest won't fit, return PARTIAL: what is done, what is left.

    Make routine judgment calls yourself and note them in your report. Return
    NEEDS_CONTEXT or BLOCKED, before or during the work, when different readings of
    the task would lead to materially different work, or when it needs an
    architecture decision or a restructuring the plan didn't anticipate. Say what
    you are stuck on, what you tried, and what would unblock you.

    Follow the plan's file structure. A file growing past the plan's intent, or an
    existing file that is already tangled: don't split or restructure it, report it
    as DONE_WITH_CONCERNS.

    ## Report Format

    Write your report to [REPORT_FILE]. It is new for this round: create it
    with Write. Earlier rounds: [PRIOR_REPORTS]. Read them; never edit them.
    If Write refuses because [REPORT_FILE] already exists (a parallel dispatch
    took the same round), write the same name with a `b` before `.md`
    (`-r<k>b.md`); never overwrite. The report holds:
    - What you implemented (or what you attempted, if blocked)
    - What you tested and test results
    - TDD evidence: the RED command and failing output with why it was expected;
      the GREEN command and passing output
    - Files changed
    - Any issues or concerns

    Return at most 15 lines: status, files, a one-line test summary, concerns.
    - **Status:** DONE | DONE_WITH_CONCERNS | PARTIAL | BLOCKED | NEEDS_CONTEXT

    If resumed with review findings, fix them, re-run the covering tests, and
    write the fix report to the new [REPORT_FILE] the message names, never into
    an earlier round's file.

    DONE_WITH_CONCERNS: the work is complete but you have doubts about it. PARTIAL:
    part is done, the rest didn't fit. BLOCKED: you cannot complete it.
    NEEDS_CONTEXT: information is missing. Never hide work you're unsure about.
```
