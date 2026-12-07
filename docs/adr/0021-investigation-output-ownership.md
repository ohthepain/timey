# Investigation outputs and retained reports

Investigations use the ordinary flow workspace. Request and Investigate precede
independently runnable Generate report and Create Issues blocks. The default
route runs Create Issues before Generate report. Both outputs use completed inquiry findings;
Create Issues also receives findings from successfully completed report attempts.
Report failure pauses the route without preventing manual issue output.
Saved-output discovery lists report references rather than forwarding report
bodies. Only completed report attempts supply supplemental findings and retained
evidence. Create Issues records the facts it consumed. A successful report with
changed supplemental facts invalidates that completion without starting work;
new presentation of the same facts leaves it current.

Output attempts retain an immutable source snapshot with the investigation issue,
producer block and attempt, timestamp, inspected commit, findings, and evidence.
A new inquiry creates a run. Output-only executions stay attached to their source
run. Retry preserves publication identity and saved issue receipts even if a skill
is replaced. A deliberate generation receives a fresh publication identity.

A completed inquiry on an Investigation master has one passing verdict for each
attached sub-issue. The read-only worker returns verdicts in its `flow-result`.
Factory saves them as hashed proof and shows each observation with its sub-issue.
An inquiry stays blocked when any verdict is missing, invalid, or unmet. Valid
observations remain available for review and retry. For older attempts with inline
verdicts, Factory reads them from the retained response after verifying its digest.

For historical Merge investigations, Factory resolves named attempt IDs,
canonical issue links, and PR numbers with a matching saved GitHub observation.
It reads the timings and finish receipts from the coordinator and gives
Investigate a bounded, redacted snapshot with a digest. The read-only worker
uses the snapshot even when its source checkout has no runner history.
The handoff keeps the first and last slot requests and samples repeated events
by phase so polling cannot crowd out slot, CI, and confirmation boundaries. It
uses the local trace with the latest recorded observation when both a live
checkpoint and a retained export are available. Runner observations and finish
receipts support partial timelines when historical Coordination store revisions
are unavailable.
Use canonical issue links or attempt IDs in follow-ups. Display issue numbers
can differ between saved reports and the current queue.

Investigate can ask Boss to repair a demonstrated Factory defect that prevents
the inquiry from finishing. Boss owns the separate repair, its focused checks,
protected merge, and graceful restart. After the originating runner verifies the
replacement, Factory continues the saved Investigate block once. Live
verification and other permission requests retain their existing approval rules.

Investigate can read Actions run, job, workflow history and retained Verify
timing data for the configured repository through Factory's GitHub App. The
worker receives the observations without the App token or any write access.
When an Actions read fails temporarily, the worker can finish independent work
and save its response before Factory spends the remainder of a 15-minute window
retrying the read. The Fixer can probe the exact saved reads for up to another
hour and continue the blocked Investigate block once access returns. Missing
permissions, empty history, and absent or expired evidence are reported as
observations. They do not start automatic recovery.

Investigate reads linked Factory reports and current project S3 counters
through server tools. Factory verifies the report's digest and can recover the
original content from the exact completed Generate report attempt when the
publication record is missing. It retains what the tools returned with the
investigation. S3 counters come from the runner's telemetry database and
describe observed operations. Live restores and interruption checks still
require an authorized disposable environment.

Skills choose how to save their originals. Guarded output tools register retained
reports and approval-needed issue creations. Timey copies report content and
supporting evidence before deleting the disposable inquiry checkout. Evidence
integrity is checked when read. Missing or changed evidence does not hide the
report. Published report records are immutable.

The report reader lists saved issues created by its exact investigation run.
It reads the issue records when the report opens, so later issue creation for
that run also appears. Matching existing issues keep their original provenance.

Report discussion belongs to the investigation, separately from project-owned
conversations. It shares ProjectDiscuss rendering, sending, tools, and skills.
Each message snapshots its selected report context. Reading or discussing an
archived source never restores it or starts inquiry work.

Issue Discuss can snapshot reports explicitly linked in a message. The
server resolves local report IDs against the retained store. Issue creation
from those links preserves each report and output attempt in the issue
description, including when several reports inform one issue.

Idle standard legacy flows adopt the new blocks without replacing inquiry attempt
identities. Customized layouts and unresolved active work stay unchanged.
Historical issue completion is backed by retained outcomes, not fabricated runs.

See the [accepted design and acceptance scenarios](../plans/investigation-reports.md)
and the [codebase map](../agents/codebase.md) for implementation boundaries.

## Retained native chat tools

The native protocol accepts dynamic tools at thread creation but cannot add them
when resuming an existing thread. Classic issue conversations therefore expose
the shared project registry through an authenticated loopback MCP adapter. Each
Codex connection configures its own adapter before starting the native process.
It can resume the original native thread with these tools, preserving its identity
and existing writer guards. No global Codex configuration changes are needed.

The adapter allows tool calls only during the owning connection's active turns.
Its session receipts reject changed or uncertain request replay. The project
registry retains its existing approval, ownership, and execution checks. Closing
the native connection also closes its adapter. Creating or loading an
investigation starts no model turn.
