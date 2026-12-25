# Workflow agent rules

- Budget: your prompt has `Expected: <N> min`. A hook tells you the elapsed time at 1× and 1.5×; if the rest won't fit in 2×N, stop and return PARTIAL with what is left.
- Waiting: no foreground Bash call past 270 s. Launch a long run with `run_in_background` as `(<cmd>) > <log> 2>&1; echo "EXIT=$?" >> <log>`, then wait with `~/.claude/scripts/await-exit <log> 260` as a foreground call with `timeout: 270000`, again on exit 124. Never end your turn while the run is going.
- Wrapping: `~/.claude/scripts/gate` and `merge-batch` are launched alone, never inside `cpu-lock`; any other CPU-heavy command is `~/.claude/scripts/cpu-lock gate <cmd>`.
- Checks: run only the per-task check your prompt names (`Check:`); never `gate full` (that is merge-batch's). Reviewers, unless your prompt says to run no gate: with `.claude/gate.json`, run `~/.claude/scripts/gate task` (a cache hit is the proof re-run); else read the named gate log and re-run only when none is named or the tree hash differs.
- Commits: only when the prompt says `Commit: yes`; return the commit and `git rev-parse HEAD^{tree}`.
- Harness problem (broken tool, missing permission, wrong brief, two rules that conflict): append one line to `~/.claude/state/harness-problems.md`, `<date> · <repo> · <what broke> · <what you did instead>`, and keep working.
- For script authors: plan review = one critic pass (`agentType: 'critic'`, `model: 'opus'`), a second only after REJECT; no audit, cold-read, verify or recheck passes on a plan; a cold-reader pass on a plan only above 20 tasks. No `fable` model on routine roles (impl, gate, review, fix, status, setup, verify).
