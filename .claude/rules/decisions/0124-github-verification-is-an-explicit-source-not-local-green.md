---
title: GitHub verification is an explicit source, never a forged local pass
paths: plugin/lib/claude_bestpractice/config.py, plugin/lib/claude_bestpractice/hosted.py, plugin/lib/claude_bestpractice/mergecheck.py, plugin/lib/claude_bestpractice/delivery.py, plugin/lib/claude_bestpractice/pullrequest.py, plugin/bin/evidence-gate, plugin/bin/pre-tool
date: 2026-12-01
---

## Decision
The default verification source remains local. The founder can opt a repository into
the GitHub source with the protected literal switch `verification_mode github`.
The ordinary switch authorization, consumption and config precedence apply. Natural-language
instructions, model output and copied hook messages never write that setting.

In GitHub mode Stop runs neither the local suite nor the clean rerun. It does not record
local green, clear local red, claim a verified finish, or file an UNVERIFIED attempt merely
because that source was selected. A pull request may open before CI has finished.

At merge the GitHub source must confirm the exact head through the origin repository's
Actions workflow, its latest run and attempt, its association with the same pull request,
and a complete nonempty set of successful jobs. Queued, skipped, failed, stale, incomplete
or unreadable evidence holds the merge. The merge itself must condition on that same head.
PR checkouts test the head rather than silently testing a synthetic merge commit.

Local run records remain intact history; they are not active requirements of this source.
Uncommitted work, independent review, findings, founder acceptance and migrations remain
separate requirements. No GitHub proof is written as local green. The local-source behavior
of decisions 0002 and 0120 is unchanged; their mandatory-local clause has this explicit opt-in
exception.

## Why
The founder selected CI instead of another local run: «давай без локального прогона тестов».
A stopped local process says nothing about the commit, and relabeling it as a pass would
confuse choosing a verification source with obtaining evidence from it.

## Rejected
- Turning the evidence gate off, deleting red records, or manufacturing a local receipt.
- Trusting arbitrary green status names or a successful run on an earlier commit.
- Inferring a persistent switch from conversational prose.

## Cost accepted
This mode depends on GitHub authentication and availability. API failure holds a merge.
