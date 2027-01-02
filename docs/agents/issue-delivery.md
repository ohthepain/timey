# Issue pull request delivery

[Issue strategies](../adr/0009-issue-strategies.md) supersede the draft-only default
for explicitly started strategy work. Full Stop ends at a merge-ready PR; Full
Send adds a protected merge. The retained contribution/manifest protocol below
applies to legacy delivery operations, not the strategy path.

The default factory outcome is a **draft PR handoff for manual repair and merge**.
Integrate (`@integration`), Final review and Closed are planned as skipped where
no explicit take/skip decision exists. These skips end factory responsibility;
they never advance the report to Closed or record acceptance. Existing explicit
routes, PRs and running worker assignments retain their recorded meaning.

## After Work

When an automatic route finishes Work, Queue and the issue page show the
wait for admission. The Run scheduler checks pending handoffs even when no
tickets exist. After a temporary admission pause or wake, it checks the saved
Work attempt and ownership before continuing the same route. A deliberate
pause or a single-block run needs an explicit action to continue. Reading
the issue never starts a block.

## Shared PR delivery

For automatic Publish and Merge, Boss admits one group per repository and
destination branch across all runners. Work runs independently. When the
slot is free and the first eligible automatic issue is ready, Boss allows
up to 30 seconds to fill the PR in queue order. Selection starts at the
[branch limit](factory-ui.md#issue-relationships-and-pull-requests)
(default five) or at the deadline, even for one issue. Waiting frees Run capacity.

Morning cutoff pauses ordinary delivery. On a Boss batch target, an eligible
issue still gets the same 30-second fill window when the slot opens after cutoff.

The repository and destination share one deadline. Arrivals, polls, retries,
a change of leader and restarts keep it while the queue remains nonempty.
An empty queue cancels it. Issues queued exactly at the deadline remain
eligible. Later arrivals wait for the next group. Delivery history distinguishes
late arrivals, earlier queue barriers, the configured issue limit and the
transaction limit. Queued Run tickets require extra checks in the claim
transaction, so a group can reach that limit with fewer issues than configured.

A limit of one, mandatory solo publication (including individual
approval), existing PRs and resumed groups skip the wait.

When confirmed Work advances to automatic Publish, its Run request saves
the Work attempt, commit, tree, destination and owner. Boss can select that
issue while Publish still awaits Run capacity. Cancelling the request removes
its readiness. Boss checks eligibility at selection and again before publication.
Only the leader needs Run capacity to open the PR. Selected followers wait
for that PR and use its saved result when their own blocks run.

Pause or Stop applies to the selected issue. Before PR creation, Boss keeps
that issue's Work and assembles the remaining eligible contributions again.
Once creation is in flight, Factory keeps the selection until it can confirm
the result. After publication, every member must allow the shared PR to
advance. Resume each paused issue separately. Start stopped issues explicitly.
Factory can record the result of a write it already issued while the group waits.

Boss saves the selected commits, tested tree, PR head and destination revision
before requesting a shared merge. It requests a direct merge without bypass
and saves GitHub's request UUID for read-only polling. Queue enrollment still
requires a verified merge. A timeout, expired request or unchanged open PR
leaves the destination reserved. Inspect the original PR and the outstanding
write in Boss. A retry cannot discover a missing UUID.

A paused shared PR keeps its members and their separate playback decisions.
Boss fences the writer and checks the original PR's author, head, draft state,
auto-merge and queue enrollment before releasing the destination. Missing or
conflicting evidence keeps admission on hold. Resume joins behind existing
waiters. Factory repeats its checks against the current destination and
requires matching approval. Repair pushes require the expected remote head
and a descendant commit.

If Factory loses confirmation of a member’s blocked Publish result, it checks
the saved result against the original claim, attempt, Flow revision, paused
group and playback decisions. Confirmation releases the claim and keeps the
group paused. Resume from the lead issue when ready.

When Factory restarts after Publish, Boss checks the saved Play decision and
attempt before queuing Merge. The usual approvals and dependencies still apply.
A failed read leaves the decision pending for the next recovery pass.

If a shared assembly upload to S3 times out, Factory checks the stored size
and SHA-256 before sending the bundle again. It allows three attempts with
backoff and stops on denied access or corrupt content. In Queue, open **Why?**
on the paused group to see which checkpoint failed. Use **Open lead** and
resume that issue after restoring access. Resume retries a timed-out GitHub
branch lookup even when the lead has no linked PR number. A failed lookup
blocks publication until Factory can check for an existing PR.

If a follower loses confirmation while the shared PR is paused, the original
runner compares the uncertain copy with the saved blocked Publish result.
It can confirm that result only while the original claim and flow revision
still match. Confirmation leaves the follower blocked and preserves Pause
and Stop. It does not push a branch or create a PR.

If Publish fails after selection, resume the lead issue. Factory checks the
original group and admits a fresh Publish attempt for each follower whose
confirmed finish released its claim. Boss also checks for interrupted uploads
and stale ownership failures after restart. A stopped issue, changed Work or
another owner blocks the group. Review the named issue before retrying the
lead. Factory checks an existing PR against the saved assembly before recording
the result for every member.

Before each clean shared Publish merge, Boss records the starting commit and
tree, the incoming revision and the expected result tree. If storage fails
after Git advances the branch, Retry and restart can recognize the exact
ordered parents and tree or a verified fast-forward. Factory also accepts
the starting point, the selected lead Work or a saved assembly. The assembly
checkpoint replaces the merge record before upload.

A paused member can recover a blocked Publish result before a PR exists.
The saved and running workspaces and destinations must match exactly. An
absent PR destination on both sides is valid at this stage. Restoring a
completed publication still requires a saved destination.

For older interruptions without a saved merge step, Factory can recover a
clean lead branch after a store outage. The destination must match the
original Publish message and the blocked attempt’s update log. Every later
merge must follow the selected members in order. Factory recomputes each
merge tree from its parents before saving the recovered step. If no record
matches, preserve unrelated commits
on a separate branch and restore the selected Work before retrying Publish.

Boss records each selected Work commit and tree. Factory assembles the group
against the current destination. If a contribution conflicts with the assembled
head, Factory gives Codex up to three attempts in a detached worktree. Codex
can stage only the conflicted paths. Factory commits and checks the parents,
tree and ownership before advancing the assembly. Boss records unanswered
questions and repair evidence with the contribution. Factory skips failed
repairs and continues with later contributions. Only included issues receive
delivery credit.
Resolve a deferred issue's reported conflict before retrying Publish. Its
dependents still need the prerequisite delivery. The Factory GitHub App
publishes one PR from the leading issue's branch. Later arrivals and changes
to the limit leave the published membership intact.

In **Boss**, open **PR delivery history** to compare the selected issues with
the final members. Boss saves the limit and queue decision with the group.
It also checks open issues for completed Work on the same repository and
destination at selection and before Publish. These reads are separate from
the queue transaction. Boss saves the selection observations in the same
write that creates the group, even when the requesting issue cannot join.
If two runners compete, only the winning write supplies those observations.
Later polls and Publish leave missing selection evidence unknown.

An issue first seen before Publish counts as a later
completion only when its recorded Work time establishes that. Registration
after selection alone says nothing about when Work finished.

The report links PRs and issues and shows exclusions, later arrivals, and
assembly conflicts separately. Missing evidence stays unknown. Restart and
issue cleanup leave the archived group intact.

Boss checks each active delivery group every 15 seconds, even with no page
open. The Factory header flags five minutes without progress in Publish or
Merge. CI, repair and verification get 15 minutes because individual checks
and repair steps can take longer. These are observation thresholds only.
Inspect the PR and runner logs before retrying. Ownership and GitHub writes
stay under the usual delivery rules.

A new phase, assembly commit, candidate, changed check result or completed
verification step advances the clock. Heartbeats, scheduled polls and page
refreshes leave it unchanged. Pauses, review waits, quota cooldowns and
unavailable evidence suspend detection. After an explained wait the full
threshold applies again. PR delivery history shows the current reason and
last change. A stall runs from the start of unexplained inactivity until
progress resumes. Its record includes the issues waiting at detection and
their queue ages. Runners share one open incident per delivery group.

Keep repairs on that PR. After a pause, reacquire ownership and check the
current target before resuming. A changed candidate must meet the required
checks and review rules again. Confirmed delivery requires the selected commits
in the PR head and the expected parents and tree in the landed merge. If an
already merged PR has a different tree, Merge retains the observed revision
and outstanding proof but blocks shared confirmation until reconciliation. Each
issue retains its own evidence and verdicts. A shared receipt alone cannot
satisfy missing proof or authorize another member's closure.

Queue marks a waiting selection as provisional. After selection, the **Lead**
badge identifies the issue responsible for the PR. Focus or hover over a
number for the issue name. Open the linked PR or affected issue for approval,
conflict or verification details. **Resume** on the lead rechecks the saved
group, flow revision, ownership and Merge eligibility before admission.

For a shared PR, Merge runs selected named Node repair checks together before
the full local suite. Changes to delivery playback or Merge recovery also
select outage, Night Run, restart and deployment checks. Merge retains each
failure from that candidate for one repair and reruns the checks on the new
revision. Failed job lookups read the candidate's repair records in one Git
batch. Each result still carries its original plan and candidate identity.

Boss records the selected commits and expected tree with the merge request.
If Factory restarts before saving the shared receipt, the owning runner checks
the original GitHub PR and merge commit again on Boss checkpoints. An outage
or a mismatch leaves delivery unconfirmed. Inspect the original PR, its
destination, head, parents and tree before intervening. A verified receipt
allows a disconnected lead to replay its checks without a second merge.

When Boss saves a shared receipt, it automatically retries members
blocked at Merge by that lead's pause. It also retries a member whose Merge
timed out waiting for a database connection. Boss
checks the saved store failure, the member's attempt and the archived delivery
before replaying checks. The timeout alone cannot confirm delivery.
Boss also checks members whose first
Merge never started because Publish lost confirmation. The original runner
compares its pending result with the completed publication and the archived
member attempt. Only an exact match with the original claim permits finishing
that attempt. Factory archives the local copies after confirming the finish
and checks again on startup. The saved
group, PR, selected candidate and delivered merge must match. Each member
runs its own checks against the delivered tree before saving its receipt.
If Resume reported a missing shared receipt for that member and PR, Boss
can still look up the archived delivery. Saving the verified member receipt
marks all matching Resume errors fixed and keeps their history.
A failed check leaves those errors open and blocks only that member. Stops, other blockers and required
approvals still need separate action. Recovery never merges the PR again
or closes an issue.

After delivery, Queue counts confirmations for open members only. Closing
or archiving a member leaves the original delivery record intact. Once every
remaining member confirms Merge, the group leaves Queue. Each issue can wait
for independent review or closure without holding a restart.

Single-run, Sequential and Stacked Masters publish their own PR to the configured
destination. On every target, Merge waits for the Boss delivery slot and
the PR must pass the destination's required checks. A Stacked Master still
assembles its children on the stack branch first. Masters with a saved Boss
contribution or deferred batch continue through that batch delivery path.

When the first delivery request queues, Merge timing records one
`boss-delivery-slot-wait` interval across all polls. It ends as `granted` before
Merge resumes Run capacity, or as `stopped` if cancellation or restart interrupts
the wait. Immediate admission adds no delivery wait.

The Coordination store records the owner by repository, branch, issue, attempt
and runner. A Run checkpoint frees capacity while the same Merge keeps its
delivery slot. A review pause releases ownership and retains queue priority.
If a GitHub operation has an uncertain outcome, reconcile its original write
before another delivery can start. Elapsed time never transfers ownership.
The Factory header links to the saved incident history when ownership conflicts
or coordination cannot be confirmed. Check the recorded attempts and GitHub
outcome before resuming. A successful admission alone does not authorize writes.

## Legacy Boss batch delivery

Keep saved batch contributions, deferred work and batch issues on their
original routes. Reconcile outstanding PRs against the saved membership and
receipts before retiring a legacy branch. The previous Merge slot count
does not set the number of issues per PR.

For a legacy Boss batch contribution, Factory saves the protected batch branch
and its exact Work starting commit before creating the issue checkout. Merge
waits for the Boss slot and verifies the issue against the current batch tip
before its first push and PR. The contribution PR opens against the
integration branch. If required checks pass while GitHub still reports
`BLOCKED`, Merge keeps polling until GitHub clears the block or the existing
wait expires. A required review or a failed required check still interrupts
the wait. The final batch PR delivers the combined work to the
configured destination. The batch issue uses the same PR dropdown for each
contribution and for its own delivery PR once it exists.
When Close restores an earlier Work checkpoint on another runner, it uses
the restored checkout to read Git objects. It checks the contribution PR
against the source branch saved at Merge and records that branch in the
delivery evidence. The batch receipt identifies the integration branch and
the final delivery.

Boss creates the batch issue with the **Boss Batch** issue type and its Request,
Merge, and Close flow. To restore that flow on an existing batch, open
**Request**, set **Issue type** to **Boss Batch**, and select **Save changes**.
Open the batch issue to see **Included issues**. The section lists the complete
recorded membership with each issue's display number, title, and issue page link.
Boss saves each contribution's receipt requirements when the PR lands. The
final Merge seals the batch when it takes the delivery slot and freezes the
membership and its receipts. Before that, Boss waits for eligible Work and
Merge, including issues queued to start Work. An issue waiting for a Factory
restart or other prerequisite can resume in a successor. Morning cutoff
overrides the wait for unfinished issues. A drained batch can deliver a
single integrated issue.

Close lists the focused commands and shows any retained replay from an earlier
tree. A focused command is satisfied when a
matching passing result with retained evidence identifies the delivered
candidate or its recorded verification commit on the delivered tree.
When a Boss contribution's tree changes, Merge retains its Work command results
alongside the original Work proof. Each replay records its candidate, exit
result, available log, and repair attempt when applicable. Browser replays keep
the Work command's scenario selectors and shard and map that command to the
observed scenarios in the receipt. Close leaves checks outstanding when their
evidence is missing, failed, or bound to a different tree. Explicitly requested
hosted checks appear in the receipt and Close until their evidence is available.

For a sealed Boss batch, Merge fetches the current destination and prepares the
candidate from the batch's contributions before opening the final pull request.
When an older integration branch includes changes from another batch, Merge
replays the current batch's contributions from their recorded merge commits.
The replay uses a separate delivery branch based on the destination's history,
so the earlier batch keeps its own pull request. Each batch can deliver while
another awaits repair or is abandoned. Conflicts from replay stop the affected batch. Merge resolves conflicts
and runs the full local suite and compatibility checks on that candidate. A
protected batch repair goes through the same local gates before Factory pushes
its repair branch or opens its PR. Factory checks that the repair merge preserves
the verified tree and has exactly two parents in order, the previous batch head
and the prepared candidate. On Retry, Factory looks up the existing repair PR
and repeats those checks before adopting its merge as the refreshed batch head.
Factory can reuse a retained full local suite on the exact prepared commit or
its validated protected repair merge. The tree, destination branch and commit,
suite command, coverage, and local runner inputs must match. Coverage includes
the Boss startup and browser preflights and any affected PR repair replay.
Factory fingerprints the preflight manifests the verifier actually uses, including
the installed copies when the candidate lacks a manifest. The Chrome fingerprint
includes the executable's contents and tolerates the filesystem change timestamp
that macOS updates when Chrome launches. Factory verifies the completed summary
and the hashes of its logs and artifacts in the batch checkout. Older or
incomplete evidence triggers a fresh run.

On Retry, Factory also reuses completed Boss compatibility checks when the
candidate commit and tree, destination, and verification inputs match. Factory
checks the original summary, logs, and browser artifacts in the batch checkout
and links the original summary to the new attempt. A changed input or missing,
incomplete, or modified evidence triggers a fresh compatibility run.

Close keeps the PR’s changed filenames in `changedFiles`. Evidence attachments carry their own paths and digests.
Merge stores the original PR repair plan alongside each compatibility result that used one.
The result identifies the checked commit and tree, the source manifest, and the SHA-256
of the retained copy. Close follows that copy after the test checkout is removed.

The delivery receipt records the commit that actually ran the full suite.
Factory checks formatting, Fallow, focused proof, and compatibility for the
refreshed candidate under the existing Merge rules. These checks cover
commit-bound comparisons, replays, and delivery behavior beyond the full suite.
GitHub still requires the repair PR's contribution checks and the final PR's
Verify result on their own candidate heads. If the destination advances, Factory
fetches it and verifies the updated combination.

When GitHub confirms the final PR has already merged, Factory records the
confirmed merge and completes Merge without rerunning the local suite. Close
uses the retained suite and contribution evidence for that candidate. On recovery,
Factory can read hashed Merge timing from earlier attempts and restore the successful
focused checks and browser results. It binds them to the delivered tree and comparison
target. When the evidence came from the prepared parent of a protected repair merge,
the earlier attempt must also record publication of the final PR head. Recovered checks
retain the original attempt, command, and attachment hashes. Missing or invalid
files and checks that still need hosted proof remain outstanding. Close and
Retro show the browser replay revision, batch candidate, full-suite verification
commit, delivered revision, and CI identity. Child Close links batch-scoped
browser proof through the issue that owns the batch receipt. A passing replay
on a recorded batch revision can cover the delivered tree after Factory checks
the receipt, results, log, and attachments against their saved digests. Replay
results retain their scenario names, outcomes, and fixture environment. Earlier
replays stay with the repair round that produced them, including when a later
repair delivers. A missing or changed attachment leaves the browser proof
outstanding. Hosted proof has its own requirements.
The Boss posts a start message when Merge has the final PR and a finish message
when Factory records delivery. Each message links to the PR and the issues in
the batch at that point. Select **The Boss** on a message to open it in
Boss Chat. Select an issue sender to open the issue and its associated block, if present.

The Merge progress describes the observed slot owner or blocking operation,
when the contribution queued, and when its wait state last changed. Retrospective
timing keeps the wait and grant boundaries, observed handoffs, and unknown spans.
Repeated unchanged requests are summarized.

## Default draft PR handoff

Implement within the approved scope, attempt relevant checks once for each changed
candidate, retain their actual results, and preserve a committed candidate.
Failures, unavailable checks, incomplete behavior and conflicts with the remote
target do not block publication. Clean source, candidate identity, contribution
scope, approved-plan identity and durable operation recovery still apply. Internal
conflicts combining contributions retain the checkout for explicit reconciliation.

A draft handoff progress commit may retain a failed audit. Record the failed hook
or saved-base checkpoint before using a hook-free progress commit for that partial
candidate. This exception applies only to the draft handoff route; it never turns
a failing audit into a pass or changes the audit rules.

1. `assemble` retains each completed assignment on the issue branch with its real
   check outcome. An assignment can be handed off with implementation incomplete.
2. `handoff ISSUE_ID` prepares the report from the approved plan, contribution
   findings, check results and human obligations. Progress performs this operation
   directly without a semantic completion-review or repair loop. Unstarted, failed
   or blocked tasks are disclosed as remaining work; active workers and unretained
   completed contributions still block publication. Custom and earlier stages
   retain their gates. Reuse unchanged check attempts, including failures.
3. After exact publication approval, `open` creates the issue's one draft PR. Its
   description discloses check results, incomplete work and unverified obligations.
   A moving target does not require a rebase or new verification to open this PR.
4. Save `handed-off` delivery state and finish Progress. Keep the issue report open
   at its current state, visibly handed off for manual repair and merge. Automatic
   repair, rebase, CI maintenance, merge, final review and closure stop here.
   Further work needs an explicit revision request.

## Explicit verified delivery route

An explicit decision to take integration, final review or closure retains the
verified delivery workflow below. Older delivery records retain their original
meaning. These verification and merge gates are separate from default handoff.

Use the shared server operations in `scripts/issue-delivery.mjs` through either
`factory issue-delivery OPERATION ISSUE_ID [INPUT.json]` or the issue UI. Inspection
reads saved state only. Mutations are explicit coordinator operations under the
selected issue's authority; worker completion grants no publication permission.

## Configure delivery and migrate an existing project

Stop older writers before upgrading. Start Factory normally for each project.
Cold starts and replacement servers run pending migrations at the Git root
before accepting work. A second live server for the same project must wait
until the first exits. Preview skips migration and can run alongside it.

Factory fills missing GitHub connection fields in `.issues/git-settings.json`
from `.issues/issue-delivery-config.json`. It keeps explicit values and imports
the old target and decision only if neither current settings nor a project
branch exists. An existing PR keeps its saved destination even if the imported
target differs. The original survives as `issue-delivery-config.json.retired`.
A failed replacement can roll back to the previous Project Settings reader
using the migrated connection. Leave both current settings and backup in place.

If migration fails, Factory stops before accepting work. The server log names
the failed step and file. Preserve both files before correcting invalid input.
For a failed settings write, check free space and write access to `.issues`.
Leave the original and its backup in place so Factory can retry the write.
If an unrelated retired file exists, move it to a separate safe name after
reviewing both copies. Restart normally. An interrupted migration can resume
with its original hard link intact. Avoid editing either hard link in place.

Check **Project Settings → GitHub**. The repository must match the checkout's
Git remote. New connections use `origin`. Saving a changed **Default PR target**
also updates the project branch in the root `folder.md`. An explicit root branch
takes precedence over the saved GitHub target. If neither exists, choose a
branch before starting delivery. The shared queue uses its own dedicated branch.

Ordinary issues inherit folder overrides and retain explicit starting points,
destinations and linked PRs. Boss repairs pin the project branch at creation.
Boss checks that protected destination again before Merge.

## Recover a PR on the wrong base

For #418 with PR #485 and #408 with PR #482, check each repair separately.

1. Confirm the original source attempt is still current, the running Factory owns
   the recovery, and the project branch is `number_2`. A superseded blocker,
   including the reported changed source on #418, requires recovery from the
   current source attempt. Changing a PR base cannot clear that failure.
2. Compare the linked PR number, repository, head and current GitHub base with
   the saved Destination. Inspect the diff against the intended branch. If both
   still say `dev`, obtain explicit approval before a person changes the GitHub
   base to `number_2`. Factory does not retarget the PR.
3. Refresh the issue and check the proposed branch. Select **Accept GitHub base**
   in **Destination** only for the same open PR and the intended branch. This
   invalidates prior publication and Merge attempts. It grants no merge approval.
4. Update the issue branch against the new base, inspect the diff again and rerun
   focused checks. Run **Publish** for the same PR, then **Merge** to obtain
   current required checks and any required review for the exact candidate.
   Stop on a changed source, failed check, stale head or missing review.

For an explicitly selected verified delivery, the operation sequence is:

1. `assemble`: input `actionId`, `expectedCandidate` and independently reviewed
   `review: {path,sha256}`. Merge the exact completed contribution into the stable
   issue branch in a separate checkout, run independent combined checks against
   the immutable original base, retain evidence, then record `assembled`. Existing
   policies remain intact. A conflict preserves the checkout and lock for explicit
   reconciliation. Never reset, stash or remove an unknown lock to force progress.
2. `ready`: input `manifest` with `plan` hash, `candidate`, complete contributing
   `actions`, `verification` summary paths, `review` evidence and `criteria`.
   Each criterion names the exact corresponding nonempty approved-plan line and
   supplies hashed evidence. Verify, saved-base step and staged summaries must
   cover the exact aggregate tree. Use `additionalVerification: {BASE: [summary paths]}` for each differing immutable contribution base. Unfinished issue actions and custom stages
   block readiness. The reviewer must judge semantic completeness; a JSON shape
   alone cannot establish that the plan has been implemented.
3. `open`: publish only the issue ref at the expected candidate, then discover or
   create its one PR. Intent is retained before each effect. The canonical PR
   identity and operation fingerprint survive restarts. Closed PRs and mismatched
   identity block speculative replacements. `reconcile` discovers uncertain
   effects; an ambiguous result or missing result after uncertainty blocks retries.
4. `refresh` and `merge`: fetch current provider observations. Checks must come
   from trusted provider policy and cover the tested candidate/target/tree.
   Conflicts, unresolved reviews, unknown policy, failed/pending/missing checks,
   stale local evidence and changed refs block merge. Any human-first contributor
   requires human approval of the entire aggregate tuple. UI confirmations are
   expiring and single-use. CLI approvals name `actor: "human"`, operation
   `merge-issue-pr`, `issueId`, and the SHA-256 fingerprint of the full delivery
   request. Preserve the actual person's decision; never synthesize it in chat.
5. `verify`: after confirmed merge recovery, fetch and establish target inclusion
   and merged tree, then independently check the merged revision against the
   immutable original base. Failures remain `merged-unverified`. A successful
   integration receipt permits later guarded delivery bookkeeping and final review.
   It supplies no human judgment, acceptance or closure.

The GitHub production adapter currently fails closed for merge: its merge API has
no expected-target condition. Configuration cannot override this capability.
[ADR 0004](../adr/0004-issue-pr-delivery.md) records the official API evidence.
Deterministic fixtures exercise conditional merging without live provider effects.

New direct target delivery assertions are rejected. Read historical records with
their original limitations; do not manufacture PRs for older results. An assembled
implementation dependency requires `start: {issueId,revision,approval:{path,sha256}}`
and an actual human receipt with operation `start-assembled-work` for that exact
issue/revision, unless the narrowly scoped approved-plan repair path below applies. Workers start from that recorded revision; their original base is
never replaced by a later target. Cross-issue consumption is blocked. Grouped
candidates require separately authorized and reviewed allocations before assembly;
copying the whole candidate into multiple issue PRs is rejected.

State is retained in `.issues/issue-deliveries/ISSUE_ID/`, with immutable intent,
result, assembly, completion, observation and integration files and an atomically
replaced current index. Missing/tampered proof blocks with the relevant path.
Both front doors share these operations. Native evaluation/launch remain separate
manual operations and single-issue lifecycle Progress retains its scope boundary.

## Missing settings and stopped checks

The issue coordinator applies an explicit saved target-branch answer before
assembly when project delivery settings are absent. It uses the actual GitHub
origin identity and a matching human answer receipt, retains the receipt hash in
the settings, and never replaces existing settings or infers a target from the
checked-out branch. Older single-question `dev`/`main` answers are recognized only
for that exact repository and issue. Otherwise it asks a concrete target question
in the issue; answering saves the setting and continues the existing operation.

A failed assembly stops with the actual failure and an explicit retry action,
without asking a model to review the same failure again. Retry rejects stale or
duplicate clicks and rechecks current authority. Assembly retains the merged HEAD
before checking it; an unchanged retry checks that HEAD without invoking merge
again. Interrupted older assemblies are recoverable only from the exact worker
commit or exact two-parent merge including the saved base. Changed or dirty source
and conflicts require reconciliation; retries never discard changes or unknown
locks. An actual failed check remains failed. Repair it separately, then retry;
a changed source result must go through normal review rather than being silently
accepted as the old candidate. This mechanism neither publishes nor merges a PR,
and does not repeat historical target integrations.

### Verification handoff

A saved same-issue `verify` or read-only `review` task with `merge: none` may automatically bind to the
exact retained issue candidate under its current approved plan. The ledger owns
this metadata update and revalidates plan approval, contribution receipts, clean
branch identity, dependency membership and ancestry before reservation. It records
a `verification-only` purpose with the actual plan receipt; it never fabricates a
human `start-assembled-work` approval. Other implementation requires that separate
exact human approval; the approved-plan completion-repair path below instead
uses its actual existing plan receipt and exact validated candidate. A verification or review task cannot borrow this handoff to write or
deliver code, consume another issue's assembly, or silently use a newer candidate.

Lifecycle Continue performs this handoff before any replan, then starts the saved
verification assignment. The assignment retains its original comparison bases;
its starting candidate is not a replacement comparison base. Failed launch
eligibility is shown as the concrete blocker instead of “Review finished.” Changes
to the saved issue checkout are relevant retry inputs; unrelated queue changes
remain irrelevant. Binding creates no worker/chat/worktree and performs no merge.

### Coordinator completion review for verified delivery

Lifecycle Progress prepares completion records itself after the selected issue's
work has been reconciled. An assembled candidate is eligible from the mapped
Implement role as well as Verify, Commit and final review; delivery does not
require advancing the issue first or already merging that candidate into the
target. The UI and server completion validation share this stage policy. This
review does not advance a stage, skip a custom stage, approve publication, enable
provider merging or record post-merge verification. Earlier clarification,
investigation, prototype and current custom stages keep their own gates.
The UI never asks the person to create or upload a
manifest. A read-only coordinator review matches every nonempty approved-plan item
to actual source and supporting project files. The server supplies candidate and
contribution identities, hashes the reviewed files, and passes the resulting
record through the existing `ready` operation. Missing/failed evidence, wrong
bases or trees, unfinished actions and changed scope still block readiness.
Passing tests alone does not establish that the approved feature is complete.

The review is issue-scoped and serializes with existing result recording. A
changed report, plan, contribution or proof cannot silently reuse its approval.
An incomplete review asks only a specific real decision, permission or human
observation; an ordinary technical gap is reported as unfinished work, without an
answer box requesting a file or routine technical bookkeeping. A technical gap
hands its retained findings to one bounded repair-selection attempt under the
approved plan, ahead of another completion review. Saved stops from older servers
expose Continue for that same recovery. The recovery is remembered for the relevant
inputs so unchanged failures cannot create an endless planning loop. Repair
recommendations are saved and dispatched before Commit, preserving the issue
candidate, original bases and completed contributions. Scope decisions still stop
for an actual answer; readiness, publication and merge guards are unchanged.

Opening a PR publishes the issue branch. Existing lifecycle plan consent does not
grant pushes ([operating policy](operating.md#local-ui-transport)). Once readiness
is established, the UI shows the exact repository, issue branch, target and commit
for publication approval. It retains that actual approval and rejects a changed
tuple before publication. The shared durable PR intents still recover partial
publication without duplicate PRs. After opening a verified-delivery PR, the PR link and existing
check/merge controls are shown; no automatic acceptance or closure is inferred.
Manual CLI `ready` input remains supported for compatibility, using the same
validation, but is not a user-facing upload workflow.
A failed publication retry reuses the exact retained human approval when its tuple
and evidence are unchanged; it does not ask for the same permission again. The
provider discovery and immutable intents still determine whether an existing PR
must be reconnected instead of created.

Completion findings can include one bounded repair linked to numbered approved
plan items. The coordinator saves it directly as an implementation recommendation
with the completion-review ID, exact issue candidate and contribution dependencies.
The start is backed by the existing human plan receipt, never a fabricated
approval of a new revision. Launch rechecks that branch, plan, contribution proofs
and integration policy. A human-first contribution keeps human-first policy.
Normal scope and human guards still run before dispatch. Passing completion and
an unanswered decision cannot also dispatch a repair. Older unstructured findings
retain the single bounded recovery path; new reviews return the task themselves.

### Retained supplemental evidence

Workers declare supplemental reports and raw browser/provider logs as `artifacts`
with absolute paths and SHA-256 hashes. After independent candidate checks, the
coordinator copies these regular files into its content-addressed evidence store
and binds the index to the action, issue scope, original base and worker candidate.
An independent coordinator review can also retain its checked supporting files.
The assembly review carries this index forward. Staging establishes retained bytes,
not a passing test or semantic completion.

Completion review keeps verifier summaries in `verification` and supplemental
files in `supportingArtifacts` or the relevant criterion. The compiler maps only
previously declared artifacts to durable project files. Older mixed lists are
separated mechanically when the contribution has a retained artifact declaration;
unknown external paths fail with their specific path. Legacy prose remains readable
but grants no permission to import arbitrary files. Missing or altered retained
files, symlinks, changed contribution identity and failed or mismatched verifier
proof still block readiness. Publication and acceptance remain separate decisions.

### Recover an independently updated PR

When the issue checkout lacks the PR head or the histories diverge, Merge
fetches the issue branch and checks the same PR again. If both merges have
the same tree and the same two parents in order, with the fetched destination
second, Merge can move the clean local branch to the PR head. The branch
reflog retains the previous commit. If the PR head changes at the final
push check, Merge applies the same comparison before writing to the branch.
For an equivalent merge, it skips the push, repeats candidate verification
and GitHub checks, and requests any required approval for the new head.

If the fetch fails or the PR moves, check branch access and retry Merge.
If the histories differ, compare both branches and reconcile the changes
before retrying the same PR.

### Shared PR verification and timing

For ordinary shared PRs, including a pushed repair, Merge starts the Boss
startup check, browser scenarios and outstanding member commands while
GitHub checks the published head. The local worker pool also runs focused
and compatibility checks. Factory credits the two smoke scenarios only for
a successful matching Factory browser smoke job and verification step.
A fixture, selector set or CI partition change requires separate evidence.

Before merging, Factory checks the commit, tree, destination, local logs,
browser results, affected preflight and GitHub coverage receipt. A complete
plan replaces the second suite run. Missing or changed proof falls back to
verification. Protected batch and stack verification keep their own gates.

Measure the 30-second goal from the required GitHub test passing to GitHub
recording the merge. PRs #669 and #671 supply repaired and ordinary timing
fixtures. Factory stages evidence during verification, releases the Boss
turn before reporting the result, and drains staged uploads before confirming
the attempt. A slow upload must not reserve the next merge turn.

### Focused browser evidence

Merge fetches the destination and resolves any conflicts before it pushes a
combined candidate. When the issue or newly fetched destination changes the
registered Factory files, Merge runs the matching checks from
`.github/pr-repair-tests/` before pushing. The workspace retirement checks
include both standalone sidebar labels and the Interface State sequence. The
issue header check runs after storage recovery. The preflight report records
the Work head, tested commit and tree, destination commit, exact commands, and
logs. A failure goes to Merge repair before the combined candidate starts
GitHub CI. GitHub still checks the exact candidate before protected merge.

Work records passing focused commands as argument arrays. Publish pushes the
committed issue branch and creates or updates the PR. Merge runs the declared
Flow browser scenarios before pushing an updated head. If Work declares either
folder capture or folder grouping, Merge runs both and credits the scenarios
that ran. After a repair, Merge carries applicable focused commands, including timing checks,
through each target refresh. Each replay identifies the exact commit and tree,
command, exit status, environment, retained log, and originating repair turn.

For a clean, unchanged repair, Merge can rerun a browser command whose process
passed when the running parser missed named cases. It reads the committed
candidate parser in a fresh process, checks the original log, and requires the
same scenario order on replay. A required CI failure can also recover when a
fresh GitHub readiness observation confirms the failed jobs passed on the same
PR, head and target. The repair record retains both observations. Merge fetches
the target and checks the checkout again before resuming its remaining gates.
If that fetch brings in conflicting changes, Merge records the paths and
starts repair on the same resume. A changed candidate still needs fresh
approval under the human-first policy.

The delivery receipt preserves the original Work artifact under its original
commit and tree. The receipt and Close show each focused check as passed,
failed, or missing on the delivered commit and tree. Earlier proof remains linked to the revisions
it tested. If matching proof is unavailable, the receipt and Close name the
outstanding requirements. They also list outstanding
hosted scenarios recorded by Work or through group live-proof requirements.
Local fixture results and GitHub's required checks do not resolve those
hosted scenarios. The issue's Artifact store retains the referenced files
through the Flow evidence manifest.

Retro includes historical group proof even when a later Merge or Close
succeeds. It retains the proof turn, candidate tree, child verdicts, and
available command logs. For older Merge attempts, Retro matches the saved
response hash to a unique turn and reads the tree from the candidate commit.

## Stacked Master delivery

Select **Stacked Master** when creating a bug or feature Master. The checkbox
starts clear. Add the Master to a Work All Night plan, or run its Work block
directly. Work All Night uses the saved group membership.

Add a **Depends on** annotation to the dependent issue and enter the issue
number (with or without #) or full ID of the prerequisite. To use new Factory
functionality, check **Require Factory restart after merge**. Keep these issues
in separate deliveries. Work waits for the contribution on the destination
and a clean Factory startup revision containing the delivery commit. An unknown
revision or a restart on older code leaves Work blocked.

For a direct merge without a Factory receipt, Factory looks for the saved
standalone Work commit in the destination history and checks that its changes
remain. Later insertions can coexist with those changes. Archiving the issue
does not prove delivery. If Factory cannot verify the changes, check the
destination and any required restart yourself. To release the wait after
verification, open **Annotations** on the dependent issue and select **Clear**
on the matching **Depends on** entry. This removes the requirement.

In Night Run, put the prerequisite first. When the dependency needs a restart,
the run waits at that issue. A verified **Restart server** or **Auto-restart**
resumes the saved order and rechecks eligibility. Stop the run to cancel the
wait. Other runs can continue. Enable Auto-restart for Boss merges and update
the installed checkout as described in [Factory UI](factory-ui.md). The checkbox
does not change installation settings or grant merge approval.

Refer to the child directly even when it belongs to a
Master. Factory also reads full issue IDs under `## Blocked by` in existing reports.
A dependency cycle blocks its affected work before dispatch. Work for independent children starts in separate checkouts. Factory
starts a dependent child at a stack commit containing its prerequisite's merged
PR. A child with a saved standalone checkout cannot start in the stack.
Factory detaches it and any children that depend on it, records the reason, and
continues with eligible children. The standalone checkout and its saved work
remain available from the child issue. Each child Work must leave a clean
commit and report the focused commands that checked it. Factory prepares each PR
against the current stack and reruns those commands serially before landing it.
When Factory updates an existing child PR, it checks that its base still matches
the stack branch recorded for that publication.
Focused browser commands use the
scenario registry from the commit being checked. The final target uses the
configured Merge policy and GitHub protection.

An outside issue with a typed dependency waits until the prerequisite's
contribution is present on its own destination branch. A Master can deliver an
attached child's verified contribution before human acceptance. Factory checks
the current destination tree for that contribution, so a later revert removes
eligibility. When a Master detaches a child, the child can satisfy the dependency
by delivering independently or as part of a subsequent Master.

In Night Run, a child whose Work has stopped and needs human input is detached
with its dependents. Factory preserves the saved request and checkout on the
child and continues with eligible work. Night Run retries temporary connection
failures during focused and assembled checks on the same clean commit up to
three times, with delays. Work whose status is uncertain still pauses the run
for reconciliation.

For Work that requires a newer running Factory, add `## Requires Factory protocol`
with the required integer on the next line. Factory checks that requirement
against the protocol loaded in the running process. Work can still test a newer
Factory in an isolated instance from its issue checkout. Factory does not switch
the executing process during assembly.

The Master Work attempt retains the stack branch, child outcomes and review
links, focused check evidence, and full-suite revisions. If Work stops before
the first integration, Retry reuses the original stack and completed child
commits when the delivery target, local stack and remote stack still agree at
the saved base. Factory checks each saved checkout and reruns focused checks
before merging its child PR.
Retry can resume a partially integrated stack when the local and remote stack
match and each recorded integration matches the current history and saved
focused proof. Valid completed child Work is reused.

After all attached children have been integrated,
Retry can also reuse their evidence while running the full suite on a clean,
committed repair above the retained remote stack. Factory checks the report
checksum, membership, remote stack and target before running verification.
Children detached before integration stay in the saved report and are excluded
from the membership check on Retry.
If the delivery target advances after all children are integrated, merge the
current target into the clean saved stack, commit any conflict resolution, and
retry Work. Factory checks that the local stack still contains the retained
remote stack and the current target. It preserves the original base and runs
the full suite against the new target. Other changes require reconciliation.
A focused verification outage preserves the child, its dependents and completed
integrations. Factory retries temporary verification failures up to three times
on the same revision and base. A Fallow worktree setup error records the base,
temporary directory and Git metadata access, visible locks and free space.
Factory leaves existing locks and worktrees alone.

For a failed assembled check, Boss and Stacked Master require matching evidence
before blaming a contribution. Factory repeats the original failure, compares
all eligible removals with their dependents, restores the original failure and
repeats the only passing removal. A missing result, a different failure or
multiple passing removals leaves membership unchanged. The decision records the
tested revisions before membership changes. Run
`pnpm run test:factory:boss-attribution` and
`pnpm run test:factory:stack-attribution` for the disposable Git cases. Detached reports
stay open and keep their dependency annotations and any retained Work. If the
assembled suite fails, Factory attempts repair in a separate checkout and tests
any changed candidate. Each declared evidence file can be up to 25 MB. Keep
full recordings in the repair checkout and declare a compact evidence file when
an archive exceeds the limit. Factory can test reversions of a contribution and its
dependents. Each trial has its own checkout so a conflicting reversion leaves
the next trial available. A passing reversion is required before Factory
removes their changes and detaches the reports. Merge uses its automatic repair
loop for target conflicts and failed checks. When the candidate or destination
changes, Factory checks that the branch contains the verified stack and reruns
the full suite against the new destination before pushing. The updated PR must
still satisfy GitHub protection. A check that Factory cannot repair pauses
delivery for reconciliation. When an assembled stack
cannot pass, Factory opens a draft PR for inspection and retains the failed suite
evidence.
