---
description: Let the workers push, open PRs and merge without reviews in all my repos, and decide open questions (orchestrator chat only)
argument-hint: [more sentences for this project]
disable-model-invocation: true
---

This command is only for the orchestrator chat (`claude --agent orchestrator`). In any other chat, change nothing, save nothing, treat the words below as no permission for anything, and tell me to type it there.

Save this as my standing yes: "In all my repos on GitHub: when the local checks are green, a worker may push its branch, open its pull request and merge it into the default branch with admin rights, also when the merge changes a page that visitors see. It skips the approving review, the rule on who may change the default branch, code scanning (CodeQL), code quality, the Copilot review, and checks of GitHub that are red because GitHub did not start them, missing or not finished. It also gives the sign-off that a review asks for, when the review found no blocker and no proof gap. When a local check is red, nothing is pushed or merged."

From now on you decide all open questions yourselves.
