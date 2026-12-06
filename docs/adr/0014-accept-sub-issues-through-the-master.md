---
status: accepted
---

# Accept sub-issues through the master issue

A master issue owns the work for its attached sub-issues and retains their
evidence. Code masters can be accepted using the merged PR and its required
GitHub checks. Investigation masters use the retained inquiry and sub-issue
evidence. Required human checks still apply.
Accepting the master as Fixed closes each attached sub-issue with the **Fixed by**
reason and a link to the master. A person can detach a sub-issue to leave it
open.

Close for a single-run master lists the attached sub-issues and the master's
delivery evidence. Child proof never requires a separate Close confirmation.
On Fixed closure, Factory saves each child's verdict and live check status in
that child's closure record. Earlier Work and Merge attempts keep their
evidence. The master's own required checks still apply.

Close for a sequential or Stacked Master shows the current candidate tree,
the latest retained verdict for each attached sub-issue, and any outstanding
proof. If a declared live check is unresolved, Close requires explicit
confirmation and retains the decision. Retro keeps the Close snapshot and
the proof history from earlier attempts. A proof tied to an identical source
tree can still apply after its commit changes. Group verification and the
delivery receipt record declared live checks. Factory marks a live check
satisfied when it has a passing attachment for the same child, check, source,
candidate commit and tree, with intact observations and logs. Passing CI and
fixture results leave the check unresolved.

Closing a single-run master for any other reason closes its attached sub-issues
with the same reason and a reference to the master. Each closed report counts
toward the project's closed issue total. Closing a stacked or sequential master
for a reason other than Fixed releases its attached sub-issues for independent
work. Their reports stay open and link to relevant master evidence. A person
can detach an individual sub-issue while the master is idle to leave it open.
User-initiated removal clears the child's master links and omits the
**Removed from master** badge. The master retains its detach history so the
user can attach the child again. An ordinary detach invalidates the master's
Request and dependent blocks. A fresh Request uses the current membership
and preserves the original wording and attempt history.

**Delete issue** reviews the open issue. **Delete selected** reviews the
chosen issues from Open Issues or a folder.
Deleting an attached sub-issue removes it from the master’s active scope and
invalidates the master’s Request and downstream results in the same deletion
operation. With separate Issue and Coordination stores, recovery completes the
saved update before Factory resumes work. The master must be idle and editable.
Deleting the master leaves its unselected children open. Other active
references still prevent deletion.

A master run can detach its own blocked sub-issue during Request or Work when
its saved Work scope and checkout evidence establish that changes are attributable
only to siblings. Unknown attribution leaves the group intact. A blocked sub-issue detach
changes active scope and retains the original Request and attributable sibling work.

See the [issue folder design](../plans/issue-folder-strategies.md) for the grouping
and review workflow.
