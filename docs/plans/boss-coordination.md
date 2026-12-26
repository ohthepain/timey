# Boss coordination

The Factory sidebar pins **Project Discussion** and **The Boss** in **Chats**.
The caret collapses or expands the section. By default, the two pinned rows and
the six most recently updated note or issue chats fill the list. Select **Show
more** to see older note and issue chats.
A chat opens its saved history and draft. Send `@boss status` from Project
Discussion, Issue Discuss, or a Night Run chat to ask about managed targets.
An issue's status exchange also appears in its owning Night Run chat. Select
**Coordination outcome** in those chats to jump to the corresponding reply in
**The Boss**. The Boss title stays above the scrolling transcript. Replies in
that transcript use the Boss icon and show the author and timestamp on one line above the message.
The Boss chat records queue arrivals and delivery outcomes, including merges
confirmed after an interruption or performed directly on GitHub. Its transcript
keeps your place when messages arrive while you browse older history.

## Manage delivery

Timey sets `bossBatches` to `false` in `factory.config.json`. Factory reads
this on startup. New Work uses the destination branch and each issue merges
through its own PR. Projects that omit the setting retain batching on
`number_2`. Existing batches can finish under the rules below.

Boss coordination is mandatory for every Factory Merge. Each repository and
target branch has one delivery slot. Missing coordination storage blocks Merge.
Factory registers the configured destination and upgrades previously unmanaged
targets automatically. Earlier attempts without a slot must be reconciled before
another Merge can write. In **Admin**, select a **Managed target** to hold or
release delivery or schedule a handoff. Releasing a hold keeps coordination on.

When a Merge block starts, it sends a slot request to the Boss. The issue's
request and the Boss's reply appear in chat. Factory saves the request and its
queue entry together. New batch contributions enter in request order. Existing
PRs keep their publication priority. The active attempt keeps the slot
while it updates its candidate, waits for focused checks, or repairs a blocker.
Only the slot holder may update or merge a live GitHub PR. While that PR waits
for hosted checks, the next eligible contribution in the same batch can prepare
locally against the confirmed batch branch and the holder's pinned PR candidate.
Preparation uses an isolated checkout and performs no GitHub writes. Once the
holder lands, the next issue reuses that work only when its source and the
confirmed batch tree still match; otherwise Merge prepares against the current
batch tip after admission. A paused or removed preparation waiter releases its
claim so the following queued issue can prepare.
When a Merge pauses, its queue entry keeps its original position. Another attempt
can use the slot while it waits. A retry returns to its saved position and waits
for any current holder. GitHub branch protection and the Merge approval policy
continue to apply to the current PR head and target.

Boss waits for eligible issues in the batch's Work and Merge blocks, including
issues queued to start Work. An issue that pauses, needs input, or has a blocker
such as a pending Factory restart can release the batch while it waits. It keeps
its checkout and can join a successor when it resumes. A pending GitHub write
still requires reconciliation. The morning cutoff overrides the wait for
unfinished issues. When final Merge takes the delivery slot, Boss freezes
membership and proof. A drained batch can deliver a single integrated issue.

An operator can assign an issue to a batch before the final Merge slot is
granted. Boss uses the assignment for Work and Merge. An assigned issue holds
the batch while it can proceed in Work or Merge. Removing an integrated issue
keeps its original contribution and rebuilds the final Git tree from the
remaining members. A retained contribution can be added to another open batch.
A stopped batch keeps its attempt, checkout, and evidence for Retry. Boss can
deliver another ready batch against the current target while the stopped batch
waits. A shared blocker, a target hold, or **Pause Factory** prevents automatic
advancement. If the stopped Merge recorded a GitHub write, Boss checks the exact
PR and target ref before releasing the write. It keeps the target held when
those observations cannot settle the outcome.

Use **Kill batch** on an undelivered Boss batch to end its delivery attempt.
Stop a running attempt before killing the batch. Factory retains the original
issue, branch, included issue links, and attempt evidence. The included issues
show **Waiting for next batch** until the delivery queue next drains. If the
queue is already idle, Boss waits for a new delivery cycle. On drain, Boss
carries the saved contributions into a successor batch and runs the normal
delivery checks against the current target. The original issue links to its
successor once Boss creates it.
Removing a member from pending carryover keeps its historical link in the
killed batch and excludes it from the successor. If all members are removed,
Boss skips the successor.
Reconcile any outstanding GitHub write and close any open final PR before
killing the batch.

Before sending the batch merge request, Factory reads the target branch's
classic protection and active rules from GitHub. If those settings require
review approval or Factory cannot confirm them, Merge waits for human action
and keeps its PR and check results. With Auto-restart enabled, a confirmed issue
or final batch merge schedules a restart for its destination branch and merge
revision. Factory keeps admitting Flow work until the installed checkout
contains that revision on the destination branch.

Once Boss grants the slot, Merge fetches the effective destination and merges
that commit into the managed issue checkout. This is the delivery branch for
one-by-one delivery and the integration branch for a batch contribution.
Factory resolves conflicts in the checkout before retargeting the PR or pushing
an updated candidate. If the destination advances during checks, Merge repeats
the local comparison against the new commit before writing to GitHub.

The Merge attempt's `merge-conflicts.json` evidence records each conflict event
with its candidate, target, and unresolved paths from Git. Paused and failed
repairs retain those paths. When Retry continues the same conflict, it keeps the
event ID so each path can be counted once. The resolution commit includes one
`Merge-Conflict: <path>` trailer per path. Trailer values use JSON string quoting
for paths with control characters, quotation marks, or leading or trailing
whitespace. A conflict-free merge has no conflict trailers.

Select **Hold target** with a reason to stop new admissions. **Release target**
reopens admission after a hold or a completed morning handoff. If a GitHub
response was lost during a merge, resume the affected Merge. Factory checks
that PR before allowing another write to the target.

The Boss also reconciles queued issues in the background. A saved merge receipt
or a confirmed merge of the linked PR into the managed target releases a stale
slot. Closed issues without an outstanding GitHub write are removed from the
queue. Factory preserves live claims and any write it cannot confirm.

In **The Boss**, the **×** removes a waiting or paused queue entry, or a stale
active entry for a closed issue. An active merge or an unresolved GitHub write
must be reconciled before removal. Removing a queue entry keeps the issue and
its pull request.

### Recover a failing batch

Once the combined candidate is clean and passes formatting and Fallow, Boss
runs the Update Branch metadata publication check and the sequence-aware Merge
browser replay in parallel. The browser runs Full Send before Merge. These
checks run before any protected batch update and the local full suite. The
local full suite, contribution proof, GitHub required checks, and Merge approval
policy still apply to delivery.

The Merge timing report records when each combined commit and tree became
available and when each focused check ran. For a hosted failure, it also records
when the failed check finished on GitHub, when Factory collected the evidence,
and when it handed the evidence to Merge repair.

After a repair commit, Merge replays supported commands from the retained failed
check records first. For full-suite failures, it uses the saved output to select
the failed browser scenarios, Node tests, and Vitest cases. A focused command
must report a pass for each selected case. A failed replay returns directly to
repair, and all required replays run again on the next repaired commit. Factory
reruns the full suite after those checks and the compatibility checks pass. If
the failure output identifies no specific case or supported command, the full
suite supplies the next verdict. Repair history retains the original command,
selected cases, runner settings, candidate commit and tree, and results.
Saved browser records can replay preceding scenarios in the same process and
select fixtures that delay Work admission or drop a filesystem notification.

Before each full assembled batch suite, the local verifier checks a copied
Factory installation, then runs the saved classic-scrollbar, sidebar cleanup,
Inbox and nickname-import scenarios. The preflight records the time and outcome
of each check against the candidate. A failed preflight enters the existing
Merge repair path. A passing preflight continues through the full local suite
and hosted required checks.

For a hosted failure, Factory asks GitHub to rerun only failed jobs when the
saved PR head still matches the failed candidate. GitHub keeps successful jobs
from that run. Factory reads the required check result again before proceeding.
If the PR head changed, it refreshes the candidate instead of reusing the old
run result.

When the combined suite fails, Boss first uses the guarded Merge repair
workflow. If repair stops without resolving the failure, Boss reproduces the
failure on the saved candidate and checks what happens when it removes each
contribution in isolation. If exactly one removal clears the failed checks,
Boss defers that contribution and any contributions that require it. The batch
issue retains the failed candidate, repair evidence, and isolation results. If
the results leave the cause uncertain, the batch stays held.

Boss replays the remaining contributions in their original merge order and
verifies the protected batch candidate again before delivery. The deferred
issue shows the reason and keeps its original checkout, PR, and evidence.
Select **Prepare batch repair** to create a fresh Work generation for the same
issue. Publish the repair as a replacement PR. Boss applies the normal
contribution checks and requires the original failed checks to pass on the
candidate prepared against the receiving branch. The usual approval and
branch protection gates apply.

## Approve a morning handoff

Enter the date and time in the project's IANA time zone, such as
`Europe/Stockholm`. Select **Reserve time for the full suite** when the morning
goal requires suite evidence. Approve the goal for the selected target.

Factory uses recent delivery and suite durations to budget the window. At
cutoff it pauses new admissions and lets an active attempt reach its normal
checkpoint. The handoff records unfinished issues and whether it missed the
deadline. The full suite runs in an isolated checkout of the observed target
commit. The outcome shows which commit passed, whether the suite failed, and
whether the target moved during verification.

## Approve a standing policy

Choose the permissions the Boss can use for the selected target, then select
**Approve standing policy**. Branch assignment uses the existing Destination
operation, including its checks for active work and a published PR.

Automatic cleanup accepts the digest and byte count of an eligible S3 asset.
At execution, the automatic collector checks the saved upload, retention, current
references, and the approved policy. Forced deletion remains an Admin operation
with its own approval.

## Set Run capacity

Boss checks the shared Run queue every five seconds. Start and Play still check
for an available slot when you submit them.

Open **Project Settings → General** and find **Run capacity**. Set a positive whole
number to limit simultaneous issue runs across the project's Coordination
store. Leave the field blank for no limit. Lowering the limit lets running
blocks finish and holds new grants until capacity is available.

This setting opens only the project's Coordination store. A project that uses
Git for coordination needs its Git connection. Projects using other
Coordination stores can set capacity before configuring the GitHub queue.

The Factory header shows how many slots are granted out of that limit. The
separate Action list can include attempts waiting at a saved checkpoint and
results still being confirmed in shared storage.

**The Boss** shows the Run queue, grants, and wait reasons above the Merge
queue. Boss Chat keeps each issue's request and the reply when Boss grants
the slot. Each Run grant greets the issue first, and issue sender names link
to the issue. The Work reply includes the assigned batch branch when available.
Releasing the slot leaves the conversation in history. Start, Resume, and
Night Run use the Run queue after their existing
eligibility checks. Pause or use **Stop queued Run** to withdraw a waiting
request. The existing controls still apply once the Flow starts.

Each batch on **The Boss** shows its current Run and Delivery queues, with the
status of each issue. Both lists refresh while the page is open. An issue without
a batch assignment appears in the project-wide queue until Boss assigns it.

A managed batch contribution receives its batch assignment before first Work
creates its checkout. Its later Merge request controls when it may update the
integration branch. A Flow returns its Run slot when its worker finishes or
stops on a blocker. Factory retains the issue claim while confirming the
result in shared storage. A saved wait for GitHub checks or a Merge slot
also returns Run capacity. When the wait ends, the worker requests capacity
again before continuing with its saved Flow, evidence, and execution claim.
The protected Merge approval and verification rules still apply.

Queued work stays with the runner that accepted it. This preserves that
runner's checkout and provider context. **Pause Factory** leaves queued requests
in place while active blocks finish. **Play Factory** dispatches waiting requests
as slots become available. **Start** or **Resume** requests a slot from an issue.
A restart holds new actions until the current work finishes. The runner restores
its saved Factory mode and checks the queue on startup if Running. A local marker
enables polling for saved Run requests. An interrupted attempt keeps its existing
recovery requirements. A different runner's live claim continues to protect its
issue. No capacity split or production limit is configured by default.

### Hosted capacity acceptance fixture

Use a disposable repository containing the candidate and its GitHub Actions
workflows. Enable Actions, allow merge commits, and configure strict required
status checks on the batch branch (`Batch contribution checks`) and the
`number_2` Merge target (`Early checks`). Use the same repository and
branch setup for guarded repair scenarios. The collector reads active GitHub
rulesets, merged PRs and their Actions jobs using authenticated `gh`.

Give two Fargate tasks the same clean checkout and access to a DynamoDB
Coordination table. The fixture derives a separate store partition from a fresh
UUID and the repository. Only that partition has capacity one. Put this JSON
configuration outside the tracked checkout on both runners.

```json
{
  "nonce": "REPLACE-WITH-FRESH-UUID",
  "region": "eu-central-1",
  "table": "fixture-coordination",
  "repository": "OWNER/DISPOSABLE-REPO",
  "batch": "boss/batch/FIXTURE",
  "target": "number_2"
}
```

1. Run `node scripts/boss-capacity-hosted-proof.mjs preflight CONFIG` to
   verify both branch rules. Land a contribution on the protected batch and open
   the final PR with human-first Merge. Set numeric `batchPr`, `finalPr` and
   `checkpointJob` in CONFIG. Use a pending required Actions job ID from the
   final PR. Check out its exact head on each task. Run `race CONFIG a` on
   the first task and `race CONFIG b` on the second, concurrently. Each prints
   the outcome for its role. Their runner records include the task ARNs and
   checkout identities. The winning runner releases its slot while the GitHub job runs.
2. After both processes exit, start a fresh process with `restart CONFIG ROLE`
   for the winning role. It reconciles the interrupted reservation and checks
   that the stopped request stayed withdrawn. Run `merge-order CONFIG a` to
   exercise the Boss Merge queue separately.
3. After the required jobs pass, approve the final candidate in Factory.
   Set `mergeTiming` in CONFIG to the completed Merge attempt's timing JSON.
4. Save stdout from `collect CONFIG a` as issue evidence. The collector checks
   the contribution's ancestry, each landed tree, passing required jobs and
   Factory's confirmation for the final PR head and target. Keep the fixture
   partition until the evidence is archived. Use a new UUID for another run.

### Hosted batch recovery scenario

Run this scenario on a disposable GitHub repository using the Actions, merge
commit and protected branch setup above. Require the aggregate Verify job
`test` as well as `Early checks` on `number_2`. Apply the strict
`Batch contribution checks` rule to `boss/batch/**`, including the receiving
batch. Keep the fixture branches and Factory evidence through collection.

1. Create a healthy contribution and a separate fault contribution in the
   disposable project. For a reproducible fault, add a failing assertion in
   an existing full-suite test in the fault contribution. Choose a test outside
   both contributions' focused Work commands. Confirm both contribution PRs
   pass their normal required checks and land on the same batch. Record the
   branches as `batch` and `receiving` (the successor) in CONFIG, with
   `repository` and `target` as in the capacity fixture. Run
   `node scripts/boss-recovery-hosted-proof.mjs preflight CONFIG`.
2. Run the normal final batch Merge. During guarded repair, have the fixture
   worker return the failed assertion unchanged. Allow Boss to reproduce it on
   the combined tree and isolate it by omission. Keep the repair index, failed
   log, isolation decision, probe reports and the saved Boss batch record.
   After the rebuilt batch passes Verify and lands, export that batch record
   as the JSON file named by `batchRecord` in CONFIG.
3. Prepare the deferred issue for a replacement PR on the protected receiving
   batch. Leave the assertion failing on this first attempt. With the PR still
   open, keep its published head based on the receiving tip so the failing
   local revision matches the PR. Set numeric `replacementPr` and the path `failedReplacementReport`
   to the failed receiving-candidate verification summary. Save stdout from
   `node scripts/boss-recovery-hosted-proof.mjs held CONFIG` to the file
   named by `held` in CONFIG. This records the open GitHub PR and target
   alongside the failing check.
4. Fix the assertion on that replacement and run Merge again. Keep the
   receiving target stable throughout the checkpoint and rejoin. Wait for
   the original failed check and the normal contribution checks to pass, then
   allow the protected merge. Save the replacement Merge attempt's `result`
   object at `replacementResult`, its attempt ID in `replacementAttempt`,
   and the issue’s Coordination `evidence/<issue-id>` manifest value at
   `replacementManifest`. From the Factory runner with the retained
   evidence files, save stdout from
   `node scripts/boss-recovery-hosted-proof.mjs collect CONFIG`. It includes
   the triggering logs, repair history, PRs, required Actions job results,
   checked and landed trees, and the original check on the receiving target.
