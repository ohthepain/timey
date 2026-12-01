# Boss Chat design review

Draft Wayfinder map. The [Boss Chat plan](boss-chat.md) supplies the design under
review. Publication of the map and decision tickets to the shared issue queue
is pending.

## Destination

An agreed design for a project-wide Boss that coordinates Night Runs and
individual issues, can be directed through Project Discussion, and explains its
decisions in a read-only Boss Chat. The design should be precise enough to
implement and test in stages.

## Notes

Use the user's stated interface as the baseline. Each project has one Project
Discussion chat for direction and one read-only Boss Chat for exchanges and
operation outcomes. Night Runs and issue chats
show the instructions that affect them. Chats is a collapsible sidebar section
with recent conversations. Transcript icons identify the actual sender and the
prompt or skill used at the time. Keep those decisions visible in the prototype.

Use the existing merge, human approval, branch, and Asset Storage controls as
the authority for the operations they already own. The Boss schedules and
coordinates through those boundaries.

## Decisions so far

- [Project-wide chats](boss-chat.md#what-people-see). Each project has one Boss
  Chat and one Project Discussion chat.
- [Merge ordering](boss-chat.md#delivery-and-the-morning-handoff). Each repository
  and target branch can have its own merge queue. A single Boss coordinates them.
  Merge requests the slot, and pending requests are ordered by confirmed PR
  publication. Earlier published PRs with a manual Merge block take their
  publication priority once they request a slot.
- [When the Boss takes charge](boss-chat.md#delivery-and-the-morning-handoff).
  All Factory merges to a managed target join its queue automatically. On
  activation, an in-flight merge can finish before the queue admits the next one.
- [What a Project Discussion instruction authorizes](boss-chat.md#commands-the-boss-can-issue).
  An approved morning goal authorizes delivery holds, safe wrap-up, and the full
  suite when requested. Existing operation approvals still apply.
- [How the Boss uses the delivery slot](boss-chat.md#delivery-and-the-morning-handoff).
  A PR keeps its slot through focused CI and active repair. It releases the slot
  on a pause for human input or an unresolved blocker, then resumes at its
  original priority and rechecks the current target.
- [What ready by morning means](boss-chat.md#delivery-and-the-morning-handoff).
  A requested full-suite result gets time reserved before the deadline. The
  handoff reports the tested commit and result, and a changed tip needs its own
  passing result to count as verified.
- [Branch assignments and scheduled cleanup](boss-chat.md#commands-the-boss-can-issue).
  Approved standing policy may assign eligible branches and schedule eligible
  cleanup. Existing branch controls and explicit approval for force deletion apply.

- [Reading the same exchange across chats](boss-chat.md#what-people-see).
  Paul approved the [revised prototype](../../.issues/boss-chat-prototype.html).
  Compact sidebar rows and speaker icons carry the conversation, and the Boss
  reports recorded outcomes in its own messages.

- [When the Boss wakes up](boss-chat.md#when-the-boss-wakes-up).
  Project Discussion and any issue can wake the Boss by messaging it.
  Coordination changes and scheduled checkpoints also wake it. The sleeping
  state uses the existing icon until dedicated variants are available.

## Out of scope

Production implementation, changes to live branch protection, live scheduling,
and deletion of any S3 objects. The review produces planning decisions.
