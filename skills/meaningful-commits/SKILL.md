---
name: meaningful-commits
description: Splits work into one production-file-plus-test commit each, staged by path, with no build or test run per commit (compile and test at the PR gate). Use when the user asks to commit ("commit", "commit this", "make commits"), before running git commit.
---

# Meaningful Commits

## Overview

Create small, reviewable commits by pairing each production file with its test in the same commit, then continue to the next pair.

Core principle: one behavioral unit per commit.

Use only when the user asked for commits.

## Commit Unit Rule

Each commit should contain:

- One production file change
- Its corresponding test update or new test
- No unrelated edits

Then move to the next production file and test pair.

No prod+test pair (docs, config, single-file fix, already-finished work)? One commit per concern instead.

## Workflow

1. Choose the next production file to complete.
2. Add or update its corresponding test.
3. Stage only the pair files by path (`git add <prod-file> <test-file>`) — not `git add -A` or `git add .`, which sweep in unrelated work.
4. Commit with a clear why-focused message.
5. Repeat for the next pair.

## No Build Per Commit

Committing compiles nothing and runs no tests. Verification lives in two places only:

- **The task:** the tests its change touches, run while writing it (before that pair is committed).
- **The PR gate:** build, lint and the full suite, once, before opening the PR (skill:open-pr Step 0).

Splitting finished work into commits never rebuilds or retests per commit, even when commits may not build alone (cross-cutting signature changes). Commit in dependency order where cheap; bisect a broken middle commit with `git bisect skip`.

Why: 2026-12-06, a per-commit `cargo check` loop on one 835-file refactor ran ~800 workspace compiles and committed ~3 files/min (~4 h projected); batching with no per-commit build took ~20 min.

Allowed per commit (no compile): a formatter check and `git status` to confirm only intended files are staged.

## Common Mistakes

- Bundling unrelated pairs, or production code without its test, into one commit
- Committing incidental formatting or refactor noise
