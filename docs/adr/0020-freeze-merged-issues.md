# Freeze merged issues

After GitHub confirms that an issue's PR merged, its issue and work flow become
read-only. A successful Merge receipt remains a delivery fact even when a later
attempt failed or an older runner invalidated the receipt. An externally observed
merge is retained locally so the lock survives server restarts and GitHub outages.
The issue page hides Start and Resume as soon as it observes the merge, even if a
running block delays saving the observation. Merged and closed issues keep old
work errors in attempt history and omit them from the issue blocker banner.

The controller rejects work starts, retries, route Start/Resume, graph and definition edits,
request changes, issue settings, metadata edits, grouping, and bulk updates for
merged issues. HTTP routes enforce the same rule before mutation. For a linked
PR, editable actions refresh its GitHub state first; an unavailable status blocks
the action. Local issues without a PR or issue branch need no remote lookup.

Viewing history and artifacts, opening the checkout, and stopping existing work
remain available. Opening a merged issue from a GitHub folder shows its saved
Factory report and **Open on GitHub** link without rewriting the report.
Reading a merged flow never refreshes its saved block
definitions, invalidates successful attempts, or suggests new branch updates.
Template changes discovered on other issues also preserve the merged history.

Close remains a separate, explicit acceptance operation. Its existing Retro and
Cleanup sequence can finish or retry, and closed issues can be archived. The
Inbox and opened issue show **Delivered** when Factory confirms delivery to the
issue's target branch, including previously saved deliveries. A Boss contribution
reaches this state when the batch that includes it merges into that target.
Select **Resolved** in the project issue list to see issues awaiting closure.

In **Resolved**, select issues individually or use **Select all** to select the
visible results. **Close** accepts the selection as Fixed and skips Retro.
**Close with retro(s)** accepts it as Fixed and runs Retro before Cleanup.
Review the selected issues and any attached sub-issues before confirming.
Factory checks each closure separately and reports which issues need attention.

Fixed closure requires Resolved and validates the original merged candidate and
its retained proof. Current required checks, evidence digests, group proof and
human observations still gate acceptance. Other configured closure reasons,
including Duplicate and Won’t Do, remain available without resolution. Existing
opt-in automatic closure retains its meaning.

After closing the issue, select **Reopen** from its issue page. This also works
from Archive. Factory retains the previous delivery and attempts, then prepares
a new implementation cycle with its own branch and pull request. Issue Discuss
opens for the follow-up. **Save feedback** appends the agreed wording to **Your
words**. Select **Start** to authorize the new run.

A contribution that Boss defers has only merged into its integration branch.
Its issue shows the deferral reason and offers **Prepare batch repair**. This
keeps the original checkout, PR, and attempt evidence and prepares a fresh work
cycle for the same issue. Select **Start** to authorize repair. The replacement
must pass the failed checks on the receiving batch candidate alongside the usual
contribution checks. The contribution remains pending delivery until that batch
lands on the managed destination.

See the [implementation plan](../plans/merged-issue-freeze.md) and
[verification commands](../agents/verification.md).

## A later repair of a failed required check

Open **Close** on a delivered issue to review the failed Verify run, the later
passing run and how many failed tests passed. Confirm **Fixed** separately.
Factory checks GitHub again at acceptance. It keeps the original candidate,
failure and delivery in the closure record alongside the repair and the
suite and test names matched across both attempts.

Close uses the saved PR source and merge receipt even when the issue checkout
has been restored. It verifies the local checkpoint separately.

When Factory shards fail, Close reads the target’s first-parent history in
pages of 64 commits. A review can inspect up to eight commits for one candidate PR and
two groups of 16 subsequent PRs per pass. If Close reports partial progress,
retry Close to continue on the same Factory server. A restart or changed
target starts a fresh review. If the target changes during verification,
the banner, Close and Discuss show **Review required**. Close marks earlier
evidence as stale. Review again to enable **Fixed** once Factory verifies
coverage on the current target. A failed check without a verified repair
still shows **Acceptance blocked**.

Acceptance checks the repair and later PRs
independently of preview. Factory checks the workflow, jobs, checkout parents and
Git trees. Each failed test must pass in the corresponding shard of the same
repair run. Close retains each job ID and log digest and rejects ambiguous
matches across shards. The repair checkout must have the
delivered repair tree. Its commit ID can differ. Unavailable history,
unresolved checks and changes that prevent proving coverage keep Fixed
blocked. This review cannot start Work or repeat delivery.

When a repaired suite gains independent tests or the verifier changes outside
the CI path, Close also checks the Verify run for the current target tree.
The dialog links that run. The closure record keeps the original and passing
source lines for each case, its shard and the corresponding job and log
digest for each run. A changed assertion, helper, selection or failure path
blocks Fixed when Factory cannot prove equivalent coverage.

Close maps delivered JavaScript and TypeScript lines to syntax nodes, including
lines inside multiline statements. It checks enclosing functions and conditions
even when the statement stays in place. For anonymous callbacks, the call chain,
callback position and other registration arguments must still match. Close also
compares arguments to intermediate calls, ignoring the bodies of inline callbacks.
Changing `channel('errors')` to `channel('status')` blocks Fixed even if the
event and callback stay intact.
For registrations in `&&`, `||` and `??` expressions, Close checks the operator
and which operand contains the registration. When the registration is on the
right, Close also checks the left operand because it controls whether the
callback gets registered.
A new guard on a retry must trace back to the default value passed by its caller.

A resumed review checks earlier PRs again before returning a result. Preview
and acceptance have separate cursors. A change of target starts a new review
even if the preview succeeded. Immutable job logs and checkout objects can be
reused across these reads.

## Review acceptance after delivery

The banner above Flow and the Close card show the same assessment as the
sidebar, Issues and Discuss. A blocked Merge attempt remains available in
Merge history. After confirmed delivery it no longer calls for another Merge.

Open Close to check the current delivery. Factory keeps that assessment in
memory and reuses it across page refreshes. Ordinary list reads do not ask
GitHub for checks. Changed evidence or a new target requires another review.
A server restart clears the assessment. Fixed still checks the delivery and
proof again on confirmation. Cancelling leaves the issue open.
