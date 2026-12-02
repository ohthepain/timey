# Fix the Branch

Status: the block definition and issue-page control are implemented. A standalone
project action and configurable project-check commands are not implemented.

Project checks can prevent implementation or collection of requested proof. A
missing-proof message must retain the check failure that caused it. Fix the Branch
repairs those prerequisites without running delivery verification.

## Issue-page control and progress

Place **Fix Branch** beside Worktree, Branch, and uncommitted changes on the issue
page. Keep the control visible when the user switches between the issue's tabs.
Use the saved repair run to render its state after navigation or refresh.

| State                                       | Appearance and label        | Action                                                                                  |
| ------------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------- |
| No repair running or known blocking failure | Neutral, Fix Branch         | Start a repair for this issue checkout.                                                 |
| A required branch check failed              | Red, Fix Branch             | Show the failed check and offer to start repair.                                        |
| Repair running                              | Spinner, Fixing Branch      | Open live progress, command output, and Stop. Repeated clicks do not start another run. |
| Checked candidate ready                     | Green, Approve Branch Fix   | Open the candidate diff, passed checks, and approval action.                            |
| Repair failed or stopped                    | Retry Branch Fix            | Show the previous result and offer an explicit retry.                                   |
| Worker disconnected                         | Red, Review Branch Fix      | Check that the worker stopped, then offer a retry.                                      |
| Candidate became stale                      | Neutral, Recheck Branch Fix | Explain what changed and recheck before approval.                                       |

Show text and an accessible status alongside color. Progress includes the current
step, elapsed time, last activity, branch, and retained logs. A server restart or
lost worker shows an interrupted run. **Check Worker and Allow Retry** verifies
that the worker stopped before recovering its matching shared claim. A failed
recovery shows the reason in the dialog and retains the run. Completion remains
visible until the person reviews it.

An unresolved merge or a recorded required-check failure marks the branch broken.
Missing visual proof alone does not. For issue #161, show the actual Fallow diagnostic first,
then explain that it prevented collection of Discuss-tab proof. Retain the
revision and whether the finding was inherited or introduced by issue changes.

Repair uses an isolated candidate based on the issue checkout, including its saved
uncommitted state. It preserves the original checkout while the user continues
working. The issue-page repair uses the project's Codex model. Factory checks
provider readiness before creating the repair checkout or opening a session.
If the check fails, the repair history retains the setup error. Configure the
provider in Factory settings, then start a new repair explicitly.

Before approval, compare the current branch, source tree, and relevant
check inputs with the candidate's recorded inputs. If they changed, require
reconciliation and fresh checks. Do not overwrite edits made during repair.

Approval explicitly applies the reviewed repair to this issue's branch. It does
not publish or merge into the shared starting branch. After applying, show the
result and let the user explicitly continue issue work. Repairs become uncommitted
changes in that checkout. Existing staged edits stay staged. Applying a repair
invalidates earlier block results while retaining their history and the Request.
Starting or completing repair does not silently retry a failed block or advance
the issue's status.

The issue-page action uses Work's existing prerequisite verifier, including its
dependency preparation, formatting, and strict Fallow checks against the issue's
saved base. Factory checks the candidate after each model response, with at most
three repair rounds. It retains check evidence and its hashes with the candidate.
Approval also checks the verifier, runtime, block definition, comparison base,
original source and index, environment-file hashes, candidate, and patch.
Full test suites remain outside this operation.

Run history, progress, the candidate checkout, and the patch remain under
`.issues/branch-repairs/<issue-id>/<run-id>/`. A `current.json` record selects the
current run. Failed and interrupted runs remain available on disk when a later
run starts. The running operation counts toward the server's drain guard.

## Reuse the block procedure

The procedure lives in
[`factory/system/flow/blocks/fix-the-branch.md`](../../factory/system/flow/blocks/fix-the-branch.md).
It uses the existing block prompt and optional skill selection. It needs no
duplicate skill containing the same instructions.

An optional block lets users include repair in their issue flows. It operates on
the saved issue checkout. It does not repair the shared starting branch directly.
Users can extend its prompt and skill list through
`user/flow/extensions/blocks/fix-the-branch.md`.

A secondary **Fix the Branch** action on Project home can run the same block without
creating an issue. The person selects the branch. The run retains its own history,
check commands, comparison revision, starting commit, repair commits, and logs.
Use an isolated repair checkout so concurrent issue work cannot share its writes.
Publication follows the project's normal delivery controls as a separate action.
Repairing that checkout alone does not mark the original branch healthy.

## Project checks

Reuse commands defined by the project's scripts and verification instructions.
The block has editable Details for blocking commands and their comparison
revision. Project extensions can document the defaults while a shared project
configuration contract is designed. Do not add credentials or skill installation
requirements to this configuration.

For Timey, the existing `node scripts/verify.mjs --work-checks --write-format
--base <revision>` command runs changed-file formatting and strict Fallow before
focused tests. It does not run the full test suite. Its comparison revision is
part of the check's meaning. Comparing a clean branch to itself invokes Fallow's
all-findings gate, while comparing an issue to its saved base scopes findings to
the issue changes. Select the intended scope explicitly. A formatting command may
also change files, so it belongs inside the repair checkout.

Passing prerequisite checks means implementation can start at the checked
revision. It does not replace focused tests, requested proof, CI, or merge checks.
Results become stale when the checked source or check configuration changes.

## Failure reporting

Show the check failure before its downstream consequence. Retain the command,
revision, exit result, diagnostic, and log. Distinguish an inherited branch failure
from a finding introduced by the issue. A missing proof artifact alone does not
establish which kind occurred.

The block prompt requests this report. The issue-page control recognizes retained
check evidence and older structured Work failures naming prerequisite checks.
It does not classify a missing-proof message alone as a check failure.
General Work failure presentation
still needs runtime support if Factory is to display check failures consistently
without relying on the model's wording. A failed prerequisite must not start
branch repair, retry an issue, or change its route automatically.
