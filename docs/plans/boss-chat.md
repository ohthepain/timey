# The Boss and Boss Chat

Proposed design for the project-wide Factory coordinator. The Boss coordinates
Night Runs and standalone issues that share a target branch, CI capacity, or a
delivery deadline. Each Night Run continues to own its roster and delivery plan.
Each issue or master issue continues to own its work, repairs, and evidence.

## What people see

Each project has one **Project Discussion** chat and one read-only **Boss Chat**.
Add a collapsible **Chats** section to the left column. Pin **Project Discussion**
and **The Boss** at the top. Below them, show the six most recently updated issue,
Fixer, and note conversations. **Show more** reveals older conversations.
Each row opens the existing conversation.
Use compact, borderless rows with small icons and the same spacing, hover, and
selection treatment as the neighboring Notes and Issues sections.

Project Discussion is where people give the Boss direction. For example, “Have as
much ready as possible by 08:30 Stockholm time.” Project Discussion shows how it
interpreted the request, the affected scope, and whether Factory saved it as an
instruction. Questions and planning stay in the conversation until an authorized
action saves a change.
The Boss replies to people in Project Discussion and exchanges messages with
the affected Night Runs and issues. The first reply to a chat opens with
`Hello issue #<issue number>.`, `Hello Night Run.`, or
`Hello Project <Capitalized project name>.` Consecutive replies to the same chat
skip the greeting. Switching back to a chat starts with a fresh greeting.
Factory saves the greeting decision with the reply.

Boss Chat is a read-only transcript with no composer. Opening it reads retained
messages. Show the Boss’s outgoing instructions, replies from runs and issues,
and recorded outcomes. Link each exchange to the recipient conversation and the
corresponding issue, run, or operation. The affected run or issue sees the same
exchange. When the Boss sends a directive to an issue owned by a Night Run, show
it to the owning run too.
Above the live queues and transcript, a horizontally scrolling strip shows
batches newest first from the left. Each card shows the batch status, Run and
Delivery queue counts, and links to the batch issue when available and to queued
issues.
An automatic merge-slot request and a manual `@boss status` request appear with
their replies and sender identities in both The Boss and the originating chat.
Both chats read the saved exchange when reopened.

Each Fixer assignment has a read-only conversation attached to its issue. Its
title includes the issue number and name, and its chat icon is `chat_gangster.png`.
The Fixer records recovery attempts
and confirmed results there. When the issue reaches its normal finish line, Boss
Chat shows the Fixer's completion message followed by the Boss's exact reply,
“Thanks.” The issue's own readiness message controls delivery. The Boss also
records a shared Factory restart in Boss Chat.

| Chat opener        | Image                   |
| ------------------ | ----------------------- |
| The Boss           | `chat_king.png`         |
| Project Discussion | `icon_chat_star.png`    |
| Issue Chat         | `icon_chat_banana.png`  |
| Night Run Chat     | `icon_chat_ghost.png`   |
| Note Chat          | `icon_chat_notepad.png` |

Chat icons can have a sleeping variant. Initially, the sleeping state uses the
same icon as the active state.

Use shaded speech bubbles with a tail pointing toward the speaker icon and
alternate sides for the two ends of the conversation. In transcripts, use the actual sender’s
prompt or skill identity. The Boss uses its king icon wherever it speaks. An
issue running Poteto Mode can show its potato, and a Hill Climb reply can show
its hill. Save the sender’s display name and icon reference with the message so
older replies retain their identity when a prompt changes. Use a human avatar
for human messages. Configure names and icons on the prompt or skill definition,
with the chat-type icon as the fallback. Keep the Boss’s voice concise and
direct, with the decision, reason, and next checkpoint when relevant.

## Commands the Boss can issue

An approved morning handoff instruction authorizes the Boss to hold deliveries
and ask runs to wrap up at a safe checkpoint within the approved scope and time
window. It also authorizes the Boss to schedule the full test suite when the
instruction calls for it. Existing human merge approvals, branch assignment
permissions, and Asset Storage deletion approvals still apply.

An approved standing policy can choose branches for eligible work and schedule
S3 cleanup for assets already eligible for automatic deletion. A target change
for an active or published PR goes through the existing branch-change controls.
When cleanup runs, Asset Storage rechecks object identity, references, retention,
and authorization. Forced deletion still requires explicit admin approval.

| Command                | Effect                                                                                                                                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hold or grant delivery | Queue an issue or master issue for final delivery to its saved target.                                                                                                                                     |
| Request a status       | Ask a run or issue what is ready, what is blocked, and what it can finish by a checkpoint.                                                                                                                 |
| Wrap up                | Stop starting new work in the affected scope, reach a safe checkpoint, and report deliverable candidates and unfinished work.                                                                              |
| Run the full suite     | Reserve a runner and test an identified commit, retaining results against that commit.                                                                                                                     |
| Assign a branch        | Choose a starting branch or delivery target for eligible work through existing branch controls. An active or published issue uses its existing branch-change and PR reconciliation rules.                  |
| Schedule S3 cleanup    | Schedule an eligible cleanup operation through Asset Storage. Recheck the exact object identity, current references, retention, and authorization when it runs. Keep skipped and deleted outcomes visible. |

A Boss instruction is a typed Factory operation with a durable ID, issuer,
recipient, scope, reason, and recorded status. Show its human-readable message
in the transcript and use the operation record to drive execution. Retain
acknowledgement, completion, rejection, or cancellation with links to evidence.
Retries reuse the same operation ID. A downstream chat reply can supply context
and a status report. Authorization and execution outcomes come from Factory.

In shared mode, put authoritative command state, delivery ownership, and
recovery receipts in the project’s Coordination store. Reuse exact-owner
release and reconcile uncertain operations before replay. A runner restart
restores the visible waiting state and checks what happened before sending
anything again. Disconnected runners can retain local work and evidence while
shared delivery waits for coordination to become available.

## When the Boss wakes up

The Boss sleeps when it has no coordination work to process. A message addressed
to the Boss from Project Discussion or any issue can wake it, including a
standalone issue. Meaningful coordination changes such as a free merge slot or
a blocked PR, and scheduled checkpoints such as the morning cutoff, can also
wake it. It goes back to sleep after handling the event and recording its
decisions.

## Delivery and the morning handoff

Each repository and target branch can have its own merge queue and one final
delivery slot. Every Factory merge to a managed target automatically joins that
target's queue, including merges from Night Runs and standalone issues. When
the queue is enabled, pause new merge attempts to that target, let any merge
already underway finish, and then admit the next merge through the queue. Other
targets can continue independently.

Work and focused checks can continue in separate checkouts. The Merge block
requests its slot when it starts. The Boss replies with the issue number,
title, and target branch when the request receives the slot or joins the queue.
Among requests waiting for the same managed target, the earliest confirmed PR
publication goes first. A published PR with a manual Merge block can request
its slot later and takes its publication priority among waiting requests. The
current slot holder keeps the slot.
Deliveries without a retained publication timestamp use their request time.
Merge waits for the slot before the final target refresh, any required update
to the PR head, and the protected merge attempt. The shared Merge path applies
the rule to standalone issues and Night Runs.

Record the slot and its owner before delivery begins. Once the runner has
refreshed the target and prepared the PR, bind merge permission to the exact
PR head and target revision. If either advances, reconcile against
the new revisions and obtain a fresh grant before merging. Release the slot
when the operation completes. While the PR is waiting for focused CI or being
actively repaired, it retains the slot so another queued PR cannot advance the
target and force it to repeat preparation and checks. Individual PRs use focused
checks. The full suite belongs to the target-branch handoff when requested.
Keep the current automatic or human-first merge policy and required GitHub
checks in force. An external merge still advances the target, so Factory must
recheck it before proceeding.

Release the slot when Factory pauses the merge for human review, approval, or a
blocker it cannot repair. Once the PR is ready to resume, restore its original
queue priority. The current slot holder finishes its attempt. When the resumed
PR gets the slot again, recheck its head, the current target, and required checks.
Refresh the candidate as needed and obtain fresh approval if either revision
covered by the prior approval has changed.

For a morning goal, use the project time zone and recent delivery timings to
choose when to stop starting work and when to begin the final merge window.
Ask active runs for deliverable candidates. Queue completed and verifiable
work, preserve unfinished work at a safe checkpoint, and report anything that
missed the window.

When the instruction requests a full-suite result by the handoff deadline,
reserve time for the suite even if fewer PRs can merge. At the cutoff, stop
admitting new merges to the affected target and let the active attempt reach a
safe checkpoint. Run the suite against the resulting target commit. The handoff
reports the tested commit, suite outcome, and any change to the branch tip
during testing. A failure links to the tested commit and delivered changes. The
current tip counts as verified only if that exact commit has a passing result.
Per-PR checks continue through the existing Merge flow.

## Implementation and acceptance

### Batch delivery to managed targets

Implement batch support directly in Factory. Once the feature is running,
each sealed batch gets its own generated issue to carry the delivery flow.

For `number_2`, give each batch its own temporary integration branch. When
Boss admits the first Work block for a contribution, save its batch assignment
and fetch the protected integration branch before creating the issue's own
branch and worktree from that commit. Work can run concurrently in separate
checkouts. The assignment reserves no Merge slot.

Ready contributions request a Merge slot before their first publication.
Queue them by the time they request the slot and retain publication priority
for already-published PRs. Under the slot, fetch the current integration tip,
resolve conflicts, and pass the local contribution checks before pushing the
candidate and opening the issue PR directly against the integration branch.
Report
**Integrated** after the issue PR lands on that branch. Keep the issue read-only
and hide Close while it awaits delivery. Restore Close once the batch is
**Delivered**.

Boss waits for the batch's eligible Work and Merge, including issues queued to
start Work. An issue that has a reason to wait, such as a Factory restart,
does not hold the batch open. A configured cutoff ends the wait, while an
active delivery slot holder may finish. Final Merge seals the batch when it
takes the delivery slot. It can deliver one integrated issue after the queue
drains. An unfinished issue keeps its checkout and can join a successor when
it resumes. Run local checks against that successor before publishing or
retargeting the PR. If it lacks the original batch commit used to start Work,
reconcile the issue's changes before publishing so removed contributions stay out.

Create or resume one Factory-owned issue per sealed batch in the **Boss**
folder. It owns the temporary branch and final PR, which Merge opens after local
verification.
The final Merge updates the candidate against the current target, runs the
full suite on the exact combined candidate, and uses the existing conflict,
test failure, and approval handling. When the candidate changes, a repair PR
lands it on the protected integration branch after the required contribution
checks pass. The final PR then runs full verification on that exact head.
Factory prepares dependencies before synchronizing a fresh batch checkout so
the merge commit can run the project's Git hooks.
Record each included issue as **Delivered**
once the final PR lands in the target. Then automatically close the batch issue
with the existing Retro, recording what landed, rolled over, or needed repair.

Link to the current batch issue and earlier batches from the target queue in
**The Boss**. Link each included issue back to its batch. Recover the same batch
issue, PR, and flow after an interruption.

Reserve `boss/batch/` for temporary integration branches. Their incoming PRs
run the Batch contribution checks workflow for formatting and Fallow. Factory
Merge runs applicable issue-specific checks. The final PR targets `number_2`
and runs the full Verify workflow. A batch retry that changes the candidate
must produce fresh verification before final delivery.

1. **Chat surfaces and identity.** Add Chats, a read-only Boss transcript, and
   shared rendering of sender identities. Verify navigation and reload,
   background-free buttons, saved sender icons after a prompt switch, and
   correct mirroring into a run and an individual issue. Opening a chat starts
   no work.
   Verify a sleeping Boss uses the current icon and wakes on a message from
   Project Discussion or a standalone issue.
2. **Steering and delivery.** Add guarded Project Discussion directives, durable
   commands, and the delivery gate. Exercise two Night Runs and a standalone
   issue targeting one branch, plus an unrelated target that stays free.
   Enable a queue during an active merge and verify that the next merge waits
   for that attempt to finish and then goes through the queue.
   Verify a PR retains its slot while focused checks run and while it repairs
   a check failure, with other targets able to proceed independently.
   Verify that a PR paused for human input releases the slot, returns at its
   original priority, and rechecks against any target changes before merging.
   Verify restart and duplicate delivery recovery, target advance, a stale
   grant, a required review, and human-first approval in the real Merge path.
3. **Morning handoff and verification.** Use a fixture clock and measured
   durations to show a run wrapping up, preserving unfinished work, and
   delivering completed work before the goal. Verify that new merges wait once
   the full-suite window begins and the result is tied to the tested commit.
   Cover a missed cutoff, a failing suite, and a target advance during testing.
4. **Branch and storage operations.** Route assignments through existing branch
   controls and S3 cleanup through the approved Asset Storage deletion flow.
   First prove cleanup with disposable objects, including an object that gains
   a reference after scheduling and must be skipped. Keep forced deletion
   under its existing authorization.

The plan proposes enabling Boss coordination explicitly per project so opening
an existing project does not change its runner behavior. Defaults for the cutoff,
time zone, and CI capacity belong in project settings. The first delivery
implementation can use the saved queue order as the default and record the reason
for any Boss-directed change in order.

## Existing Factory boundaries

- [Project Discuss](project-discuss.md) owns interactive project direction.
- [Factory UI](../agents/factory-ui.md#persistent-issue-conversation) retains
  distinct issue conversations and describes the existing Night Run controls.
- [Merge verification](flow-merge-verification.md) defines target refresh,
  required checks, and the protected merge.
- [Coordination and Artifact stores](../adr/0022-separate-issue-coordination-and-artifact-stores.md)
  define ownership and recovery.
- [Asset Storage management](asset-storage-management.md) defines retained
  references and deletion.

### Stage GitHub checks for batch delivery

Keep the current protected checks on `number_2` and every other target. The
final Boss PR requires the `test` job from **Verify**. The protected Merge also
runs the full suite after synchronizing the batch branch with the current
target. Its receipt records the tested commit and tree and the confirmed
merge commit and parents.

1. Publish both workflows before enabling batching. On a disposable target
   and integration branch, confirm that **Verify batch contribution** creates
   **Batch contribution checks** on an opened PR and after an **edited** event
   retargets the same PR.
2. Require **Batch contribution checks** from GitHub Actions on
   `boss/batch/**`. Keep strict up-to-date checks and enforce the rule for the
   Factory App. The final target must likewise enforce its strict checks
   without a merge bypass for the App. Factory checks these requirements
   before retargeting or merging.
3. Verify automatic Boss coordination for `number_2` in the disposable checks.
   To suppress Verify's full suite before assignment, set the Actions
   repository variable `BOSS_BATCH_APP_LOGIN` to the Factory App's bot login.
   Factory prefixes a direct Master PR body with `<!-- timey:direct-master -->`
   so Verify runs the full suite on `number_2`. Keep that marker at the start
   of the description when editing the PR. An ordinary matching issue PR
   still targeting `number_2` fails the existing `test`
   gate until Factory retargets it. A final PR uses a reserved
   `boss/batch/` source and still runs the full Verify workflow. Leave the
   variable unset during rollout until the integration branch rule is active.
4. Save the check names, app identities, strict protection settings and
   disposable PR receipts together. Keep the existing review and approval
   settings when configuring required checks.
