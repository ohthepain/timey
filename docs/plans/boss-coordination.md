# Boss coordination

The Factory sidebar pins **Project Discussion** and **The Boss** in **Chats**.
The caret collapses or expands the section. By default, the two pinned rows and
the six most recently updated note or issue chats fill the list. Select **Show
more** to see older note and issue chats.
A chat opens its saved history and draft. Send `@boss status` from Project
Discussion, Issue Discuss, or a Night Run chat to ask about managed targets.
An issue's status exchange also appears in its owning Night Run chat. Each
reply links to its saved coordination outcome.
The Boss chat records queue arrivals and delivery outcomes, including merges
confirmed after an interruption or performed directly on GitHub.

## Manage delivery

Open **Admin** and find **Boss coordination**. The **Managed target** dropdown
lists branches fetched from the configured delivery remote. Select **Enable coordination**
to manage delivery to that branch. Other target branches have their own admission
state. Attempts that already started can reach their normal stopping point before
the first queued attempt acquires the slot.

When a Merge block starts, it sends a slot request to the Boss. The issue's
request and the Boss's reply appear in chat. Factory saves the request and its
queue entry together, using publication order for waiting requests. The active attempt keeps the slot
while it updates its candidate, waits for focused checks, or repairs a blocker.
When a Merge pauses, its queue entry keeps its original position. Another attempt
can use the slot while it waits. A retry returns to its saved position and waits
for any current holder. GitHub branch protection and the Merge approval policy
continue to apply to the current PR head and target.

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
