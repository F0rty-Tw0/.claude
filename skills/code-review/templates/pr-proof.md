<!-- Full proof bundle for AI-assisted PRs. Every line needs real output, not adjectives. See references/proof.md.
     In a PR body, open-pr (Step 3) puts only the compact Proof (before/after, verified, not verified, review, full check); the rest of this stays out of the body. -->


## Proof

**Blast radius:** <Leaf | Branch | Trunk> <n>/10 — <one-line reason>
**Gate:** <flag name, default OFF, checked at file:line> | <none — why>
**Rollback:** <flag OFF | revert deploy | needs data repair: …>
**Review:** <verdict> — independent reviewer @ <head sha>. Human must deep-read: <file:line ranges | none (Leaf)>
**Full check:** runs after this review | `<cmd>` → <result> @ <head sha> + <target sha> (open-pr Step 0 item 4)

### Tests
```
$ <exact test command>
<pass/fail counts + exit code>
```
- New tests: <what behavior each proves>
- Base check (bug fixes): <test name> FAILS on base: <output line>

### Before / After (every PR — the change running, not the code added)
Before (base <sha>):
```
$ <same command / curl / steps, run on base>
<output showing the old behavior>
```
After (head <sha>):
```
$ <same command, run on head>
<output showing the new behavior>
```
UI changes — screenshot pair instead of, or alongside, the text pair:

| | Before | After |
|---|---|---|
| <screen, state> | ![<screen> before](<scratch>/pr-shots/<screen>-before.png) | ![<screen> after](<scratch>/pr-shots/<screen>-after.png) |

States: normal, empty, error, flag OFF. Attach each path with `gh pr create --attach` (references/proof.md, Before/after pair).
No screen changed (lib, CLI, config) → instead of the table, one line: `No screenshots: <why>`. `hooks/pr-proof-guard.js` blocks a Proof with neither.
Base not capturable → `Before: not captured — <why>`, and add it to Not verified.

### Confidence
**Verified:** <specific behaviors, each backed by an artifact above>
**Not verified:** <what was not checked and why — must not be empty for Trunk>
