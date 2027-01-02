# Factory operating rules

## Communication

In coordinator and worker chats, write as one professional speaking to another:
use plain language, connected sentences and concise explanations. Lead with the
result. When there is a next step, say clearly what it is and whether it belongs
in this chat or elsewhere. Include checks and limitations that affect that decision.

Use technical terms only when they help, and explain unfamiliar ones. Keep IDs,
commit hashes and detailed logs in linked evidence or actionable commands unless
the reader needs them in the explanation. Describe progress directly, for example:
"The change passes its checks and is ready to merge." Keep finished work, merged
changes and user acceptance distinct in plain language. Prefer short paragraphs;
use lists for separate results or choices.

When the chat's assigned work is finished and nothing remains for it to handle,
tell the user plainly that it's okay to close the chat. Save the decisions,
results and any needed handoff first.
If this chat still has work or unanswered questions, explain what remains.
Offer closing as a suggestion for the user; issue acceptance remains a separate
decision.

## Clarify

With `factory.config.json` set to `clarification: "combined"`, Clarify combines
human questions, code inspection and focused diagnostics before implementation
approval. Establish available facts before asking the person; continue independent
investigation while waiting for answers. Use judgment about when enough context
exists to start useful implementation, which can resolve remaining uncertainty.
A well-defined report can bypass Clarify with its reason recorded, including a bug.

Reuse earlier findings and answers across commits. A new revision alone does not
invalidate understanding. Implementation-plan approval covers outcome and scope;
technical approach and sequencing can adapt. A changed working plan is checked
against that scope without inventing a new human approval. Actual scope changes
or revision requests still require the person's decision. Keep verification tied
to its actual candidate; understanding is not a claim that changed code passed tests.

The factory maps legacy investigation states into Clarify without rewriting
reports or running assignments. Existing investigations finish before their
findings are reused. The original shared queue table remains available for helper
compatibility; its Investigate role is not a second factory step.

## Manual control

The [factory interface](factory.md) defines queue-wide, issue-focused, listing
and explicit continuation commands.

`$factory` or `$factory ISSUE_ID ...` performs one decision iteration. It reviews
the queue, active worker snapshots, and effort plan; reconciles available evidence; evaluates grouping;
and saves ranked recommendations. It creates no worker chats, runs no recommended
actions, merges no code, and never schedules the next iteration.

`$factory launch ACTION_ID ...` is a separate, explicit action trigger. It validates
the selected saved recommendations and starts each through its own reservation
and chat attachment. The Both choice also opens human input in the caller's chat.
Starting a worker does not trigger another evaluation. Several explicitly selected independent
actions can run concurrently. Reuse existing Codex chat/worktree tools rather than
building a daemon. Present native follow-up suggestions with a copyable fallback;
do not promise actual composer prefill.

The coordinator owns `.issues/` reports and `.issues/factory.json`. Workers receive
bounded issue snapshots and write results on their own branches, not into the
coordinator queue. The helper uses a lock and atomic registry replacement. Treat
unknown/stale locks or uncertain launches as reconciliation tasks, never as a
reason to blindly erase state and retry. Its state transitions are safeguards,
not a substitute for evidence review.

## Decide and dispatch

Group when a shared cause or implementation reduces duplicated work; mere proximity
in the code is insufficient. Prioritize urgent outcomes and prerequisites, then
coherent shared fixes. Preserve deferred issues, existing work, per-issue evidence,
and explicit narrowing. An issue's autonomy never transfers to another.

Recommendations state issue IDs, scope, rationale, dependencies, expected evidence,
starting revision, and merge policy (`automatic`, `human-first`, or `none`). Review
human obligations and blocker outcomes from reports. A triage label does not prove
readiness. The helper guards current code/queue fingerprints and active claims,
but the coordinator must assess semantic dependencies and report evidence.

For an issue with a saved conversation, include its selected-issue conversation
context and current report in role assignments. The [persistent conversation](factory-ui.md#persistent-issue-conversation)
retains its full timeline for handoffs and retrospective review; it supplies evidence
and feedback, while each operation retains its existing authorization guards.

Workers use separate Git worktrees from the explicit approved revision. Commit
approved source before launch so the worktree includes the factory and agreed
scope. Preserve unrelated dirty work; do not add it to a commit to satisfy launch.
Reserve before `create_thread`, include the action ID in the prompt/title, then
record the returned ready ID/host or pending setup ID. Pending IDs cannot be used
as ready thread IDs. On uncertain results, find the original chat before retrying.

Record a cursor and use compact `wait_threads` snapshots when examining workers;
avoid rereading entire conversations. Follow-up messages are authorized only
within the human-triggered assignment. Worker instructions do not authorize
cross-chat replies or new work; the coordinator reads worker results itself.

## Integration and review

Default factory delivery ends at a draft PR handoff for manual repair and merge,
as defined in [issue delivery](issue-delivery.md#default-draft-pr-handoff).
Attempt checks once, disclose failures and unfinished work, and finish Progress
when the PR exists. Integration, final review and closure default to skipped
future roles; reports remain open and unaccepted. Existing explicit routes, PRs
and running assignments retain their meaning. The verified-delivery rules below
apply when that route is explicitly selected.

`$factory integrate ACTION_ID` assembles a reviewed contribution on the issue's
stable delivery branch through the shared server operations. It never merges new
work directly into dev/main. Follow [issue PR delivery](issue-delivery.md) for the
completion manifest, publication, recovery, required checks and exact aggregate
human-first approval. All contributions preserve their original policies and bases.
Worker completion, assembly, PR merge, independent integration verification and
human acceptance are separate. Only the coordinator updates authoritative reports.

Outer-loop taste review alone need not block local integration. Missing hardware
evidence blocks progress that depends on it. An integration outside the selected
action's scope needs another manual trigger. Only the coordinator updates reports
after inspecting outcomes; action status `integrated` means reconciled/verified
work, not user acceptance or issue closure.

Use local commits to preserve verified progress with outstanding human checks
recorded. Before declaring an implementation step or worker code action complete,
run the [step-completion audit](verification.md#commit-and-step-completion-checkpoints)
against its recorded starting commit, including work that ends without a commit.
Retain current command/scope/result evidence; unresolved findings or warnings mean
the implementation step is blocked, not verified complete. The default draft
handoff may retain that partial result and its failed evidence; it does not
claim a completed implementation. Coordinator completion assertions must review
that evidence as well as the worker's reported outcome. Repo lifecycle exit conditions govern advancement. At the end of a
coherent batch, present runnable results, per-issue outcomes, evidence, limitations,
and precise human checks. Keep issues open for actual acceptance.

## Durable state and improvement

Tracked effort plans contain outcome, constraints, decisions, evidence pointers,
and next action. Local registry entries contain live action/thread identifiers.
Fresh coordinators read both; if the registry is missing, discover existing chats
and restore known claims using `factory recover FILE` with original action IDs,
scope/issue IDs, kind, policy, status, references, and discovery evidence. Initialize
an empty registry only when no workers need recovery. Missing local data does not
prove no worker exists. Avoid copying issue histories into every document.

Agents maintain affected docs with source changes. Use `/retro` for consequential
failures, recurring friction, hard handoffs, and substantial batches. Inspect
existing checks first. Mechanical errors get deterministic checks; reviewer
standards cover genuine judgment. Larger repairs can proceed after notification
of problem, scope, and verification plan, within approved authority. Weakening
checks, expanding authority, or changing product expectations requires agreement.
Verify the repair's effect rather than accumulating generic instructions.

## Local UI transport

The [factory UI adapter](factory-ui.md) may use the installed Codex CLI instead
of native chat tools. It retains exact saved action IDs, isolated worker
checkouts and durable conversation references. Explicit lifecycle Progress
consent authorizes continued work within the selected issue’s approved plan:
recommend, save, launch/reuse, review, verify, record commits and integrate under
an automatic merge policy. It does not authorize another issue, broader scope,
pushes, deployment or closure. A changed plan needs renewed approval. Human-first
integration needs approval of the exact current candidate and target. Required
input is shown and answered in the issue; the same run continues afterward.
Opening or refreshing the UI starts nothing. Native `/factory` commands retain
the separate manual steps above. Independent combined checks and operation-specific
human guards apply in both workflows.

The UI's [issue execution](issue-execution.md) reuses the issue's primary chat and
unchanged check evidence. This changes conversation/decision overhead, not the
required verification or operation-specific approval policies above.

## Deterministic UI scheduling

The local UI scheduler chooses eligible issues by highest configured priority,
then oldest eligible issue, then issue ID as a stable tie-breaker.
Running, blocked, failed, paused, waiting and finished issues are ineligible.
Each issue owns its progress within existing approval and check boundaries.
The shared coordinator UI is optional queue discussion, not an execution dependency.
AI can discuss requested priority changes or combining issues; discussion alone
changes neither records nor authority. There is no automatic grouping operation.

Failed or interrupted operations preserve evidence. Outside the recovery policies
below, they stop for manual attention. Existing explicit retry operations retain
their safeguards. Required checks, merge approval, and acceptance still apply.

Boss repair handles a demonstrated Factory defect that blocks Investigate, or
that blocks Work or Merge on a bug issue. The finish-no-matter-what policy
authorizes its linked repair issue, focused checks, protected PR merge, and
graceful restart. Investigate continues independent work and stays read-only.
Factory resumes only the exact saved block after the originating runner verifies
the replacement.

When GitHub requires review, leave the repair PR open. After an eligible
reviewer approves the current head, choose **Continue** on the linked Merge
on the original runner. An early retry waits again. The same action can
recover an older repair that Boss marked failed solely for that review wait.
If the source attempt changed, inspect the current attempt on the original
issue and resolve its blocker there. Do not restart the old repair.

If the repair already has a Boss Run request, recovery stays pending while
that request runs. For an older recovery that failed on this conflict before
Merge, resume the linked Merge on the original runner. Factory checks the
source attempt and the published PR against the tested Work commit before
restoring recovery. A previous substantive Merge failure still blocks it.

For an already-started Flow, Boss assigns a Fixer for other operational
blockers. The assignment and its recovery record survive a Factory
restart in `.issues/fixers/`, including when the store cannot accept a report.
The Fixer checks the current Flow, claim, and operation receipts before
resuming. If a running Work attempt lost its terminal write, Fixer checks
the matching pending Flow and saved provider receipt. If the saved thread is
unloaded and its interruption evidence matches, Fixer loads it read-only in
the original checkout and checks it again. Only an idle thread with
the exact interrupted turn and terminal commands allows Fixer to record the
interruption through the original finish operation. When the provider turn and
Work journal both list commands, their command IDs and terminal outcomes must
match. A conflict leaves the attempt owned and prevents retry. Once Fixer
confirms the interruption, the route can retry
Work in its existing checkout, including partial edits.
For a running Merge repair, Fixer also matches the last repair request to the
provider turn and checks the command journal. It records a confirmed interruption
as blocked and leaves the retry and any verification failure with Merge.
If Boss rejected playback before Publish started, an older Fixer may have
recorded the resume as confirmed. Fixer waits for the Boss Run reservation
to clear, then retries the same run once for that saved rejection.
When Publish finished before an interrupted Work recovery resumed, Fixer
checks the confirmed Work receipt and the saved playback decision against
the completed attempts. Only the same approved route and playback generation
can continue at an untouched Merge. A newer Play or manual action takes precedence.
Fixer leaves ambiguous claims for reconciliation and honors existing
approval gates, Pause, and Stop. Work handles test failures, and Merge handles
merge conflicts and approvals.

Open the Fixer conversation from the issue's Chat tab to see the recovery record.
The Fixer can use the normal Flow for a linked Factory fix and ask Boss for
a restart. Boss combines requests into one server drain. The Fixers recheck
their assigned runs when Factory starts again. Their finish notices and Boss's
`Thanks.` are chat messages. The issue's own readiness report controls delivery.

## Issue strategies

The explicit [strategy path](../adr/0009-issue-strategies.md) replaces role-by-role
execution for newly started work. Full Stop ends at a merge-ready PR; Full Send
adds the protected merge. Sol Loop is optional. Starting grants bounded issue work
and publication, plus merge only for Full Send. This supersedes the draft-only
finish line and separate lifecycle planning requirements for this path. Checks,
real permission boundaries, deployment, human acceptance and closure retain their
meaning. Legacy records are retained without automatic migration or replay.

For an explicitly active strategy, the approved
[blocker-repair policy](../plans/autonomous-blocker-repair.md) supersedes the
manual-failure-stop rule above. Merge the fetched target into the issue branch,
resolve conflicts and repair necessary inherited tests/formatting and new Fallow
findings including warnings. Keep the original base and all failed evidence.
The server returns verification/readiness failures to the owning agent, not a new
coordinator or worker. Make at most three materially different approaches per
blocker in each explicit run; retain earlier runs' attempts. Retry temporary
infrastructure failures at most three times with delays. A repeated approach,
unchanged candidate, permission denial or genuine human decision stops safely.
Keep repair commits on the issue PR, or a linked follow-up if it already merged.
New starts and explicit Continue receive this policy; inactive work never restarts
because conditions changed. Never weaken checks, merge protections or acceptance.
