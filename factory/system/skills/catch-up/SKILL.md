---
name: catch-up
description: Use for "$catch-up", "/catchup", "catch me up" or "catch up" on a stale work thread. Check whether the work still matters, then retire it or bring it current.
---

# Catch up

Recover the original goal, the last decision and any outstanding commitments from this thread. Honor a request for a summary only by keeping the entire turn read-only. Otherwise carry out the steps below within existing permissions. A catch-up request alone gives no permission to publish, rewrite remote history, close records, delete data or message others. Never merge.

## Check what changed

- Identify the project, checkout, branch, pending edits and related issues and pull requests. In Factory, read the current issue, active attempt, owner and delivery target through the project's Factory interface. Leave worker branches, publication, acceptance and cleanup to their assigned roles. Never launch a second worker.
- Check live PR state, reviews, checks and related changes by other contributors. Use the PR base or assigned delivery branch. Otherwise use the project's integration branch (dev for Timey), falling back to the remote default. Fetch the latest relevant refs, or inspect them remotely for a read-only recap.
- Check the original symptom or requirement against that target. Inspect the affected code and relevant tests. A closed PR alone proves nothing. Compare any replacement against the full goal, including unique work here. If evidence is missing or mixed, keep the thread open and say what you couldn't verify.

## Retire obsolete work

When the goal is met, no longer applies or a better-supported change covers it in full, cite the evidence. Distinguish a pending replacement from a shipped fix.

- With authorization, close only this thread's redundant open PRs and obsolete issues. Give the reason and link the replacement. Keep shared issues open while a replacement is pending. For a teammate's open PR, link the retired PR in a handoff and ask them to flag a stalled replacement. Draft the message if sending lacks approval.
- Release only resources this thread started. Verify each recorded handle and owner, including the current command for a PID. Never select by port or name alone. Preserve shared resources and user edits. Stop any thread-owned PR watch.
- Check the results. List anything left untouched or blocked. Only when nothing remains, settle the thread if supported and authorized, or say it's safe to close this chat. Chat closure does not accept a Factory issue.

## Continue useful work

Compare changes since the merge base with the assumptions behind this work. If an API, invariant or workflow changed, explain the smallest revision needed before updating the branch.

For an authorized update of an independently owned branch, record the old tip, merge base and remote head. Rebase onto the verified target in a clean checkout. Isolate dirty work in place by using a separate disposable checkout for the candidate. Compare old and new patch series with git range-diff and run the project's required and focused checks. Stop on conflicts, unexplained differences or failed checks. Leave unpublished work local. For an authorized PR rewrite, use an explicit force-with-lease pinned to the recorded remote head and verify the published tip. Never retry a rejected lease blindly.

Leave the chat open. Give a 15-second briefing in plain English. Say why the work matters now, link the issue or PR, and distinguish verified progress from proposed changes. Include review and check status when relevant. List up to three blockers or remaining tasks. End with one recommended action or decision.
