# Boss coordination

The Factory sidebar pins **Project Discussion** and **The Boss** in **Chats**.
Recent note, issue, and Night Run chats keep their existing conversation records.
A chat opens its saved history and draft. Send `@boss status` from Project
Discussion, Issue Discuss, or a Night Run chat to ask about managed targets.
An issue's status exchange also appears in its owning Night Run chat. Each
reply links to its saved coordination outcome.

## Manage delivery

Open **Admin** and find **Boss coordination**. Enter a branch from the repository
configured in `.issues/issue-delivery-config.json`. Select **Enable coordination**
to manage delivery to that branch. Other target branches have their own admission
state. Attempts that already started can reach their normal stopping point before
the first queued attempt acquires the slot.

Factory queues Merge attempts in arrival order. The active attempt keeps the slot
while it updates its candidate, waits for focused checks, or repairs a blocker.
When a Merge pauses, its queue entry keeps its original position. Another attempt
can use the slot while it waits. A retry returns to its saved position and waits
for any current holder. GitHub branch protection and the Merge approval policy
continue to apply to the current PR head and target.

Select **Hold target** with a reason to stop new admissions. **Release target**
reopens admission after a hold or a completed morning handoff. If a GitHub
response was lost during a merge, resume the affected Merge. Factory checks
that PR before allowing another write to the target.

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
