# Explicit issue flows

[ADR 0025](0025-integrate-native-coding-agents.md) extends ordinary model-driven
blocks to native Claude Code and Gemini CLI sessions. The named Sol reviewer
retains its Codex behavior.

The `number_2` design makes each operation a visible block. The graph is the
planned route. A person can run one block or use Start and Resume to run the route.
This addresses the strategy runner's coupling of work, target synchronization,
verification, publication, and readiness.

Flow is the Factory workspace. The Classic browser route, role-by-role lifecycle,
and execution snapshot import are retired. This decision supersedes ADR 0009’s
bundled browser execution. Existing records, human-input obligations, protected merge checks,
and explicit acceptance retain their meaning. Reading or refreshing an issue
starts no work.

Each issue has one JSON flow under `.issues/flows/ISSUE_ID/flow.json`. The flow stores blocks, dependencies, lanes, comments and attempts. Request owns
Your words and the agent's clarified fields. It is the required first block.
The issue flow stores the settings for Starting point and Destination.
Older records preserve their settings from the former Target block.
A starting point records the full Git ref, display name and exact base commit.
New issues select the configured delivery branch. When Work creates its first
checkout, Factory fetches the selected remote branch or reads the selected local
branch tip and records that commit as the workspace base. If the remote fetch
fails, Work reports the error before creating the checkout. Factory names new
numbered issue branches `codex/<number>-<title-slug>`. Each store reserves
the name with an exclusive file in the common Git directory under
`factory-issue-branches`. The file records the internal issue ID and workspace
suffix. If initial checkout stops before Git creates the branch, Factory looks
up the reservation by those two fields on retry, even after a restart or title
change. It reuses the name only if it remains available and differs from the
delivery target. Factory skips existing local and remote-tracking branches and adds
`-2`, `-3` and so on for collisions. Later runs reuse the saved checkout and
branch even after title changes, including branches with older names.
Destination follows the
starting branch on the configured remote until explicitly pinned. An existing
PR establishes the locked Destination. External base changes require explicit
acceptance before Publish or Merge. For an idle, unpublished issue, choose a new
**Starting branch** to move its existing worktree. Timey saves local edits in a
commit and prepares the issue commits on the selected branch before switching
the worktree. If the replay conflicts, the original checkout retains the saved
work. Request stays current and prior runs remain in history. An explicitly
chosen Destination remains selected.

[Shared PR delivery](../agents/issue-delivery.md#shared-pr-delivery) groups
eligible issues at Publish. Each keeps its own Work checkout and proof.
For a [legacy Boss batch contribution](../agents/issue-delivery.md#legacy-boss-batch-delivery), Factory saves
the batch's Work starting commit before creating the checkout. The Starting
point shows that commit and its batch branch. Merge refreshes the contribution
against the current batch before publishing its PR.

Update Branch fetches the upstream of Starting point and
keeps the checkout's original base. The **Starting branch ahead** menu can run **Update
Branch** immediately with a progress indicator, or add an **Update Branch**
block that must succeed before **Work** can run. While the route is running, **Work**
starts when the update succeeds. The immediate action leaves
the flow graph intact. A suggested starting branch update also precedes Work and
becomes its prerequisite when run. The route's
existing update before **Publish PR** stays in place.
Folder rows in the flow sidebar provide a direct issue capture action; captured
issues save the selected folder in their flow at creation.

A block type's Markdown defines its system prompt and its Details and Artifacts
tables. Details declares the block's inputs; Artifacts declares its outputs. The
inspector renders inputs first, then read-only outputs from the latest run, and a
collapsed System prompt section. Each input switches between Manual and Source.
Source defaults to the unique upstream output named by the Details source; when
there is no unique match, the person chooses a source or switches to Manual.
Saved links use the producer's block ID. Request fields supply request facts
and wording. `Starting point.branch` and `Destination.delivery` read Git settings
from the issue flow.

Optional Type and Options columns shape the controls. Supported input types are
`text`, `long text`, `number`, `boolean`, `choice`, `filename`, and `url`; missing
types default to `text`. Choice options are a JSON array in the Options cell.
Filename inputs select a regular file inside the issue repository and save its
relative path. URL values use URL controls and valid HTTP(S) outputs are links.
Artifacts retain their `value` or `file` kind; file artifacts remain file outputs.
Earlier output values stay in attempt history. The block prompt determines
whether missing data or proof should fail the task.

Opening the block editor, starting the block or clicking its wand checks the
selected definition's checksum. A detected edit invalidates every instance of
that definition and the connected successors of each instance. A saved prompt, input, or routing edit
likewise invalidates the edited block and its connected successors. These actions
request a stop for active work in affected flows. An invalidated attempt remains
in history with the definition and resolved Details it actually used. Results
returned after invalidation remain historical. Details resolve again when the
editor opens, a block starts or a relevant edit is saved.

An idle model-driven block can override the issue model in Details. This changes
only the next attempt and pauses autoplay without invalidating prior results.
Use issue default resolves through the frozen issue execution snapshot after
work has started. Each attempt retains its actual model. Running or uncertain
work must stop or reconcile before a model change. Request offers enabled Codex
models and defaults to the native Codex configuration. Fixed native helpers show
their required model read-only; command blocks identify conditional AI repair
separately. Cross-provider changes require confirmation, a fresh conversation,
and a retained handoff. See the [block model design](../plans/block-models-and-blocking-errors.md).

The issue page shows a red blocker banner for unresolved retained failures, including
admission failures before an attempt exists. It survives reload and block
navigation. Successful retry resolves that step's errors, revealing any older
unresolved blocker elsewhere. Permitted skip or removal resolves its blockers;
history remains. Browsing availability and ordinary form validation do not
replace the retained error. Fixing a cause starts no automatic retry.

Save Your words, the issue type, and optional expected behavior and observable
check in Request. Saving or clicking the Request wand reruns clarification.
Request preserves an explicit type within the master's work type constraints.
An active Investigate annotation requires the Investigation type. When the
reporter leaves the type open, classification follows the requested outcome.
Review the expected behavior and requested proof before starting Work.
The preview identifies unconfirmed observations, diagnostic questions for Work,
and open questions that may warrant Investigation. Work receives the original
wording and these fields with the goal, proof, known facts, and constraints.
If the type changes, the controller
applies the new type's default flow. Rebuilding preserves the progress of retained blocks
and keeps displaced blocks in history.

Saving changed Request inputs invalidates Request and every later block across
all lanes before clarification runs, even if the derived goal and requested
proof match. Earlier attempts and evidence remain in history. The edit keeps
the issue checkout, local edits, commits, and any linked open PR. Merged issues
remain read-only under [ADR 0020](0020-freeze-merged-issues.md).

For code delivery, run Work again against the revised Request. Work starts from
the existing checkout and removes changes the revised request no longer calls
for. Publish PR and Merge require completed upstream Work for the revised
request, including when started manually. Work's focused checks and Merge's
checks on the current candidate still apply.

The [user-editable flow design](../plans/user-editable-flows.md) records how
Markdown defaults, one-time flow building, manual updates, and export work.

Revision checks reject conflicting edits. Retrying appends an attempt. Interrupted
ownership remains uncertain until the original provider thread is reconciled.
The flow survives workspace deletion.

An active block card shows time on the current attempt, followed by time
on the current command or step. The second timer resets when that label changes.
Codex-backed blocks show the latest readable Codex message as live feedback.
Shell commands and their output are available under **Commands** in the issue
conversation. Finished, failed, stopped, and disconnected
cards show the latest attempt's duration. A retry starts its timer at zero.
Time waiting for human input is excluded. If a runner disappears, its last saved activity marks the end of
the attempt for timing.

The controller owns flow writes. The executor owns one bounded block.
Before creating a PR, Publish compares the committed candidate with the current
GitHub destination. When there are no source changes to publish, it stops before
pushing and offers the existing close dialog with Cannot Reproduce selected.
The person can confirm closure or keep the issue open for more work. This does
not imply acceptance or automatically close an issue. Existing PR updates retain
their normal publication behavior. If the current destination commit is not
available locally, Update Branch is required before comparison.

Work receives the current implementation task on every invocation, including Retry.
An earlier instruction to capture an idle issue is satisfied by creation;
Work implements the underlying change and checks its implementation acceptance
criteria while preserving product constraints and human decision boundaries.
Historical wording and clarified fields remain available unchanged.
Running Work authorizes in-scope implementation. The executor supplies this
authority on new and resumed sessions even when older reports carry generic
design or implementation sign-off. Specific reserved decisions, operation
checkpoints and native permissions still govern affected work.
Work reconciles a missing checkout against the saved issue branch. If the branch
still contains the saved base and Git has no worktree registered for it, Work can
reattach it at the saved path. A checked-out branch, stale worktree registration,
or branch-name collision with unconfirmed ownership stops Work and identifies
the path or branch and the recovery action. A failed checkout reservation alone
does not establish branch ownership.
Work formats issue changes and checks Fallow before running focused tests. It
selects relevant tests from the changed behavior and Requested Proof, and adds a
focused test when existing tests cannot demonstrate the behavior. A failure that
also reproduces on the recorded destination revision is reported in the response
and can leave Work complete. Factory rechecks formatting and Fallow after the
response. It sends failures to the existing Work conversation and stops after
three unsuccessful repair turns. Verify independently checks the full candidate.

The executor returns
results and evidence. The observer reads Git and PR facts independently of model
turns. Local Git queries have short timeouts. PR reads run separately and retain
freshness and failures. An externally merged PR is an observation, not acceptance.
Factory suggests Update Branch when the cached upstream of Starting point
contains commits missing from the issue branch. Start and Resume run that
prerequisite before Work in ordinary playback. For Work blocked by a Factory
defect, the issue list and Flow header distinguish a pending repair, a required
restart, and a stale issue branch. When they show **Branch update required**,
Resume and Retry direct the operator to choose **Update Branch**, then **Retry**
on Work. The original attempt retains its diagnostic and evidence.

If a local merge is pending after Work,
Resume inserts Update Branch immediately before the pending Publish PR or
Merge block. The update takes that block’s lane and prerequisites. Only that
block changes its dependencies to wait for the update. Completed blocks keep
their history and evidence. The update fetches the starting branch and retains
its own result.

The center column shows playback results and closure errors in a Results section
directly below the issue banner, hidden when empty. Playback status remains visible
in the banner independently of those results.
The issue timeline groups notes and results from its blocks. Model blocks use
their own Codex conversations so each receives its declared inputs independently.
Explicit continuation can reuse a block conversation with the same inputs and
definition. Before the checkout exists, the timeline uses its project fallback. Classic and flow writers cannot own the same issue concurrently.
Without an explicit insertion point, added blocks go before Publish PR. An
unattempted Publish PR waits for every preceding lane. When Flow retires a legacy
Verify block, its successors inherit its dependencies. Flow keeps the retired
block's attempts and comments in history.

Parallel graph lanes describe independent branches. The owning Arena or Swarm
skill can coordinate isolated parallel workers inside its block; ordinary blocks
serialize through the one conversation.

Installed skills are discovered explicitly through the existing Codex transport.
A continuation reuses a conversation only while its skill and inputs match. Missing skills stop that
block without substituting another method. Skill instructions do not authorize
later verification, publication, merge, closure, or cleanup blocks.

The standard delivery flow verifies the updated candidate at delivery.
Merge reuses passing evidence when the issue commit, destination revision,
verification inputs and retained evidence match. Work and Merge own testing and
can repair failures. Flow retires legacy standalone Verify blocks when reading
saved flows and omits them from older flow definitions. A change to Goal or
Requested proof invalidates related flow results. Publish PR prepares and
rechecks an exact preview before writing to GitHub. New PR descriptions include
Requested proof when present. Repeat publication updates the title and commit as
needed and preserves the original PR description. After acquiring a delivery slot, ordinary Publish PR merges the current
destination into the clean issue branch. It uses Update Branch’s guarded resolver
for conflicts and pauses for ambiguous decisions. Retry can finish a matching
Publish merge, preserving staged resolutions. It leaves unrelated merges and
edits alone. Publish rechecks the destination after each merge and before GitHub
writes. A changed commit requires fresh manual confirmation. Publication checks
run against the resulting candidate. Merge still owns full verification.
When Merge repair stops after a verification failure, the block summary retains
the failed test or check names and the repair's reason for stopping.

Work commits its checked issue changes through normal Git hooks before completing.
Factory rechecks formatting and Fallow, then requires a clean committed checkout.
Uncommitted changes continue in the same Work conversation within the existing
three-continuation limit; an exhausted limit blocks completion and preserves work.
Work records candidate base, tree, commit and uncommitted state from the actual
checkout snapshot. Publish requires a committed candidate. Verification for an
uncommitted tree can be reused after that same tree is committed; a different tree
requires verification again.

Merge reads the existing PR's identity, fetches its configured target, and
merges that revision into the issue checkout. The owning issue workflow repairs
local conflicts and commits the resolution. Merge pushes the reconciled head
before it asks GitHub to evaluate readiness and required checks for that head.
If the target advances, Merge updates and checks the new candidate. Approval
applies to the exact head and target. Before the final exact-head request,
Merge confirms that GitHub enforces strict up-to-date branch checks for the
merge credential. GitHub applies those checks if the target advances during the
request. Already merged PRs are reconciled without local tests.
Temporary GitHub request failures get at most three retries per operation with
1, 2 and 4 second backoff, retaining the redacted error reason. Permission,
authentication and validation failures stop immediately. An uncertain merge
request is reconciled against GitHub before another guarded request. Retry
preserves the checkout and retained verification, including across another
network failure; matching candidate, target, inputs and proof are still required
for reuse. A shared issue claim release failure retains the block outcome,
original summary and verification, and records its cleanup error separately.
Ownership remains uncertain until the claim is reconciled. Explicit block recovery
checks the retained claim against the remote queue. If its release already
landed, it reconciles the stale local receipt and reacquires through the normal
claim and report checks. A competing claim or failed remote read still blocks
execution. Recovery can reuse matching verification from before an intervening
claim-acquisition failure; explicit invalidation still prevents reuse. Changed
candidates or inputs require verification again.

Merge fetches Destination and synchronizes the issue branch. It pushes any
changed commit to the existing PR and waits for GitHub's required checks and
reviews for that commit. GitHub determines readiness, including repositories
with zero required checks or unsuccessful optional checks. Merge checks
Destination again before merging and prepares the PR again if the branch
advances. The Merge block Markdown sets the polling interval, check timeout,
repair limit, and Factory's approval policy. It defaults to automatic.
When final Boss Merge opens its own PR, the issue shows the PR link during the
readiness wait.
Human-first policy asks for consent to merge the exact current issue commit
and target revision. GitHub App publication and GitHub protection apply.
Merge can repair conflicts and failures reported by GitHub. It commits the
smallest repair supported by focused evidence and pushes it for GitHub to check.
When a verification summary is unavailable, Merge can pass the failed Actions
log to repair with the candidate, failed check, and run attempt. Merge removes
terminal formatting before retaining the log from either the job API or the
attempt-specific run log. Both log downloads stream to disk so large failed
logs can reach Merge repair.
Close confirms that the target still contains the merged PR and checks
only the GitHub checks required for that PR. Zero required checks is valid.
Explicit acceptance and cleanup ownership checks remain separate.

An open, approved issue has **Close** beside **Worktree**. The header and Close
block use the same dialog and start a separate closure sequence in the issue
flow. Close records the selected reason, then Retro runs if selected for that
closure. The dialog defaults to the Request setting for Fixed and to off for
all other reasons.
Cleanup runs last. If Retro fails, Cleanup waits for a retry or an explicit
choice to continue. Closing as **Fixed** still requires retained evidence and
all acceptance checks. Auto-close requires explicit consent for the delivery
and starts only after Factory confirms its own Merge. Pending issues replace
Worktree and Close with **Approve** and **Delete**.

See [Close and Cleanup](../plans/flow-close-cleanup.md) and
[Issue retros](../plans/issue-retros.md).
The route is complete when every block before its first Close, Retro, or Cleanup
block has completed. Then the center-column control says **Close** for an open issue
and opens the existing close dialog. For a closed issue that is not archived,
it says **Archive** and runs the existing archive operation. An archived issue has
no route control. A closed issue with unfinished route work keeps its closed marker.
The menu can archive the
saved report, reveal it in Finder, or reopen the issue for investigation.
For merged issues, [ADR 0020](0020-freeze-merged-issues.md) supersedes editing and
reopening: the issue and work flow are read-only, while Close, its existing
closure sequence, history and archival remain available. Reopening merged issues
is deferred.

Use **×** in the inspector’s top-right corner to remove a block after
confirmation. You can also click a block in the center column and press
**Delete** or **Backspace** to use the same confirmation and removal rules.
Escape, clicking elsewhere, moving focus outside the graph, or completing deletion
clears the shortcut selection. Automatically selected blocks are not eligible.
The original Request remains part of the flow.

The artifact inspector shows evidence produced by the selected block. The latest
run appears first. Invalidated results remain visible with their old inputs. Existing evidence from older runs appears in collapsed sections
labeled by run number. Missing files and files that differ from their recorded
digest are omitted. Deleting evidence invalidates any proof that requires it.
Inspect shows raw text and offers a Restate toggle that applies the bro skill’s
plain-language guidance in a temporary discussion. **Worktree → Delete** and
the **Delete worktree** block show the checkout, branch and revision before
confirmation. Both keep the branch and leave remote refs and PRs alone.
A clean status can hide ignored files. Factory compares the index and file
contents with HEAD and checks registration, ownership, locks and active use.
It leaves uncertain checkouts in place, including temporary worktrees.
Conversation history and proof cannot recover uncommitted source files.

Branch deletion requires a separate reviewed action. Factory checks the whole
selection against surviving refs. A squash or rebase can deliver equivalent
content while leaving the original commits unreachable. Factory keeps the
branches in that case. Changed plans require fresh review.

## Update Branch

Choosing **Update Branch** from the **Branch** button, running the **Update
Branch** block, or reaching the block through **Start** or **Resume** authorizes a local commit
when needed. Factory runs the branch update without a second prompt. The Branch
button runs the action directly and shows a spinner. The action leaves the flow
graph intact.

If a disconnected block still owns the issue, the manual Branch button checks
its original provider conversation before updating. A confirmed idle
conversation releases that ownership. An older oversized-input rejection can
also release ownership when the retained request exceeds the input limit, the
failure matches that rejection, and there is no accepted turn receipt or model
output. The failed attempt and its output remain
in history with a reconciliation timestamp. Active, missing or uncheckable
conversations still block the update. This check starts no model turn.
New oversized inputs fail before dispatch and leave a blocked attempt rather
than uncertain ownership.

Update Branch fetches the starting branch before reconciling an existing merge.
It can finish a merge of that branch and carry its resolutions forward when
the fetched branch has advanced. If the earlier conflicts are untouched, it can
instead retry against the new revision directly. A merge outside the fetched
branch's history, a missing original merge tree, unrelated staged edits, or
another unfinished Git operation requires review before the update proceeds.

Factory fetches the exact remote branch selected in Starting point, or the
configured remote upstream of a local starting branch. A local branch without
a remote upstream stops with a clear error. If the issue branch already contains the
fetched revision, Factory leaves any uncommitted changes in place. If there are
destination changes to merge and the managed issue worktree has local changes,
Factory saves them in a local commit before merging. The commit includes tracked
edits and deletions and untracked files that Git would normally add. For partially
staged files, the commit saves the working copy. Git-ignored untracked files
stay outside the commit.

Factory formats changed regular files with the checkout's installed formatter
before saving the local commit. Automatic commits run the normal Git hooks. If
formatting or a hook fails, the update stops before the merge and shows the
command output. A successful update has no separate notification for the local
commit.

Update Branch records the fetched commit and resulting issue commit after
checking Git ancestry. It retains Git’s merge commit message or reports a
fast-forward or already up-to-date result. Merge uses passing verification for
its committed candidate and fetched destination. A no-op
update leaves uncommitted changes alone.

If Git reports conflicts from this update, Factory gives Codex up to three attempts. Codex
may edit and stage only the conflicted files. It must preserve both sides and stop
when resolution requires a decision. Retry fetches the starting branch and shows
the saved question with the staged resolutions intact while the issue head,
target, and conflict match. **Record decision and continue** supplies the answer
to the conflict resolution turn. A changed head, target, or conflict triggers a
fresh merge evaluation. If the user fully stages a resolution, Factory can
finish that merge and carry it forward to a newer starting-branch revision.
Changes outside the recorded conflict require review before Factory can restart
the merge.

Factory commits the resolved merge through normal Git hooks. If the attempts
cannot finish, Factory keeps the local commit and the in-progress merge, lists
the files that need attention, and pauses the route.

## Issue Start, Resume, and Pause

Issues with no saved block attempts show **Start**. Any saved attempt, including a
failed or stopped attempt, means the issue has started. The control shows **Resume**
while paused or blocked, including after a server restart. It shows
**Pause** while running, even when a block was started directly, or while
waiting for confirmation. Tabs can switch issues,
refresh, or close while the route is running. Start or Resume waits for any current
block, then starts the next incomplete block in route order. Dotted blocks on the
saved route are included. A dependency must be complete before its successor starts.

Start and Resume authorize the current saved route, including routes without
Publish. After a rebuild, Resume replaces the previous route’s playback decision.
A worker with the old decision cannot start another block.

Pause lets the active block finish. Stop interrupts it and pauses the issue.
**Rewind** appears beside **Resume** on a paused issue. Before confirmation,
Factory lists local and remote refs, revisions, checkouts, affected PRs and any
protected work. It rechecks the plan before closing a PR or removing resources.
Rewind compares direct skill links with the commit and index by type and link
text without resolving their targets. It copies unrecorded checkout history
under `.issues/` and receipt-free installs under `node_modules/` and
`src/server/auth-runtime/node_modules/` to a private directory under the main
repository's `.issues/rewind-recovery/`. The confirmation shows the location.
Recover files there by their original relative paths. Factory checks the copies,
checkout contents and refs before removal. A failed attempt can leave a partial
copy alongside the intact checkout.
Grouping with Preserve keeps the original checkout and branch after verifying
the recovery copy. For a confirmed destructive Rewind,
Factory stops active work and checks that it has stopped. It removes the run's
managed local worktrees and branches, closes its draft PRs, and checks that its
remote branches are gone. Stacked masters also discard the run's child, repair,
and trial checkouts and branches. If Git never created the run's requested checkout because
its branch was already checked out elsewhere, Rewind clears the failed run and
leaves the existing checkout and branch intact. If a resource changes or cleanup
is interrupted, the issue keeps the discard plan and can retry it. After cleanup
succeeds, **Start** runs Request again with the saved wording and starts from a
fresh checkout.
Historical storage receipts can retain references to discarded evidence in S3.

Failure, blockers, invalidating edits, and route edits pause the route. Pressing
Resume can retry an eligible failed or stopped block once. A disconnected
attempt requires the block's explicit Recover action. Finishing the route
returns the issue to Paused with a Flow complete message.

Pause Factory disables Start and Resume. A running block can finish, and the
route pauses if Factory is still paused when it would start another block.
Select Play Factory and press Resume to continue that route. Waiting Boss Run
requests keep their place and are dispatched when Factory plays and slots open.

Using Start or Resume lets the route publish a checked candidate and create or
update its pull request. Factory checks the candidate and GitHub destination before writing.
Autoplay starts Merge preparation and waits for any human-first approval once
the PR is ready. At other protected blocks, autoplay waits before the operation.
While autoplay is waiting, the issue header links to the block's
inspector. The link lets the person select the waiting block to open its existing
confirmation. Successful completion of that confirmed block resumes the route.
Cancelling the confirmation or manually starting a different block pauses the
issue. The inspector keeps Run, Retry, Recover, Approve merge, or Stop beside the block name
across tabs. Retry can reuse the block's conversation when its inputs,
definition, and skill still match.

## Investigation lifecycle revision

The approved [investigation lifecycle](../plans/project-home.md#investigation-lifecycle-and-repeated-runs)
supersedes closure and persistent-worktree behavior for investigation issues.
Their single issue page owns creation-independent execution and run history.
They archive directly, without a Close block or button, and execute in temporary
committed snapshots. Reusable enables additional completed runs under the same
issue identity. Other issue delivery and closure semantics are unchanged.

## Pending local merges

The issue header shows a red **Merge in progress** dropdown beside Worktree when
Git has a pending local merge. **Abort merge** applies only to the observed merge
on an idle issue. It keeps committed issue work and discards partial merge
resolutions. The control follows Git state on refresh; it is distinct from a
Merge block waiting for GitHub checks.

An explicitly started Merge run also aborts a leftover local merge before its
first synchronization. It does this once per run, after checking the PR and
branch authority. Conflict repair within that run retains the merge it owns.
