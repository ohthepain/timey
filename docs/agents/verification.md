# Verification

Run `node --test scripts/flow-switch-browser.check.mjs` with Chrome to measure
issue switching. The test holds selected responses for at least 900 ms to
reproduce the observed staging delay. It times a switch through clicking a second block
and seeing its inspector. It holds back live details while saving an
edit and starting a disposable Work block. It checks that typing continues in the
same field across refresh. A grouped Work test switches from skill to text,
keeps prompt edits and exclusions on refresh, rejects an empty scope and runs
only the selected child. Other cases cover Retry, drafts,
selection after refresh, external revision changes and rapid navigation.
The delay isolates rendering from
server speed. Run `node --test scripts/factory-refresh.check.mjs scripts/folder-view-snapshot.check.mjs`
to check catalog refresh, sidebar data, settings reads and external edits.

`node --test scripts/factory-remote-mcp.check.mjs` uses an authenticated MCP
client and a disposable Factory project. It checks the issue lifecycle against
Factory’s browser API, verifies waiting decisions and blockers, and checks
that unauthorized clients cannot read or create issues.

`node scripts/flow-browser.mjs --boss-batch-included-issues` exercises the
batch membership controls in a disposable Factory project. It drags an issue
onto an open batch, cancels and then confirms removal, and checks that the issue
and its flow are unchanged. It verifies that busy and closed batches reject
drops. It checks the Included and Previously included
lists after removal and verifies that the successor excludes the removed issue.
It also removes a pending contribution from a killed successor through the
original batch's history. The scenario checks
that cancelling **Kill batch**
preserves the batch and that confirming releases a stale Merge claim, retains
the included issues and their contribution records, and shows the contributions
waiting for the next queue drain. It repeats the request, checks that the next
delivery cycle creates the successor, and opens its checkout at the saved tip.
It also cancels and then confirms **Cleanup and Delete** for a killed batch with
a dirty checkout. A locked worktree blocks deletion and keeps the issue record.
After unlocking it, the test verifies that Rewind removes the batch worktrees
and final branch while preserving the member issue and its contribution branch.

`node --test scripts/factory-postgres-usage.check.mjs` runs the PostgreSQL
header monitor against a disposable PostgreSQL server. It checks read and write
increments, automatic Issue Storage refresh queries, and the details shown in
the recent-call popover. It retains a screenshot and the rendered observations
in its reported evidence directory.

`node --test scripts/postgres-incidents.check.mjs` starts disposable loopback
PostgreSQL with `initdb` and `pg_ctl` on PATH. It holds a table lock for over
30 seconds, checks blocker PIDs and checkout history, then compares recovery
with a stalled event loop and restricted database visibility.
`node --test scripts/postgres-outage.check.mjs` checks connection loss, opening
timeouts without the threshold callback, redaction and bounded outage evidence.
Both checks leave the local incident files under `.issues/evidence/pg-incidents-*`.

`node --test --test-name-pattern="^Postgres settings explain pool failures and record safe Shared stores diagnostics$" scripts/factory-postgres-failures.check.mjs`
exhausts a disposable PostgreSQL pool and checks the waiting operation in the
top error banner, Postgres settings, and Shared stores diagnostics. It releases a
connection before a second wait expires and verifies the recorded acquisition
time. It retains screenshots and the observed diagnostic records.

`node --test scripts/factory-postgres-lifecycle.check.mjs scripts/factory-postgres-boss-messages.check.mjs`
uses disposable PostgreSQL databases to check query counts during attempt
admission, progress, and completion, and verify that Boss still finds pending
requests and recipient history among previously answered messages.

`node --test scripts/factory-postgres-flow-annotations.check.mjs` checks that
the Flow sidebar reads annotations, references, and memberships for 246
visible issues in two PostgreSQL queries and returns the same data as the
per-issue reads.

`node scripts/flow-browser.mjs --workspace-header` opens all project tabs, a
published report, an issue folder, and an issue detail in a disposable Factory
project. It checks where the content starts and observes an issue title update
through the open page's automatic refresh. It saves `workspace-header-proof.json`
and screenshots of the rendered views.

`node scripts/flow-browser.mjs --closure-review` exercises the daily Review
tab in a disposable Factory project. It closes issues on two UTC dates,
reopens with a comment, checks independent review status, and verifies that the
reports survive permanent deletion. It also checks that the outstanding child
proof checkbox and label share a row in Close. It saves `closure-review.json` and
screenshots. The `closure-review-after-retro` PR repair check runs Close and
Retro before Review so the Issues tab also loads the open Retro follow-ups.
The Boss batch included issues check also races Permanent Delete against a
storage lock after rewind and on an ordinary issue. It checks the failure on
the initiating page, repeated confirmation while blocked, recovery from a
confirmed migration and persistence after reload. Run
`node --test scripts/deletion-gate.check.mjs` for lock ownership and replacement races.

The `closure-review-flow-browser-2b` repair check runs Retro and Review in their
shard order. It retains the archive response and permanent deletion assertions.
`node --test scripts/closure-review-tutorial.check.mjs` exercises the
interactive walkthrough in a separate disposable project.

`node scripts/flow-browser.mjs --home-closure-activity` checks the Fixed closure
totals, point labels and processing minutes against a set of saved issues. It
hovers a day on both plots, opens its details with the keyboard, and compares
the linked number of an existing issue with the plain number retained after
deletion. It saves the observed values and a screenshot.

`node scripts/flow-browser.mjs --boss-batch-included-issues` opens a Boss batch
directly and compares every visible issue link with its saved membership. It
checks contribution PR buttons and menus with one, multiple, and zero
associated issues. It follows the last membership link to the regular issue,
checks its delivery PR, and verifies that Name and Parallel lane appear only
on the regular Merge block. Saving another batch Merge setting preserves
both stored values. It saves the observations in
`boss-batch-included-issues.json`.

`node scripts/flow-browser.mjs --inbox-execution-status` compares the Inbox icon
and label with the opened issue before selection, after selection, and after
reload. It checks keyboard focus, hover, queued Run and Merge slots, and live
delivery of an integrated Boss contribution. Each Inbox row must expose a named
link to its issue. The PR repair check runs shared navigation, Investigate, and
Inbox drag first. When earlier scenarios leave more rows in the Inbox, the
status check uses **Show more…** to reveal the link. The check saves the observed
statuses, source commit and tree, and browser environment in
`inbox-execution-status.json`.

`node scripts/flow-browser.mjs --folder-issue-progress` opens a folder with an
active issue and an idle issue. It observes the spinner on the active row and
its removal in the open folder when activity ends. The check saves
`folder-issue-progress.json` and screenshots of both states.

`node scripts/flow-browser.mjs --sidebar-multi-drag` opens a disposable Factory
project and checks Shift-click, Control-click, and selection clearing while a
separate issue stays open. It checks canceled and rejected drops, retries a
partially completed folder move, and verifies both issues attach to the same
master. It saves the observed selections and destinations in
`sidebar-multi-drag.json`.

`node scripts/flow-browser.mjs --permanent-delete` uses disposable issues and
an S3 transport fixture. It holds the issue tombstone and the S3 response
independently. The scenario checks that acceptance closes the confirmation
and hides the issue before the tombstone commits. While Actions shows each
delayed phase, it saves a local note and opens an unrelated issue. It verifies
completion, a visible S3 failure on a second deletion, and retry of the failed
object. It retains `permanent-delete.json` and screenshots.

`node scripts/flow-browser.mjs --folder-delete-selection` checks action
availability as selection changes, cancellation, keyboard access to blocked
reasons for active work and workspace cleanup, and the exact confirmation list.
It checks the saved reports after deleting a proposal and an open backlog issue
from the same selection, including a proposal that becomes busy while the dialog
is open.
The fixture gives each deletion up to 60 seconds to complete and refresh the
folder. It checks the exact result before opening the blocked reason by
keyboard. On failure it retains the disposable project for diagnosis, since
cleanup could collide with a deletion still in progress.
It also deletes a selected master and sub-issue together, preserves an unmanaged
checkout, and deletes an open issue from its own page. The disposable browser
fixture saves `folder-delete-selection.json` and screenshots of the review and
result. `node scripts/flow-browser.mjs --project-issues` also verifies that bulk
deletion of a progressed master removes its managed worktree and branch.

`node scripts/flow-browser.mjs --project-night` opens planning from the Night Run
draft and a folder toolbar. It uses a fixture provider across two folders,
checks split-view controls, then interrupts Apply after the Master and
dependency are saved. Retry keeps both IDs and saves an idle draft. No live
model is used. The report deletion check also returns to Night Run from an
issue preview while its live snapshot is pending, using the visible header tab.

`node scripts/flow-browser.mjs --ci-part=1b --project-discuss --pinned-chat-composer`
checks pinned drafts and routing across project, issue, folder, and Night Run
chats. The pinned composer scenario measures the Project Discuss sidebar at
default and expanded composer heights, including a narrow viewport, and checks
the issue layout while the composer stays pinned. It records those bounds in
`pinned-chat-composer.json`. It waits for Night Run tabs to become enabled after
the planner opens before switching runs by keyboard.
The Project Discuss check also opens Boss Chat and confirms that a merge
request and the Boss's reply stay in the transcript after removing the issue
from the queue refreshes the chat.

The `project-discuss-note-fixture-polling` PR repair check runs Project Discuss,
issue disposition, and paused Inbox Discuss in the order used by Merge
compatibility. The Boss sidebar fixture yields between note writes so the
running browser can continue to read server health and heap usage. Before
comparing the sidebar with the chat index, the check waits for the index to
include the last fixture note.
The wheel check runs at the initial five-row height, where the pending note chats
overflow, before the resize checks expand the list.

`node scripts/flow-browser.mjs --project-discuss-folders` creates one issue
folder with **New folder** and another through a chat turn with a fixture
provider. It checks both folders in the Discuss sidebar, compares their
inherited settings with the project settings, and creates an issue in each
without reloading the page. It saves `project-discuss-folders.json` and screenshots.

`node scripts/flow-browser.mjs --boss-batch-queues` opens The Boss with two
batches. It checks that the strip above the queues scrolls horizontally at a
narrow width and shows the newest batch on the left. It checks every visible
entry and status in both queues through joins, status changes, and departures.
While the page stays open, it checks the blocking operation, elapsed queue time,
and timestamp as slot ownership changes, then checks that wait details clear
when the slot is granted. The check saves the layout and queue observations in
`boss-batch-queues.json`.

`node scripts/flow-browser.mjs --boss-conversation --ai-text` follows coordination
links from Project Discussion, Issue Discuss, and Night Run to their exact Boss
replies. It checks the fixed title and compact replies, scrolls in both directions
while the transcript refreshes, and verifies that both merge notices link the
batch name and issue number to the batch issue. It opens the PR link in both
notices for a two-issue batch. The PR page is a browser fixture. The run also hovers over a Discuss
reply and checks the order and behavior of its message actions. It saves
`boss-conversation-proof.json`, `ai-text-controls.json`, and screenshots.
The Boss conversation check opens an issue chat while Flow owns the issue,
reads its Boss and Fixer history, and checks that sending is blocked until the
lock clears.

`node scripts/flow-browser.mjs --issue-discuss --project-discuss` checks chat
times and day dividers across local midnight in Los Angeles. The issue chat uses
a UK locale and Project Discuss uses a US locale. Both checks verify the first
divider, Yesterday, Today, a date change in UTC within the same local day, and
the placement of each time opposite its sender icon. They save
`issue-discuss-calendar.json`, `project-discuss-calendar.json`, and screenshots.
If the final fixture message fails to appear, the command log includes the
viewer URL, connection status, Discuss error, rendered message IDs, and page errors.

`node scripts/flow-browser.mjs --issue-annotations` checks both sides of an
issue dependency and review hold, their reference counts, and clearing those
references. It checks that Enter opens Annotations and Home returns to Request
on an attached sub-issue. The `flow-investigation-after-annotations` PR repair
check runs the annotation scenario before the investigation flows and reports
each result by name. The annotation scenario waits for the live issue snapshot
before counting Blocked badges in the issue heading, sidebar, and master’s group.
It records a version
requirement on an old runner, after restarting at the same revision, and on a
runner at the required revision. The check uses
disposable Factory processes and retains the observations in
`issue-dependencies.json`. The temporary runner checkout and its installed
dependencies stay outside the evidence directory.

`node --test --test-name-pattern='late provider output' scripts/flow-executor.check.mjs`
delivers response fragments during connection shutdown and after completion.
The completed investigation response must keep its original bytes and checksum,
so Generate report can verify and reuse its findings.

`node --test scripts/boss-auto-restart.check.mjs` runs the restart lifecycle with
disposable listeners and Git checkouts. It verifies manual and automatic
restart requests, the admission check for an existing Run reservation, and
saved Flow progress after the replacement verifies its identity. The Update
cases use a local upstream and check that an unchanged revision stays running,
a newer revision loads, and paused Flows and approval waits survive.

`node scripts/flow-browser.mjs --investigation-reports` checks retained Markdown
and HTML reports in the actual reader. The editorial HTML fixture checks embedded
styles, mobile width, hidden mobile navigation, scroll restoration, retained and
missing evidence links, blocked scripts, and blocked external resources. It uses
saved fixture content, not live model generation, so it does not establish that a
model follows the report design prompt.

`node scripts/flow-browser.mjs --investigation-flows` runs the inquiry and output
blocks with a fixture provider. It creates two approval-needed issue records and
checks the links on the published report's Created issues tab. The next run links
to matching work. Switching to that run keeps the tab selected and displays its
empty state. The browser allows 45 seconds for
Run again to finish the inquiry, both output blocks, and session finalization.
During Run again the browser fixture lets the Boss Run dispatcher inspect the
Create Issues ticket before admission. The investigation must wait for its own
attempt and retain the second report.

`node --test scripts/discussion-evidence.check.mjs` checks temporary discussion
protocol configuration, complete context/input references above the provider
limit, small follow-up messages, and cleanup that preserves the project. It uses
a disposable provider process; it establishes read-only/never-approve settings,
not actual OS sandbox enforcement or live model availability. The same suite
checks that Request clarification disables shell tools, starts outside the
project, and retains complete wording above 16,000 characters inline. It checks
oversized-input rejection before dispatch and bounded failure diagnostics for
provider startup and generation timeouts, without retaining prompt or provider
text. The timeout fixture advances a mock clock; it measures no live latency.
`node --test --test-name-pattern="Retro reads|Retro links" scripts/flow.check.mjs`
checks linked-thread ordering, unavailable history and complete oversized retro
evidence. The initial message stays below 16,000 characters; the referenced files
retain beginning, middle and end, matching digests and survive session closure.
These fixtures start no live model or production retro.
`node scripts/flow-browser.mjs --ci-part=2 --retro-report` retries a failed
Retro, checks that Cleanup removes the fixture checkout, and opens each retained
follow-up from the closed issue report. The Boss Run queue check verifies that
reconciliation keeps a queued internal retry owned by the current session and
discards it after that runner restarts. The opted-in closure test in
`scripts/flow.check.mjs` finishes Retro while a view is loading and checks that
the older view keeps recovery controls unavailable until a fresh view arrives.
`node scripts/discussion-evidence-provider.mjs` separately checks the configured
live provider against a disposable Git repository and a linked input above the
provider text limit. It verifies actual native file/history reads and retrieval
of a middle marker, retaining command observations under its printed temporary
path. It does not test OS write denial or run a production retro.

`node --test --test-name-pattern='manual branch update|oversized input' scripts/flow.check.mjs scripts/flow-executor.check.mjs`
reproduces Update Branch being blocked by an uncertain Work attempt. It checks
that an active provider blocks the update and a confirmed idle provider permits
it while retaining the failed attempt and recording reconciliation. It also
checks recovery of retained oversized rejections, refusal when a receipt exists
or the request cannot be confirmed, and rejection of new oversized input before
provider dispatch.

`node --test --test-name-pattern='large source issue history|retained source publication|Retry replaces' scripts/flow-executor.check.mjs`
checks small inline source context and large source history supplied by file
reference. The large-history fixture exceeds the provider limit before the fix;
the bounded request retains the full report in a file with a matching digest.
The Retry scenario verifies a new conversation is created for a confirmed
rejected first input instead of resuming a thread with no persisted history.

`node --test scripts/github-call-history.check.mjs` checks individual GitHub
CLI request traces, including pagination, failed status, pending state, and
credential exclusion. It checks the 30-entry limit, durable totals across
processes, and a reset while a call is running, using disposable state.

`node --test scripts/diagnostic-activity.check.mjs` checks attribution across a
resumed Codex conversation, repeated inputs, failure and store timings, durable
counts beyond retention, reset with a turn in flight, and quota
windows for ChatGPT versus API key sessions. It starts no model turn.

## Persisted formats

When Factory drops support for a persisted format, require a regression
that starts the normal live server with only the previous format and exercises
its consumer. Include replacement, rollback and retry. Calling a converter
directly or seeding its output cannot establish upgrade compatibility.
For delivery settings, run `node --test scripts/factory-startup.check.mjs`
and the Work and Publish regression in `scripts/flow-executor.check.mjs`
with `--test-name-pattern=number_2`.

## Commands and evidence

The Verify workflow runs factory checks in **Non-browser tests 1** through
**Non-browser tests 3**. **Non-browser tests 4** runs the app tests and build. Boss batch,
restart, repair and delivery checks lead the third shard so failures in that area
appear early in a smaller, isolated run.

Verify requires the Factory browser smoke check and the Timey browser check.
The Factory smoke opens the workspace, checks that opening starts no work, and
captures an issue from a folder. The required `test` job verifies that both smoke
scenarios passed on the exact candidate.

The **Factory browser regression** workflow runs all six Flow shards
independently on each push to `dev`, including merges. It tests the combined
commit on `dev` and reports its own results. The Verify checks still gate staging
deployment. For a replay, manually dispatch the regression workflow on the
branch you want to test. The suite IDs map to these runner parts.

| Suite                      | Runner part              |
| -------------------------- | ------------------------ |
| `flow-browser-1-workspace` | `--ci-part=1a-workspace` |
| `flow-browser-1`           | `--ci-part=1a-inbox`     |
| `flow-browser-1b-project`  | `--ci-part=1b-project`   |
| `flow-browser-1b`          | `--ci-part=1b-issues`    |
| `flow-browser-2`           | `--ci-part=2a`           |
| `flow-browser-2b`          | `--ci-part=2b`           |

The original `--ci-part=1b` selector still combines both groups for ordered replays.
CI runs Project Discuss through Storage separately from AI text through Request
so each group has its own browser and 20-minute command deadline.

Run `node scripts/verify.mjs --stack-browser-parts --base <revision>` to
require the six ordered shards locally. A shard stops at its first failing
scenario. Count only observed failures. The result and timing files label
Playwright timeout errors as `timeout` and other exceptions as `error`.
A timeout points to the wait that expired. Use the trace and server log to check
whether the action completed late or never reached the expected state.

Each hosted regression shard uploads `verify-browser-timings-<suite>-<attempt>`
with the tested revision and tree, dependency and browser install durations, the
shard's elapsed time, and scenario offsets, durations, and outcomes. The runner saves at scenario start and end
outside Verify's disposable checkout. A partial record keeps earlier timings and
leaves the active scenario's duration and outcome empty if Verify stops it at
the command deadline. A canceled GitHub job can prevent the upload. The first
scenario offset measures browser-runner setup. GitHub job step timestamps
provide additional job boundaries. See
[Investigate's Actions reader](factory-ui.md#factory-credentials) for readback.

`node scripts/flow-browser.mjs --ci-part=1b --ai-providers --project-settings --boss-auto-restart --asset-storage`
replays the Settings sequence. The Asset Storage check holds the first page from
each S3 fixture store, reopens the panel, and requests a refresh while the scan is
held. It verifies both requests share one scan through the end of pagination.
The early PR check also replays the Git snapshot ref-directory failure. It checks
that a metadata read succeeds when another snapshot's cleanup prunes the ref
directory during creation.

Verify installs the pinned Chromium build using the hosted runner's system libraries.
The Chromium install repair check replays the setup step with a simulated apt feed outage.

The Timey browser job runs `node scripts/verify.mjs --ci-suite timey-browser --base <base>`.
It uses disposable PostgreSQL accounts to check that only a designated signed-in account sees the Factory link. It opens the matching Factory at a dynamically assigned port, shuts that server
down, and checks that a different project's Factory cannot make the link return.
The account fixture keeps Vite errors in the logs and disables the development
overlay so a connection reset during reload cannot block the account menu.
The job retains `timey-factory-return.json` with the tested commit, tree, and browser
observations. The aggregate check verifies the artifact hash and its commit and tree.

Grouped Merge receipts keep the original Work verdicts with their scope and
tested tree, plus each candidate browser replay in execution order. To bind a
focused command to a particular child, list the matching `focusedTests` argument
array in that child's Work verdict. A legacy Work command without a per-child
mapping is shown as a shared replay. Close keeps the earlier verdict and clears
its outstanding check when a passing replay matches the delivered commit and
tree and covers the child's declared commands. Shared and partial checks keep
the uncovered requirement visible. A verified repair artifact can include
`subIssueProof` observations by child ID. Use `nextAction` to identify the
behavior a partial observation leaves outstanding.

Close and Retro also use a focused Merge repair without a browser replay.
Factory checks the repair commit and tree, verifies the retained repair
index, result, child proof and command logs, and matches observations by
child ID. The original Work verdict stays visible. Focused observations
leave independent browser and live checks open. A passing fixture run with a
dirty parent checkout stays in the repair history with that qualification.

Close skips instructions to record browser evidence or test how Factory
classifies replay requests. Quoted inputs to classification tests create no
browser requirement. A direct request to run a browser check after
merge or verify a historical replay still requires matching evidence, even
when it comes before or after a classification assertion in the same sentence.

The dependency queue browser check saves screenshots
in `.issues/evidence/dependency-queue` when run alone. During focused replay it
writes them to `TIMEY_FOCUSED_TEST_OUTPUT` with a ZIP archive and the tested
revision, tree and file digests in `focused-browser-results.json`.

Merge retains a timing record with the candidate and target revisions, CI run
and attempt IDs, and repair attempt and turn IDs. It measures target refreshes,
observed CI queues and execution, failure evidence collection, repairs, and
merge confirmation. The queue interval starts at GitHub's workflow creation
for an initial run. The execution interval spans observed jobs. The record
labels missing endpoints and unattributed time, and counts overlapping
intervals once when reconciling total elapsed time. Retro links to this record.
Retro summarizes unchanged queued requests with a count and the first and last
poll times. It retains blocker changes, the grant, and unknown intervals.

When a connection interruption pauses Merge, Retry links the CI jobs already
observed for the same PR, head, and comparison target. It validates retained
failure output against the current run attempt and its saved digests before
reuse. The timing record shows the failed checks' completion time, when
Factory collected their evidence, and when it handed off to the repair worker.
When the job completion time is unavailable, the record shows an unknown
interval. Retry timing covers only the period within that attempt.

Run `node --test scripts/checkpoint-close.check.mjs` to check review and
manual Close before and after restoring a Work checkpoint. Both require GitHub
to return the requested PR number, the configured source repository and the
saved issue branch. The restored checkout supplies Git objects and may use a
different branch. Only proof for the delivered tree counts as current.

Run `node --test scripts/delivery-summary.check.mjs` to check how Merge and
Close report PR #668’s replay. Each failed command links to its retained log.
Only checks without a matching result on the delivered tree appear as missing.
The fixture uses the recorded revisions and a disposable log. For Boss deliveries,
the last verified pass or failure for the command on the delivered tree takes
precedence over passing Work proof. The browser check opens the selected failure
log in both Merge and Close and checks that a later pass removes both links.

The focused Merge and Close executor checks exercise target drift, retrieval of
the replay log by hash, and a Close with no rerun. The PR #141 regression fixture
uses the recorded Git identities and reconstructs the evidence structure with
disposable verdicts and command logs.

Locate controls by a stable ID or action attribute. Scope repeated controls to
their view and record ID. Wait for the view to be ready before calling
`readyControl`, which reports missing, duplicate, hidden, and disabled controls
with their selector, action, and view. Supply the record ID where applicable.
Keep an explicit wait for a later state when the control depends on an
asynchronous transition.

When copy is part of the requirement, set up the fixture in the expected
locale, locate the control by its stable selector, and assert the exact text
or accessible name. Include the expected and actual values in the diagnostic.
Keep assertions for issue wording, notes, and other fixture content.

`node scripts/flow-browser.mjs --inbox-details --manual-close --local-notes`
uses a disposable project to exercise playback, block Details, the Close menu,
and contextual note recommendations.

`node scripts/flow-browser.mjs --merge-target-update` runs the Merge control for
fixture PRs on a disposable Git remote. It records local conflict repair,
a conflict-free update, and target drift after readiness. It checks that each
candidate is pushed before readiness and that rejected pushes stop Merge.
It also opens the full logs for a known Merge error and an unfamiliar Update
Branch error. The scenario saves commit identities, command order, and log
details in `merge-target-update.json`. The fixture simulates GitHub responses
and supplies a candidate check that verifies a clean worktree containing the
target commit. Merge reads PR metadata before fetching the target. Readiness and
test-merge requests follow publication of the reconciled candidate.

`node scripts/flow-browser.mjs --project-issues` exercises the Flow Issues queue
and archival of saved issues.

`node scripts/flow-browser.mjs --manual-close` checks the Resolved view's
filtered Select all, cancellation, and both closure actions. Submitting Close
dismisses the dialog while the save is in progress, and another Close waits
for that request. It checks the saved Fixed decisions and Retro choices and
confirms an unselected issue stays open.

`node scripts/flow-browser.mjs --artifact-cleanup-actions` holds a Flow block and
artifact cleanup open in a disposable project. It checks the header and Action
list during the overlap and after a mocked S3 deletion, then saves
`actions-menu-artifact-cleanup.json` with the observed values.

`node scripts/flow-browser.mjs --request-save` holds Request clarification after
saving Your words on an existing issue. Rename, Close, Stop, and the editor remain
usable while clarification runs, and the wording survives completion and reload.
A rejected save retains the editable draft. The focused `flow.check.mjs` tests
check acknowledgement after admission, synchronous input validation, retained
background failure, and the existing awaited Request result.
The focused shared-store check in `project-stores-flow.check.mjs` verifies that
the same save persists the wording and admits clarification when the Request
definition has changed.

`node --test --test-name-pattern='confirmed coordination writes' scripts/project-stores.check.mjs`
uses the real record provider and makes subsequent reads of each written operation
unavailable. Opening, updating, and confirming must still return the committed
records, and confirmation must release its claim. This checks unnecessary remote
read dependencies, not live Git latency.

`node --test scripts/artifact-working-set.check.mjs scripts/folder-view-snapshot.check.mjs`
checks an artifact working set above the former entry limit and shared folder
discovery within one view, with fresh discovery on the following view.

`node --test scripts/idle-view-work.check.mjs scripts/clean-environment.check.mjs`
checks unchanged display reads, changed file generations, staged flow priority,
caller isolation, evidence resolver changes, and fresh evidence actions. Environment
checks retain per-command filtering while avoiding repeated Git-name discovery.

`node --test scripts/store-snapshot-scope.check.mjs` checks overflow decoding
through pinned Coordination and Issue readers, artifact relocation identity,
concurrent scope isolation, scope completion, and fresh mutation authority. Its
disposable Git fixture counts remote lookups while decoding several overflow
records. It makes no production requests.

`node --test scripts/store-atomic-publication.check.mjs` checks the single-store
report transaction, retained history and confirmation, replay, ownership, migration,
concurrent revisions, and uncertain replies with disposable stores.
`node --test scripts/approval-refresh.check.mjs` checks selected approval admission,
full and selected refresh overlap, cold initialization, and direct controller
freshness. Its HTTP fixture checks a peer update without reading unrelated reports.

`node --test scripts/store-atomic-flow.check.mjs scripts/flow-save-git.check.mjs`
checks idle flow saves against claims, migration seals, changed revisions,
concurrent saves, and uncertain replies. The real Git fixture reorders
investigation outputs while retaining attempt bytes. It counts remote-head
checks and pushes for small flows and flows with overflowing history, verifies
the saved results, and checks fresh peer reads and idempotent retries. All Git
remotes and artifacts are disposable. These counts measure store operations,
not live GitHub response times.

`node --test scripts/closure-menu.check.mjs` holds a shared-store refresh while
opening the Close menu through the real HTTP route. The menu must return saved
issue context without waiting for that refresh. Confirming closure still waits
for fresh authoritative state. Confirmed report writes and recovered publications
refresh only the selected issue, without rereading unrelated histories or dropping
other saved issues. The dialog shows loading feedback when context
is pending and keeps confirmation disabled if loading fails. These checks never
close a live issue or launch work.
The HTTP action regression also requires exactly one shared refresh before
dispatch and verifies that direct controller calls retain their own fresh read.
Close and Reopen each publish one authoritative report with its destination,
retain decision history, and preserve the prior report when publication fails.

`node --test scripts/flow-delivery.check.mjs` checks publication against a
GitHub-observed destination commit absent locally. A disposable SSH transport
serves a local Git repository. Publish fetches the missing commit without changing
the issue commit or files, pushing, or creating a PR. The fixture uses no live
GitHub credentials or network requests.

`pnpm run test:stores` includes the `storage-profiles-*.check.mjs` fixtures. They
check metadata-only registry activation, pinned destination pairs, profile edits
and retirement, local and remote mode validation, inherited folder settings,
issue-owned artifact routing, failed and resumed group moves, nested immutable
snapshots after source storage becomes unavailable, and bounded catalog cutover
with long histories. Move receipts retain copied artifact ownership per issue so
deleting a child can release its exclusive evidence while preserving shared proof.
The Issue-store-only move regression makes unrelated retained payloads unavailable
and forbids artifact reads and writes when the Artifact destination stays fixed.
It checks report history, destination readback, released claims, and same-ID retry.
`node scripts/flow-browser.mjs --stores` drives the profile selectors, saved
destination readback, settings, bulk moves, interrupted moves, outages and recovery
using disposable stores. It also checks progress during resumed moves and clears
storage errors when navigating to a different issue. These checks use no live model
or cloud publication.

`node --test scripts/github-refresh.check.mjs scripts/store-runtime.check.mjs scripts/project-stores-flow.check.mjs scripts/factory-env.check.mjs`
checks idle reads after a simulated day without remote refresh, explicit refresh,
retained observations across observer recreation, failed refresh without automatic
retry, operation-time rejection after an external merge, and credential reuse.
Shared-store checks retain fresh mutation admission and coalescing. The fixtures
use disposable stores and injected GitHub responses, with no production requests.
`node scripts/flow-browser.mjs --block-inspection` checks that navigation and idle
polling send no automatic block mutation or explicit remote refresh request.
A live update preserves the request draft and keeps controls usable. The check
also confirms that the Codex request popup opens below its trigger without moving
New issue and closes when toggled. It saves `automatic-flow-refresh.png`,
`codex-requests-popup.png`, and `automatic-flow-refresh-proof.json`.
`node scripts/flow-browser.mjs --master-issues` opens a master with two sub-issues,
checks their title alignment and the header controls, and uses Tab and Enter to
open the nickname editor. It saves
`master-issue-header.json` with the rendered styles and action results.
The `--storage-status` browser scenario separately checks unavailable storage,
automatic recovery, and preserved drafts through injected responses.
`node --test scripts/store-records.check.mjs` also traces Git process launches
while reading several prefixes from one pinned snapshot. It checks one tree
listing and bounded content batches, Unicode values, sorted results and caller isolation.
`node --test scripts/factory-refresh.check.mjs` holds an open-block request while
clicking another issue. The new issue must render before the earlier action
finishes, and its view must survive the earlier action's response.

`node --test scripts/flow-progress.check.mjs` checks interleaved issue output,
workspace updates, timing, terminal results and concurrent-edit protection.
`node --test --test-name-pattern='manual operation displays live progress' scripts/project-stores-flow.check.mjs`
checks live manual Update Branch summaries and steps, stable timing for repeated
steps, input and stopping guards, and retained progress after completion. It holds
a disposable operation open and supplies progress events without a live provider.
`node scripts/flow-progress-benchmark.mjs PATH` compares the previous and current
progress-save and group-eligibility paths over five alternating runs. Its
disposable project contains 27 issues and two output streams. The JSON at `PATH`
retains HTTP index latency, callback time, exact persisted output bytes and errors.
This isolates local server work and does not measure model or GitHub latency.
`node --test scripts/flow-view-settings.check.mjs` checks that each view uses its
own folder settings snapshot, issue overrides stay separate, edits appear in the
next view, and started work retains its frozen settings. The folder-settings
checks also reject grouping after its preview's settings change.

`node scripts/flow-browser.mjs --github-issues` creates both folder types through
the sidebar, reads their `folder.md` files, and checks the mixed folder list,
GitHub icons before repository folder names, the repository link below each
GitHub folder title, status indicators before GitHub issue titles, and the
GitHub logo after the title. It compares approval and pause indicators on both
issue types. It expands an indented GitHub folder, opens the full Factory issue
page with Flow, Chat, Start, and Open on GitHub, and returns to the folder. It uses fixture GitHub
responses for refresh, edits, and moves. The scenario also changes the GitHub
body and comments while the issue is open and checks the inputs retained by Start
and Resume. It verifies hover reveals sidebar shortcuts, then hovers the row
again after scrolling Play into view before clicking it. The focused GitHub
workflow fixture covers refresh failures, closure,
comment ownership, and progress on a repository issue with no GitHub Project.

`node --test scripts/factory-postgres-github-claims.check.mjs scripts/github-ownership.check.mjs`
races two PostgreSQL runners, verifies stale-owner rejection and covers
recovery of existing GitHub branches.

`node --test scripts/github-workflow-queue.check.mjs` races manual Start and
automatic route playback in separate Factory processes against one GitHub claim
fixture. It verifies one admitted attempt, retention through a pause and a
process killed with SIGKILL, exact confirmed recovery, and release after completion.
`node --test scripts/github-issues-client.check.mjs` checks the GitHub request
protocol for acquisition and release, including a false success response and
a stale recovery.

The folder deletion check in `scripts/flow.check.mjs` exercises the shared chat
tools against a disposable project, including blocked removal, stale review,
and the assignment guard while the directory moves to a fixture Trash location.
`scripts/project-discuss-provider.check.mjs` verifies folder creation tool
registration and conversation handoff, as well as folder removal tool
availability on a retained Discuss thread. The `project-discuss-folder-tools`
PR repair check runs these cases before the broad suite. `scripts/project-discuss-tools.check.mjs`
lists folders with a binary Git diff larger than the normal command buffer.

`node --test scripts/factory-server-control.check.mjs` checks that Factory Pause
survives replacement of the server process and allows chat requests across
issue, project, report, temporary, and coordinator conversations. Its HTTP Discuss
regression drains queued prompts through an injected provider while Factory is
paused and another action is running. It starts no live model work.
`node --test scripts/boss-run-queue.check.mjs` lets an active block finish while
Factory is paused, reopens Factory, and verifies that Play fills two Run slots
from the retained requests. It also verifies that Play leaves unstarted backlog
issues untouched. The queue header browser scenario uses **Start** to request a
Run slot and checks that cancelling the request removes the tile from the header.
The `queue-header-tooltip` repair check compares the tooltip with the tile's
accessible description on hover and keyboard focus. Each interaction checks the
same batch, status and position while the elapsed time can advance.
The saved checkpoint regression checks that Run usage drops when a Flow waits
and another issue takes the freed slot.
The `--inbox-discuss` browser scenario waits for Factory to acknowledge the pause
before sending through Project Discuss. Its repair check runs the preceding Discuss
and Night Run scenarios in the same browser session.
The `--project-discuss-disposition` scenario delays the new-conversation
request until the initial read displays an older conversation. It verifies
that the new conversation uses its own model and can complete the first
issue action.
The Flow browser suite checks that the runner holding the active Work claim can
resume playback and that Factory Pause still prevents dispatching the next block.
It also checks that the open page disables Resume once Work finishes while Factory
is paused. The focused Flow service test waits for Work to start before pausing
Factory, then verifies that the pause notifies watchers
after Work completes.

`node scripts/flow-browser.mjs --investigation-reports` checks retained report
reading and discussion. Its draft-restoration regression holds the discussion
response and dispatches a reader scroll before releasing it. The reopened draft
must retain its text; `report-draft-restore.json` records the observed value.

`node --test scripts/ai-text-bro.check.mjs` checks bro skill loading, a separate
read-only rewrite, invalid input and provider failure.
`node scripts/flow-browser.mjs --ai-text` and
`node scripts/flow-browser.mjs --issue-discuss` check message actions in Project
Discuss and Issue Discuss. They check hover Copy, the clipboard contents from
the message menu, and the Bro request and result for the selected reply.
The AI text scenario also checks original text restoration, hovered-field
dictation, and the text controls on Automate me messages and editable drafts.
The fixture injects model output and speech recognition.
Live model quality and physical microphone recognition are not measured by it.
The Factory refresh browser scenario checks that incoming AI text still follows
the reader at the bottom. View rendering mounts text controls before restoring
scroll, focus and selection so their layout is included in that restoration.
The AI-controls scenario recreates its Discuss service before installing its
provider so earlier browser scenarios cannot supply its response text.

`node --test scripts/flow-delivery.check.mjs` checks that no-change publication
stops before pushing or creating a PR, including already delivered candidates and
empty commits. `node scripts/flow-browser.mjs --no-changes` drives the no-change
Publish preview, Cannot Reproduce suggestion, cancellation and explicit closure
in a disposable project. It saves `no-changes-close-offer.png`; no live issue is
closed and no GitHub publication occurs.
The no-change and folder-settings scenarios use `withBrowserScenarioFixture`.
It snapshots executor and provider state, Git configuration, and lifecycle files.
It waits for execution and cleanup tasks, including tasks spawned by completion,
before restoring the snapshot after success or failure.
Run `node --test scripts/flow-browser-scenario-fixture.check.mjs` for injected
failure and chained-cleanup coverage with both existing and absent configuration.
Run the scenarios individually with `--no-changes` and `--folder-settings`.
Run `node scripts/flow-browser.mjs --no-changes --folder-settings` together.
Add `--reverse-fixture-scenarios` to run folder settings before no-change publication.
Run `node scripts/flow-browser.mjs --no-changes --sidebar-scroll` and repeat
with `--reverse-fixture-scenarios`. The sidebar check creates and removes its
overflow issues both before and after no-change publication activates the
Issue Store.
The main browser workflow intentionally shares state between checks and does not
use this boundary. Independent scenarios opt in at their exported entry point.
The missing-lifecycle browser scenario removes the disposable project's lifecycle
file before opening settings, even when earlier scenarios initialized it.

`node --test scripts/flow.check.mjs scripts/flow-delivery.check.mjs` checks the
merged-issue lock, preserved definitions and attempts, external merge observation,
restart persistence, editable unmerged/local issues, and historical Fixed acceptance.
The branch-reuse checks in `scripts/flow.check.mjs` and
`scripts/factory-strategy.check.mjs` verify that older PRs cannot be discovered as
delivery for a later issue, while an explicitly linked PR remains available.
`node scripts/flow-browser.mjs --merged-issue` checks the transition after a GitHub
merge, including recovered Publish PR and Merge cards, preserved attempt history,
and hidden Resume and blocker controls. It opens Work attempt history to read an
earlier error and checks that the banner stays hidden on reload and after Close.
It drives direct HTTP
guards, bulk preflight, history after reload, Close, Cleanup and the
deferred reopen guard in a disposable project. It saves a screenshot and
`merged-issue-readonly.json` under its reported evidence directory and starts no
live model work.

`node --test scripts/shared-issue-claims.check.mjs scripts/shared-issue-queue.check.mjs scripts/shared-issue-atomic-archive.check.mjs scripts/source-issue-separation.check.mjs`
uses independent clones and a disposable remote. If Work ends before the executor starts, the two-clone test reports the saved attempt summary. It checks same-issue exclusion,
unrelated claim races, exact-owner release, unknown push outcomes, atomic report
checkpoints, local file preservation, and legacy cutover guards. The direct status
case refreshes another runner while preserving source HEAD, source tracking refs,
staged index, source status, and unstaged files in both checkouts. The source
cutover command is repeatable and refuses unpublished report bytes. The commit
guard preserves alternate-index semantics. These tests start no production work.

`node scripts/flow-browser.mjs --actions-menu` holds two FlowService executions
with an injected executor, expires the page session, and opens the actions menu.
The menu renews its session and shows both open rows and their Flow output links.
The check compares the header and the Boss Run queue while idle, active and full.
Only the queue shows Run capacity, including unlimited capacity. The menu
shows the checkpoint reason for the action that released its slot. The check verifies the Boss batch name
fits on one line, elapsed time
refreshes in place, the six icon buttons have accessible names, and keyboard
focus is visible. The open menu removes completed work. The disposable fixture
saves screenshots and `actions-menu-proof.json`
under its reported evidence directory. It starts no live model work.

`node --test scripts/fallow-css-reset.check.mjs` runs the pinned Fallow CLI and
the unchanged strict audit policy on a CSS reset. It also adds an actually unused
selector and confirms that the same policy blocks it.

`node --test scripts/branch-repair.check.mjs` checks isolated repair candidates,
retained progress, approval, stale source and environment files, tampered patches
and check evidence, Stop, restart visibility, and bounded provider repair with
injected model and check responses. It preserves staged and uncommitted edits.
`node scripts/flow-browser.mjs --branch-repair` drives the real issue-page button,
red check-failure state, progress after reload, candidate diff, and explicit
approval in a disposable checkout. It holds an automatic issue refresh and
checks that one click opens Fix Branch, then releases the refresh before
accepting a repair command. It waits for the injected repair worker to save
progress before reloading and checks that the reopened dialog shows that output.

`node --test scripts/block-skills.check.mjs scripts/flow-folder-settings.check.mjs`
checks per-block defaults, personal/project extensions and explicit skill choices.
`node scripts/flow-browser.mjs --block-skills` checks alphabetical ordering,
missing-skill setup, and persistence of No skill and copied user skill selections
in the graph picker in a disposable project. It also checks that the Work
extension starts as a copy of the active Markdown and that saving and reopening
the user file applies its edited prompt.
`node scripts/flow-browser.mjs --sidebar-markdown --float-note` checks Tab
indentation and focus retention in the Markdown and note editors.
`node --test --test-name-pattern='a Flow Markdown block skill' scripts/flow.check.mjs`
checks per-block skill overrides on capture, export, rebuild, and removal.

`node scripts/flow-browser.mjs --ci-part=1b --activity-indicators --chat-progress`
checks retained issue and project chat progress. It refreshes an unsaved issue
conversation note, checks that the draft survives, then submits it and verifies
the saved message. The fixture saves an assistant reply and emits the same Flow
change event that a saved Flow update sends to the browser. The PR repair check
replays the preceding settings and activity scenarios before running this check.

`pnpm run test:factory:env` checks project `.env` credential loading, exported
environment precedence, and idempotent setup that preserves unrelated values and
rejects invalid PEM input before writing. It uses disposable directories and keys.
Each test clears and restores the inherited GitHub App environment so the runner's
credentials cannot replace the fixture values.

`pnpm run test:project-discuss` checks saved project conversations, immutable
message settings and attachment copies, explicit queue/Stop/Retry behavior,
native tool and permission ownership, skill invocation policy, and guarded
Home/issue dispatch in disposable projects. `pnpm run test:project-discuss:browser`
checks that Home opens without a selected issue or a Branch Fix control, then
drives Home/Discuss navigation, retained drafts, Markdown, model/effort and skill
selection, Tab acceptance, downloading retained attachment copies, queued edits and Stop.
It also holds draft saves while sending a prompt and clicking a suggestion to
check that the animated dots and disabled controls appear before submission.
The clarification dropdown offers setup while the fixture omits `grill-me` and
removes the option when refreshed discovery finds the skill.
It also checks opening a long conversation after delayed history and image loading,
reloads, returning to Discuss, and preserving manual scrolling through a polling
rerender. It retains those observations in `project-discuss-scroll.json`. Dictation
uses an injected speech recognizer in this scenario. The browser check opens the
tooltip by hover and keyboard focus, checks the browser's platform labels, and
checks the default label on a simulated alternate platform after its composer
loads the model options. It uses the microphone button and both shortcut modes
to enter text with the injected recognizer and verifies that a failure after an
interim result restores the draft. It also
checks that a disabled shortcut disappears from the tooltip and
that spoken send submits only for a final "go" with a nonempty prompt.
After an empty "go", the check waits for the save response matching the
conversation and "Explain go in this code". It verifies the saved text and
reloads the same conversation to confirm the draft remains unsent.
`project-discuss-dictation.json` retains the observations and provider submissions.
`node --test scripts/discuss-dictation-restart.check.mjs` checks the draft and
caret when a final result arrives during Stop. It restarts immediately and after
the draft saves, then repeats dictation and moves the caret deliberately.
Real dictation requires browser speech recognition and microphone permission.
On-device recognition also needs a browser language pack. Timey saves no audio.
The Discuss scenario also opens enough conversations to overflow at desktop and
narrow widths. It checks container bounds, hidden scrollbar styles, and scrolling
to every tab, saving the observed styles, widths and visibility in
`project-discuss-tabs.json`.
The Discuss scenario saves `project-discuss-styles.json` beside its screenshot.
It records the source commit and each rendered message's top and bottom border
styles and widths, so divider checks can use observed computed styles.
The production closed issues are reserved for the user's own archive test and
must not be used by these checks.

`node scripts/flow-browser.mjs --interface-state` checks expanded tool activity,
editor size, drafts, caret and scroll preservation through refreshes, same-tab
navigation, and reload. Before exercising Back, it waits for the Home panel to
be visible. It checks that an idle issue sends no snapshot or UI
source requests after its initial loads and the live stream's catch-up read.
The idle window keeps the stream open and gates delayed fixture notifications.
The background fallback reads a local snapshot, and later edits exercise live
notifications. The scenario drags a real selection
across an issue refresh and checks the copied clipboard text. After each rename
it waits for a snapshot with the new title and for the title to render before
checking the selection. Different requests
and new tabs retain independent state. The fixture uses disposable conversations
and issues and starts no model work.
`node --test scripts/interface-state.check.mjs` reproduces the original Discuss
collapse and checks selection through growing and replaced activity.

`node scripts/flow-browser.mjs --project-discuss` drives a long transcript with
wheel input, streamed paragraphs, and a delayed reply image. It records the
bottom distance and visible message position in `project-discuss-streaming-scroll.json`.

`node scripts/flow-browser.mjs --stalled-flow-action` checks that a withheld Flow
action response refreshes the issue and re-enables its controls without
reloading or resubmitting the action.

`node scripts/flow-browser.mjs --project-navigation` checks the full-width header,
the order and destinations of the project tabs, and the shared Factory controls.
It measures desktop tab centering, Admin placement, the Git hash and settings
gear, and the two monitors on the second row.
It checks that the Discuss tab has an accessible name and displays the Project
chat icon.
It saves desktop and narrow
screenshots alongside the measured layout and navigation in `project-header-proof.json`.
The focused server-control test checks that Pause and Restart stay disabled until
the initial server status initializes the header controls.
The navigation fixture temporarily initializes queue configuration, waits for a
successful Issues queue response, and unloads the page before restoring configuration.
Run `--ci-part=1 --project-navigation --sidebar-labels` together to check sidebar
label styling and verify that visiting Discuss leaves no browser console errors.
The sidebar labels fixture seeds a saved Flow issue, installs the human-input
helper, and verifies the queue response and issue row when opening Project Issues.
Run `--ci-part=1b --ai-text --interface-state --stalled-flow-action --sidebar-labels`
to check the sidebar labels after the preceding chat, refresh and action scenarios.
Cleanup retries a storage seal refused because of a pending write. It still
requires confirmed deletion before the scenario passes.
`--ci-part=2 --capture-folder-issue --closed-destination` checks that closed
flows open and refresh with Destination aligned to the bottom at both tested heights.
`--ci-part=2 --capture-folder-issue --save-request-route --stop-work` checks that
the running block stays centered when the workspace header changes height after reload.

`node scripts/flow-browser.mjs --project-investigate` checks that Investigate
follows Discuss in the header. It measures the investigation workspace below the
header, switches to Discuss and back, and opens a block in the restored
investigation. It saves the observations in `project-investigate.json`
and captures screenshots before and after switching tabs.

`node scripts/factory-project-account-browser.mjs` starts a disposable Timey
instance and Factory server. It opens every project tab at 390px while Login is
visible, signs in through Timey's existing form, opens Account, and signs out
from the header. The reported evidence directory contains desktop and narrow
screenshots and `project-account.json`.

`pnpm run test:project-home` checks project investigation capture, selected-branch
execution, automatic follow-up approval and retry, historical closure statistics,
project-scoped Automate me history, retained conversations, and reviewed skill
application in disposable projects. `pnpm run test:project-home:browser` drives
the actual home page and dialogs, including custom history duration, discussion,
Run, findings, draft edits, Apply, reload, and narrow layout with injected models.
The Project Home browser check waits for the archive deletion response, then
checks the displayed result and confirms that the report and selected branch are gone.
The factory and Flow aggregate checks include these scenarios. Live provider
availability remains a separate check.

The investigation checks also cover create-only navigation, one-time and reusable
runs, immutable run history, per-run destinations, fresh defaults and branch tips,
source-preserving temporary snapshots, success/failure/Stop cleanup, and direct
archive/restore. Shared-queue checks retain report freshness, protected claim
release and ordinary closed-issue behavior. Chrome drives the shared investigation
page, historical result selection and Archive/Restore using injected responses.

`pnpm run test:flow` checks flow records, cancellation, exact candidate evidence,
publication, and guarded closure in disposable projects. `pnpm run test:flow:browser`
drives the real flow page and HTTP routes with an injected executor. Its results,
logs, screenshots, and fixture stay under `.issues/evidence/flow-browser-*`. These
checks establish UI and protocol behavior, not live model or GitHub execution.
Use `pnpm run test:flow:browser --block-deletion` for the isolated click-selection,
confirmation, keyboard safety and persisted block-removal scenario.
Its fixture identifies added blocks by their new IDs so it deletes the intended
Advice blocks regardless of their insertion position.
Use `pnpm run test:flow:browser --issue-results` to check result placement below
the issue banner, independent playback status, and hiding empty results.
Use `pnpm run test:flow:browser --human-input` for required-review instructions,
PR links, sidebar and block indicators, persisted requests, explicit Continue,
and the distinction between human input and technical failure. The fixture
injects review readiness and an open PR response for the merged-issue guard; it
performs no live GitHub review or merge.
Run `node scripts/flow-browser.mjs --native-agents` to check the issue's
**Permission required** notice. The browser reviews a fixture command with
disposable GitHub branches and checks that Decline and Escape keep it paused.
Only approval of the current command reaches the waiting executor. The fixture
records simulated writes and makes no GitHub requests.
Use `pnpm run test:folder-settings:browser` for the isolated folder settings,
repair, search, grouping eligibility, and selected Open or Closed bulk actions.
The fixture injects AI responses and execution, and uses disposable reports.
The aggregate factory and browser scripts include these checks.
Run `node scripts/flow-browser.mjs --sidebar-scroll` to check both scroll modes
in two issue folders at desktop and narrow widths. The fixture checks the
default toggle styling, whole-column scrolling, repeated **Show more…** reveals,
pointer resizing, and distinct settings and heights after refresh. It retains
screenshots and `sidebar-scroll.json`. The `--project-discuss` scenario checks
that enabling list scrolling still works alongside the Chats disclosure.
For the isolated investigation follow-up review, run
`node scripts/flow-browser.mjs --investigation-followups`.
`node --test scripts/flow-followups.check.mjs` checks reviewed creation, lineage,
restart/replay, partial failures, and changed findings with disposable reports.
These checks inject proposal responses and create no issues in the live queue.
For an installed Chrome when the Playwright Chromium cache is unavailable, run
`TIMEY_BROWSER_CHANNEL=chrome pnpm run test:browser`.

Run `node --test scripts/fixer-browser.check.mjs` with PostgreSQL tools
(`initdb`, `pg_ctl`) and `zip` on PATH and Chrome installed. The check creates a disposable
PostgreSQL cluster and routes Factory's database connections through a local
link it can cut after a durable commit. Boss restarts the Factory process while
that link remains down. Chromium checks both Fixer chats across the restart,
Boss's replies and delivery queue, and the Work, Merge, approval, Pause, and Stop
controls. The test prints the location of `proof.zip` under `.issues/evidence/`.
The archive contains the Playwright trace and PostgreSQL operation records
with the checkout commit and tree. Run it on a clean committed checkout for
delivery evidence. Boss retains the focused replay archive with its digest,
scenario, commit, and tree. The child’s Close evidence requires the retained
archive to match its recorded digest.

Run `node --test scripts/fixer-recovery-delivery.check.mjs` on a clean committed
candidate with a tree that differs from its parent. The check runs the same
PostgreSQL recovery through the Boss replay runner, opens the retained trace
and operation records, and checks the child Close proof with the ZIP present,
missing, and replaced.

`node scripts/flow-browser.mjs --connection-recovery` checks expired sessions and
recovery after a lost action response in Flow with a disposable issue.
It waits for initialized controls and the pause request before dropping health
responses, then checks the selected issue, saved pause state and single dispatch
after recovery in the same page. The action uses a click because its deliberately
lost response can reset the checkbox before reconnection restores the saved state.

For default [draft PR handoff](issue-delivery.md#default-draft-pr-handoff), attempt
relevant checks once per changed candidate and retain failures or unavailable
checks as such. They do not block the handoff or trigger a repair loop. Passing
verification, fixed closure and the explicitly selected verified-delivery route
retain the gates below. A handed-off assignment may contain incomplete code;
never describe that result as verified implementation.

Factory protocol fixtures use `factoryGitFixture` to stage project and Inbox settings
before their initial commit, so later queue reads preserve the clean source tree.
Deployment and restart fixtures copy `factory/system` with the server scripts.
Deployment timeout tests advance the fixture clock after observing the expected
readiness failure from a real localhost listener.
The project Issues browser scenario waits for store registration before importing
its fixture reports and refreshing their display rows together. Archive
and deletion still go through the live UI and stores.
The legacy UI rendering fixture loads all inline scripts in document order,
including both the embed setup and the application script.
Chat startup tests use disposable project settings and wait for actual request
dispatch before advancing their mocked timeout.

Use pnpm and the checked-in `pnpm-lock.yaml`. `.nvmrc` pins the local runtime;
`package.json` declares supported Node versions and the pnpm version in
`packageManager`. Run `pnpm install --frozen-lockfile` in a clean checkout.

The local issue helpers are a pinned development dependency packaged in
[`vendor/`](../../vendor/README.md). The relative `.agents/skills/issues` link
resolves through that installed package; verification and CI require no personal
skill checkout. Its original human-input protocol and integrity manifest are
unchanged. Install the frozen dependencies before running factory checks.
Symbolic links remain in the exported snapshot and audit scope; their link
metadata is not passed to the formatter, which rejects symbolic-link paths. Changed
regular target files retain their own formatting checks.

| Command                             | What it establishes                                                                                                    |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `pnpm run test:browser`             | Headless Chromium interactions against candidate UI assets with disposable data; retained logs and screenshots         |
| `pnpm run test:factory`             | Ledger, live UI/CLI boundaries, verifier dispatch/isolation, and audit-result checks using disposable Git repositories |
| `pnpm run typecheck`                | TypeScript compiler result; report existing failures explicitly                                                        |
| `pnpm test`                         | Mock-backed Vitest behavior; recorder CSVs and backups use per-test temporary directories                              |
| `pnpm run build`                    | Production compilation, not runtime or device behavior                                                                 |
| `pnpm run audit:diff -- --base REF` | Fallow audit on changed files in an exported working snapshot (same new-only gate as other checkpoints)                |
| `pnpm run audit:step -- --base REF` | Required audit before declaring an implementation step complete, even without a commit                                 |
| `pnpm run audit:staged`             | Exact index snapshot audit; unstaged fixes cannot hide staged findings                                                 |
| `pnpm run verify -- --base REF`     | Changed-file formatting and Fallow gate the browser, Factory, type, test, and build checks                             |
| `pnpm run format-check`             | Repository-wide formatting, including inherited drift                                                                  |

Vitest runs in Node by default. Tests that render components or exercise browser
event subscriptions opt into jsdom in the test file. Each file declares the
mocks it needs. The recorder CSV test creates its own temporary directory and
removes it even if an assertion fails.

Boss batch Retry exercises the repair and merge path with both reusable evidence
and a missing browser artifact. The suite receipt tests in
`scripts/boss-batch.check.mjs` check evidence completeness, log integrity,
attempt identity, and runtime identity directly against saved reports and files.

`verify` exports source into a disposable local clone, shares installed dependencies
only when lockfiles match, and deletes the clone afterward. Each command prints
START, streams child stdout and stderr into the console while also retaining
them in the evidence log, and emits a periodic running message during
silence. Every verification command, including CI, has a 20-minute deadline;
a heartbeat never extends it. Failed commands print their complete diagnostic output in a CI log group; Node test failures print the full final failure section, including assertions and source locations. Retained artifacts keep the complete command log.
The verifier prints its summary path on a separate line. When stdout and stderr overlap, Factory reads the final summary marker and checks that the path belongs to the checkout’s evidence directory.
Per-command logs are readable before completion; summaries retain the
original pass/fail and separate audit-channel assessment. Evidence stays under
`.issues/evidence/` with a JSON summary and per-command logs. Preserve relevant
results in the tracked effort plan before a fresh-worktree handoff. Reports identify
base and snapshot mode; a failed or unavailable check remains a failure/blocker.
The aggregate verifier invokes `pnpm run test:factory` inside that export so its
factory coverage follows the package entry point. A factory failure fails the
aggregate result while the other required checks still run and report separately.
Stacked Work runs the same Factory browser smoke scenarios as Verify.
Final Boss batch verification checks listener startup first. After startup passes,
it runs the targeted browser preflights in separate output directories, with
one worker per three available CPUs and at least one worker. A failure stops
new preflights. Verification waits for active checks to finish and keeps their
evidence before reporting the failure. All preflights must pass before delivery.
The browser fixtures use local Git remotes and simulate GitHub behavior.
The included-issues scenario in the broad suite seeds its 101 contributions
in bounded store transactions.
The Boss batch delivery and recovery cases run in
separate Node processes in the aggregate suite. The original
`scripts/boss-batch.check.mjs` entry point still runs both groups and accepts
the saved focused test patterns.

When a shared PR resumes Merge, Factory can reuse the completed full local suite
from a valid attempt on that same PR. The lead, members, selected commits and
required checks must match, along with the candidate commit, tree, target,
runner and environment. Factory checks the summary, logs and browser artifacts
again. Missing or changed evidence requires a fresh run. Member checks,
GitHub checks and merge approval remain separate.

For final Boss batch verification, the first completed actionable failure saves
its log and a report with the tested commit, tree, and target. Factory can start
one repair from that report while the original suite continues against its
exported source and dependency copies. An execution preflight or listener
diagnostic prevents a repair handoff. Permission text inside an assertion dump
stays part of the test failure evidence. The original suite retains its full
report. Checks that finish during repair stay with that suite in the repair
history. After the original suite and repair finish, Factory replays applicable
focused checks and requires full verification of the repaired candidate before
publication.
`node --test scripts/flow-stacked-master.check.mjs` covers Night Run repairing
a failed GitHub check and resolving a target conflict during Stacked Master
Merge. Both cases check that the full suite passes on the updated candidate
before it is pushed and the run continues. The target-conflict fixture commits
with `git commit --no-edit` to preserve the `Merge-Conflict` trailer prepared by Merge.
It also covers retrying Stacked Work after merging the current delivery target
into a stack with a child that was detached before integration.

The Flow **Verify** block can check saved, uncommitted source changes. Its
verification and step audit must report the same snapshot tree. The source
check records symlinks by their link targets and accounts for deleted files.
Update Branch fetches the starting branch before recovering a pending merge, then
checks that the issue branch contains the fetched commit. Its focused executor
checks cover retaining staged resolutions as upstream advances and restarting an
untouched merge against the latest upstream while preserving an untracked draft.
If conflict resolution
returns without resolving the files, the error includes the worker’s explanation
or decision request. Other Git operations
remain blocked. The issue header shows a red Merge in progress menu while Git
has a pending local merge. Its Abort merge action checks the observed merge and
requires an idle issue. A new Merge run also aborts a pending local merge once
before synchronization; subsequent repair steps preserve their own merge state.
`node scripts/flow-browser.mjs --merge-recovery` checks the control through reload
and abort using a disposable real conflict. Publish PR requires a clean commit.
Merge syncs the issue branch with Destination, checks local formatting and Fallow
against that revision, and pushes the candidate after its focused checks pass.
GitHub checks and reviews apply to the exact PR head.

For focused `node --test` failures, Merge uses the reported assertion to
request a repair and keeps the redacted log as evidence. Simulated permission
and network diagnostics in test output do not block that request. A failed
launch or an explicit listener, permission or connection error stops the check.
`pnpm run test:factory:merge-diagnostics` exercises dispatch, rechecks,
approval, Resume and repair limits with disposable repositories.

In a Merge attempt, open **Artifacts** and inspect **Merge timing** to see
candidate verification, repair handoffs, publication and push results, GitHub
readiness, and confirmation. Each observation carries its attempt and, when
known, the candidate commit and tree, related repair turn, or CI run and attempt.
The observed total counts overlapping intervals once. Incomplete intervals
and time outside observed phases appear as unknown. CI queue time requires
a recorded queue start and the first job start for that run attempt. A required
job can have a measured duration while its workflow interval is still open.

`node scripts/flow-browser.mjs --merge-repair-rounds` runs Merge on a disposable
issue, opens the repair history, and retries the block. The check compares the
counts, chronological attempt dividers, suite start times, failed test names,
and opened output. It holds the history request open and checks that the issue
and its Merge controls are already available. After retrying, it opens
**Full output** and checks the blocked attempt's summary, check log, and repair
result. It saves the observations with the candidate commit, tree, and browser
environment in `merge-repair-rounds.json`.

Merge writes `merge-timing-live.json` in the attempt's local evidence directory
as it observes phases, starting before Boss admission. It retains the runner
startup revision, the observed candidate, and the stage and code of a store
failure even if Coordination is unavailable. Retry starts a new timing record
and references the previous attempt. It leaves the original phase boundaries
intact, including operations with no observed finish. When Retry observes the
exact published candidate, it can close a pending publication wait using the
saved start and the new acknowledgement. The interval identifies the runner
revision that observed each boundary. When a restart confirms
that the linked PR already merged, recovery attaches the receipt and timing to
the interrupted attempt before saving its result. It reuses matching local
evidence and leaves unobserved timing intervals unknown.

Retro links each Merge attempt’s timing and PostgreSQL diagnostics in
`mergeTimings`. Open the file linked by `storeFailures` to compare operation
names, pool counts, wait times, and coordination receipt matches. A missing
record does not rule out a database failure. Retro marks unavailable evidence
and keeps the attempt’s timing link separate.

Run `node --test scripts/retro-store-failures.check.mjs` to check a recovered
checkpoint followed by a blocking timeout and verify that Retro excludes
records from other attempts.

The retained Merge timing artifact records dispatch, the first Merge command,
and any observed Run queue wait. It records contribution queue entry and Boss
admission separately from the wait to regain Run capacity. For a shared PR,
`shared-receipt-wait` measures the follower's polling until the leader's receipt
arrives, polling is cancelled, or the group fails or pauses. The subsequent
`run-resume-wait` measures the wait to regain Run capacity. A Run wait before
attempt entry is outside the attempt's elapsed time. The first runner observation of a completed CI workflow
records the provider's latest observed job completion when available. It is
separate from readiness polling, readiness waits, and resumed merge
confirmation. Delivery receipt construction and persistence have their own
intervals.

The timing artifact distinguishes the last observation, export, and Flow
attempt end. Artifacts and Retro show the timeline through attempt end with the
evidence upload and shared outcome confirmation retained with the attempt. The shared operation
receipt gives the confirmed outcome and timestamp. A separate runner observation
closes the confirmation interval when the runner receives the response. Open
or missing boundaries remain unknown, including any gap before attempt end.
Boss delivery timing links the contribution PR and merge revision to the final
batch issue, PR, and target merge revision. The slot interval runs from the
start of the contribution's Boss slot wait to the recorded grant. The
batch-to-target interval uses the two PR merge timestamps. Each duration is
unknown if either boundary is missing. The contribution's saved trace has an
open delivery interval. The final batch's trace and delivery receipt report
the intervals for each included issue. The timeline displays these delivery
intervals with their contribution and receipt identity. Attempt elapsed time
covers the current attempt's observations.
The Boss delivery queue shows the current owner or blocking operation, elapsed
time since queue entry, and the last recorded change in the wait. The elapsed
time advances while the queue is open. An older queue entry may have no recorded
change timestamp.
When a final batch fails local verification before it has a PR, Merge retains
the verification failure and its evidence without requiring PR metadata.
When Merge disconnects after GitHub has landed the linked PR, opening the issue
reconciles the saved result and releases the interrupted runner's claim.
`node --test scripts/project-stores-flow.check.mjs` checks both an already
saved Merge receipt and a fresh GitHub observation for the correct destination.
The focused Boss batch Merge outage check in `scripts/boss-batch.check.mjs`
interrupts Coordination during a running suite and opens recovery from a
replacement runner. It checks receipt priority, an already landed batch,
claim release after verified interruption, and claim retention when the
outcome is ambiguous or the operator has paused or stopped Merge.
Run `pnpm run test:factory:retro-recovery` to reproduce #523. A temporary
report claim prevents Cleanup from starting after Retro confirmation. Fixer
keeps continuation pending across restart, respects Pause, and checks the saved
closure on Play. The test requires one unchanged Retro and one Cleanup attempt.

Run `pnpm run test:factory:restart-boundary` for the
[restart suite](../../scripts/restart-boundary.check.mjs). Each case exits a
child process in a disposable project and opens a replacement Factory against
the same stores. The four interruption points are external success before
return, local result before evidence upload, failed confirmation with a saved
Fixer assignment, and committed finish before acknowledgement. The suite
uses simulated PR, turn and archive providers and local issue capture.
It counts writes and checks the original attempt, claim and finish receipt
after four recovery passes. A held claim with no finish is a failure for
matching success. Changed evidence, Pause and Stop must prevent replay.
The approval probe supplies a needs-approval issue at restart. Recording an
already completed operation must never authorize a subsequent block.
The additional Retro case interrupts follow-up capture before filing is saved.

Use `pnpm run test:factory:recovery-safety` to run the restart suite together
with the [confirmation races](../../scripts/recovery-confirmation.check.mjs).
Each race restarts a disposable Publish after the simulated PR write, inspects
the original claim and PR, then changes one record immediately before the
atomic finish. The approval and observed PR are versioned fixture records
supplied through `recoveryChecks`. These cases exercise the store contract.
Production recovery reads the provider twice and compares the outcomes.
The atomic finish checks the flow, claim, operation intent, catalog, playback
and, when stored with coordination, the issue report revision. Remote providers
do not participate in this transaction. A remote change after the last read
cannot be ruled out by these store tests.
Even restoring the original value must invalidate an older inspection.
Rejected finishes must preserve the current claim and original flow without
a receipt or another write. An unchanged replay must yield one confirmed finish.

Run `pnpm run test:factory:provider-window` for the
[provider races](../../scripts/provider-window.check.mjs). These restart a saved
route, then change the provider's answer after inspection and immediately before
the real atomic commit. Each stale case requires the original running attempt
and claim, no finish receipt, no downstream execution and no completed closure.
The paired controls require one finish and normal continuation. All cases count
writes, including a two-child capture where only the last proposal changes.
The [recovery design](../plans/provider-confirmation.md) describes the outstanding
remote guarantees.

The [Fixer regression](../../scripts/fixer.check.mjs) for Boss batch #526
interrupts an artifact upload before confirming the original finish receipt.
It covers the original batch route and a saved Investigation route with the
original Merge in history. Fixer restores the batch route from its creation
receipt, retains the original Merge result and evidence, and respects its retry,
approval, Pause, and Stop controls.
When a confirmed interruption leaves a Merge repair with partial tracked edits, Retry
checks the retained repair against the issue commit, staged and unstaged edits,
PR head and target revision. The repair worker continues in the original
conversation with the recorded repair turn and failed CI run. The focused
`node --test --test-name-pattern='Merge Retry checks interrupted repair context' scripts/flow-executor.check.mjs`
check uses real Git edits and fixture provider responses. It checks successful
resumption and confirms that unrelated edits, a moved PR head and a changed
target each block recovery and preserve the edits.

Verify starts the app tests and build, nine Factory jobs, Terraform
and PR repair planning together. The planner needs the candidate files
and Git history for path comparisons, so it omits historical file contents.
Once planning finishes, nine repair jobs fit alongside the first eleven jobs on
a pool of 20 runners.
The remaining two Factory jobs and both browser jobs start when the
app job finishes, even if it fails. They stay out of Boss contribution runs
when the app job is skipped.

Node splits the sorted Factory file list across eleven jobs with `--test-shard`.
Renaming an entry file changes its placement. Check the job timings after
adding or moving files, especially when two long suites land on the same runner.
Boss delivery, Boss recovery, Flow delivery and Factory UI each use two entry
files. Flow executor and stacked master use three each.
Running the original files still runs every case.

Verify schedules long repairs first using [measured serial runtimes](https://github.com/ohthepain/timey/actions/runs/52775422944).
It estimates six seconds for unknown named replays and 27 seconds for unknown
unfiltered commands. Unfiltered commands such as browser replays get three
times their measured or estimated duration because they occupy all three
worker slots. Stacked replays get 40% extra weight because
they use the runner alone. This leaves room for short commands after the
faster stacked replays that [finished early](https://github.com/ohthepain/timey/actions/runs/52793408689).
These estimates only affect placement. A runner
installs Chromium unless all its commands use known non-browser Factory tests.
Each job runs up to three named commands concurrently. Stacked replays use the
same three entry files with the recorded filter and expected cases. They use
the runner alone because each can launch three workers. Browser
commands run separately. Early checks require the repair jobs to pass
and combine their coverage for Fallow. Factory jobs convert their coverage
in parallel and preserve the original report order and source positions in
a V8 file. The aggregate job uses the raw reports if conversion fails.
The required `test` job passes
after all suite jobs pass and their evidence matches the same Actions revision,
base, and tree.
An unsuccessful suite leaves its diagnostics in its own artifact. The `test` job
reports failure after recording timings, before downloading or uploading an
aggregate bundle. Successful suites still contribute to the verified candidate's
combined evidence.
Factory can start repairing a failed Verify job while the other jobs are still
running. It checks the job's PR head and workflow attempt, then collects the
completed job's diagnostics and any available suite artifact. Pull-request runs
are grouped by candidate revision so publishing a repair leaves the older run's
jobs running. The merge still requires the protected `test` check for the
candidate being merged.
**Re-run failed jobs** reuses passing results and evidence for the same
candidate. A new commit starts a new verification run.

Factory Merge waits 15 minutes by default after pushing the candidate or first
seeing pending checks. Each completed Verify suite adds five minutes once for
that PR head, up to 30 minutes from the start of the wait. If GitHub's Verify
workflow is still running Early checks for that head at the initial deadline,
Factory adds 15 minutes once. Factory refreshes the PR and its checks once more
when the deadline expires. Pending checks still block merge. The timeout does
not cancel GitHub jobs.

`node --test scripts/strategy-provider-diagnostics.check.mjs` checks that
Factory preserves the request ID on a GitHub GraphQL query error and marks it
retryable when GitHub CLI omits the HTTP status. Explicit authentication,
permission, and validation responses remain terminal.

For a PR repairing a failed verification check, add one version 2 JSON file
per check in `.github/pr-repair-tests/`. Record the check's `name`, the full
`command` argument array in replay order, and a `source` object with string
`checkout` and `tree` fields from the failed run. Include `runId` and `jobId`
for a GitHub job or `attemptId` for a Factory attempt. Independent files let
branches add checks without writing over one another's source details.
Work and Merge accept saved repair commands for Node tests, Flow browser
scenarios and version 2 Work checkpoints. To record a pnpm check, wrap it
in a named Node test and save a command such as
`["node", "--test", "--test-name-pattern=^Typecheck the project$", "scripts/admin-repair.check.mjs"]`.
For a Node command with a test-name filter, record every expected case's exact
name in `expectedTests`. This array applies to single and grouped checks. Early
checks require a passing case result for each name before printing the record's
pass marker.
During Work and Merge, affected verification runs the `retro-merge-retry`
record with a 120-second deadline. Only a subprocess deadline can trigger one
fresh run of that record alone. The verifier checks the exported commit and
index tree before replay and before accepting the result. A failed case,
cancellation or failed cleanup prevents recovery. Every required name must pass
in the replay. The affected compatibility log retains a `RETRO` JSON line per
attempt with case times, heartbeat gaps and Git events. Match Git starts to exits
by `sid` within an attempt. An unmatched start has no recorded finish.
Direct Merge still uses the record's optional deadline.

Merge compatibility checks select TAP on the replay command line and remove
inherited Node reporter and destination options from that replay. Other Node
options remain available to the tests. Verification likewise replaces inherited
reporter options when it assigns reporters for its own per-case results.
Test workers remove those options from the environment they pass to child
processes, so nested Node suites cannot overwrite the outer suite's results.
`pnpm run test:pr-repair` runs checks by name and stops at the first failure.
Early CI selects changed repair records and checks whose Node, Vitest or
standalone browser test file changed. Shared Flow and verification runners
serve many unrelated checks. Their saved sequences run when the record changes.
The version 1 manifest follows the same rule. Run `pnpm run test:pr-repair:control`
to check selection against the historical Boss batch replays.
The `flow-route-start-pause` repair check holds Request through the Start response
and observes Work start and route pauses before checking the block order.
The `boss-batch-f0a33c34-factory` repair check covers Close with older batch
delivery records and with an out-of-date target checkout. The hosted supervisor
fixture waits until the web process installs its shutdown handler before the
Factory process exits.
The `boss-batch-queued-merge` repair check waits for the second Merge to report
that it is queued before checking the saved queue and allowing the first Merge
to finish.
Work and local branch verification use the candidate snapshot index to select
records whose manifest or test file changed. They validate replay arguments
and run the required named Node cases before the delivery suite. Local verification
runs up to four affected records at once. Node starts a worker per test file,
so each record reserves one CPU slot per file. A record larger than the CPU
budget runs alone. Among records that fit, those with more expected cases
start first to reduce the wait at the end. Each keeps
its own timeout, output and expected cases. Retro candidate recovery runs alone.
For a shared PR with multiple members, Merge keeps the passing preflight
summary and log digests for that attempt. The full suite rechecks the commit,
tree, comparison base, tools, execution settings and ordered repair records.
Each record keeps its position, source, command and required case names even
when two labels match. The full affected log includes the original output and
marks reused records. Missing or changed proof runs the checks again. A Retro
record that used candidate recovery runs again under the ordinary suite reporter.
Saved reporters keep their own command and case checks.
Argument errors and missing cases have separate diagnostics, even when Node exits zero
after running only the remaining cases. Browser sequences and nested Work
checkpoints run through the delivery checks.
For a failed formatting or Fallow checkpoint, a version 2 record can replay
`node scripts/verify.mjs --work-checks --base <full failed base SHA> --checkpoint-only`.
The replay keeps the failed checkpoint's base, formatting, installation import
check when applicable, and strict Fallow audit. Other saved PR repair checks run
through their own records.
Merge preflight and CI accept the same checkpoint command. If the replay fails
or is interrupted, the Merge blocker and repair request include the replay name,
the observed phase and outcome, and a link to the retained replay log.
For an independent Boss batch, Merge fetches a missing sealed tip from its
integration branch before ordering contributions. When Merge resumes in an
already prepared checkout, it also checks for the sealed tip before isolating
a failed check and fetches it if missing. A newer branch head must
contain the saved tip. Only the sealed contributions enter the candidate.
The repair worker uses the final candidate
checkout. Factory resolves the worker’s relative evidence paths in that checkout.
During Merge repair, run named failures on the repaired commit before command-only
failures and saved Work checks. If GitHub supplies only job output, use Node
failure locations in tracked check files and match the test name literally.
For a nested Node failure, both repair selectors run the top-level parent
shown in the spec report. Factory records each failed child’s full path from the parent
to the child. The replay must report one pass at that path. A passing sibling
with the same name cannot cover a skipped, missing or ambiguous result.
Factory accepts a saved `[null, name]` only when the name occurs once in the
replay and passes at the top level. Selection marks an unresolved nested
failure as `[null, null, name]` so a name filter cannot hide the ambiguity
and substitute a top-level pass. Run `node --test scripts/nested-node-replay.check.mjs`
to check both paths.
A repeated failure stops that revision. A pass still requires the remaining
Merge checks. Replay saved focused Work checks on the repaired candidate
even when the blocker has no reusable focused command. Compatibility checks run
through the candidate preflight and are not replayed a second time as standalone
focused checks.
Focused Merge replays match each expected browser case against the scenario
name after the `PASS browser scenario:` reporter prefix. The replay check for
the Boss Inbox sequence verifies that all four selected cases are recorded as
passing by name.
For a version 2 record that needs a longer browser replay, set `timeoutMs` to
an integer from 120000 to 240000. The default is 120000.
Use `node scripts/flow-browser.mjs --timers` for the isolated attempt
timer scenario. Repair workers reproduce the named failures, include necessary
predecessor scenarios, and return after focused proof so GitHub can check the repaired commit.
The Run again repair record replays the investigation reports and controls
scenarios before the investigation flows scenario in part 1a.
The `--issue-blocker-retries` scenario waits for the prior attempt to release
the issue, then refreshes the browser snapshot before the Block retry submits
its revision. The repair record replays the preceding part 1a scenarios in order.
The `--closure-review` scenario waits for the archive request to complete before
checking the confirmation in Project Issues and deleting the archived report.
The `--issue-nicknames` scenario starts part 2a and waits for Issue store setup
before importing the existing report without a saved nickname. Its observation
records the source revision, tree, and browser environment in `issue-nicknames.json`.
The `--project-discuss` scenario checks that resizing Recent Chats leaves its
width stable as the sidebar crosses its overflow threshold. The sidebar reserves
space for classic scrollbars so the same assertions apply on Linux and macOS.
The `--live-verification` scenario fills Run capacity before the second inquiry
and checks that its queued Run request produces a new completed attempt with
the proposal before reviewing permission.
When the PR repair plan includes the `flow-integration` suite, its named repair
cases run first and the six shared checks follow in their recorded order. The
shared plan lives at `scripts/flow-integration-tests.json` so it travels with the
installed Factory server and is also available to the CI runner.
The `--local-notes` scenario checks that the restored draft has its outline
while the initial issue response is still pending. The
`--inbox-execution-status` scenario reads each icon's shape and color together
from the current document so a sidebar refresh cannot invalidate the sample.
Before pushing a refreshed candidate, Merge runs a focused CI preflight against
its fetched destination. Merge selects checks from changes on both sides, the
last failed CI jobs observed during repair, and retained PR repair records.
Changes to Boss startup, Run admission, or Flow server controls select the
retained Pause and Restart outage check. It requires both local controls to
remain available without any Coordination store reads or writes during startup
and local control requests. The Merge fixture changes Boss startup and records
the outage check failing before the first push and passing on the repaired revision.
Verification changes exercise the Early checks snapshot. Browser checks use the
saved scenario selections and CI shard, which runs them in the shard's original
order. A named Node command must report a pass for every expected case.

For a changed recovery or verification file, Merge can reuse the file's
result from a plain focused Node run in the same checkout. The clean commit,
tree, target and environment must match. Merge checks the saved log and result
digests and requires complete Node test counts for the grouped command.
A failed file still blocks Merge and links to the original output. Missing or
uncertain evidence triggers a fresh run. Repair manifests and CI snapshots
still run independently.

The preflight report records the candidate commit and tree, comparison target,
command, elapsed time, and result. A focused browser failure retains the
assertion, browser trace, and fixture server log with the result. Merge stops
before pushing a failing candidate and runs the preflight again after repair.
Protected GitHub CI is required for delivery of the pushed commit.

A named Flow browser check can include one `--ci-part` flag to use the same
fixture setup as that GitHub job.
`node scripts/flow-browser.mjs --ci-part=2 --edit-destination --issue-playback --issue-header-close`
checks the graph-scoped Destination control, the hidden header action after
playback, and Cleanup for a separate open issue. For a suite-wide locator
migration, retain the affected full shards on the baseline and final trees
alongside the focused replays.
The `--work-markdown` scenario retains separate valid-reload and invalid-warning
traces. Each includes the commit and tree, runner versions, exact command,
elapsed time, preceding scenarios in execution order, and the first missing
event from the override write through the UI assertion. If a preceding scenario
fails, retain `results.json` with that failure and the scenarios that ran before
it. Replay the recorded predecessor sequence when isolating a Markdown timeout.

If the timeout around target update and Work start recurs, retain `results.json`
and `browser.log.json` for the failing shard and the focused replay on the same
clean tree. Use the timestamps on action requests, responses, and Work execution
to locate the first phase that failed to advance before changing any wait.
For the non-browser check named `a suggested target update precedes Work in the
graph and route execution`, retain the failing shard output and the output of
the same check alone on that tree. Its test diagnostic records runner versions,
commit, tree, and elapsed time around Play, target update, and Work.
`node scripts/flow-browser.mjs --ci-part=1 --inbox-flow` checks Inbox dates,
statuses, folder ordering and block drag in isolation. It waits for the live
issue view before reading the footer dates and for both issues before checking
folder order. It scrolls the target block into the graph viewport before
measuring the drag, then checks the projected order, saved revision and
connections after reload.
Include `--stores` when reproducing browser failures after storage activation;
an isolated legacy-storage run does not establish that the store-backed case
passed. `--proposals --delayed-delete` holds a proposal Delete request for 16
seconds. The shared action helper allows 60 seconds for mutation responses and
still checks their actual status and result. CI prints failed checks and browser
scenario names directly from the retained verification record.

To verify an update, open the latest **Update Branch** attempt in Flow. Confirm
that it shows `completed` and records `containsFetchedCommit: true`. Copy the
exact `fetchedCommit` hash from the result.

In the issue worktree, replace `FETCHED_COMMIT` with the copied hash and run
`git merge-base --is-ancestor FETCHED_COMMIT HEAD`. Exit status `0` confirms
that the current issue branch still contains that commit, even if `HEAD` has
advanced since the update. Keep the attempt result and the Git check outcome
with the smoke-test evidence.

Drag-and-drop browser scenarios are excluded from ordinary verification and
full regression and CI. Run issue-folder assignment and Flow folder dragging
with `pnpm run test:browser:drag-and-drop`. Run sidebar group dragging with
`node scripts/flow-browser.mjs --sidebar-multi-drag`. These fragile browser
interactions must not gate unrelated delivery. Deterministic folder and ordering
tests remain in their existing suites. `browser-scenario-policy.mjs` applies this
selection in both browser runners; its focused check verifies ordinary, full and
explicit selection.

When a local check fails on an open published candidate, Merge also looks for
failed GitHub checks on the same PR head and destination revision. It includes
verified job evidence in the same repair request. Pending checks and unavailable
or stale logs do not delay local repair until CI completes. The usual GitHub
readiness check still gates delivery.

Before Merge invokes its repair worker, it copies the verification summaries,
command output and each failed check log into the issue checkout. The prompt
identifies failed checks separately from successful checks and references the
local copies. Each repair round has its own directory for the worker response,
declared artifacts, and the Merge log captured when the repair starts. The
Merge repair index links each failure to its committed candidate, verification
summaries, and ordered conversation entries. The regression in
`scripts/flow-executor.check.mjs` checks three rounds with repeated artifact
names and verifies the retained hashes after the final round.
If repair stops before PR publication, the blocked attempt keeps the failed
check and repair stop reason in its summary. Open the full check log and
**Merge repair result** from the attempt to see the failure and repair outcome.
GitHub artifact downloads have a two-minute transfer deadline; ordinary GitHub
CLI requests retain their 30-second deadline. This lets large failure evidence
finish transferring before the repair worker is invoked.

Merge uses GitHub readiness for the exact PR candidate on both individual and
master issues. Close confirms the exact merged PR, target branch, and required
GitHub checks.
The delivery manifest records the merged candidate tree and retained Work proof.
When a Merge repair returns a browser observation in `files.result`, its source
commit and tree must match the delivered candidate. The Merge receipt, Close
delivery manifest, and Retro delivery receipt export link that browser proof
with its repair round, environment, and digest. The Work proof keeps its own
candidate identity and focused commands. For tree-changing repairs, the receipt
records the feature replay or the evidence gap at each repaired candidate.
A conflict repair stays visible when no focused replay was required. A browser
replay provided as input to an automated receipt fixture is covered by the
fixture command. A focused Node browser regression uses the recorded command
and its passing replay log on the delivered tree. Suites that produce browser
archives also require their verified results and archive. A separate replay
explicitly requested on the delivered
candidate stays outstanding until matching evidence is retained.
The receipt, Close, and Retro show the commit and tree each result actually
tested. Close identifies the contribution merge, batch candidate, delivered
revision, and any later checkout observed without a rerun. Browser results
retain their original digest, source, and repair round when available.
The browser attachment must match its recorded verification commit and tree.
Focused browser replay preserves hash-named attachment files and verifies
their recorded digests when retaining them.
A different delivery commit can reuse the result when it has the same tree.
Hosted CI keeps its own candidate. Outstanding browser, historical, and hosted
checks require evidence that covers the specific request. Close retains any
explicit exception and the outstanding checks it accepted.

When a hosted observation requested by Work is missing, choose **Fixed** in
Close, check **Accept as Fixed with outstanding hosted proof**, and enter a
reason. Close records the reason and missing observations in the Close attempt
and delivery evidence. The observations stay missing. Automatic closure cannot
accept this exception. Required CI, focused checks, browser evidence and human
checks still apply. A changed request requires another review.

`node scripts/flow-browser.mjs --close-feature-proof` opens Close for a saved
receipt, reads the linked Work log, and checks the hosted proof status. It
exercises absent replays, including when Work passed on the same candidate,
replays for another commit or tree, and a passing replay for the delivered candidate.

`node --test --test-name-pattern='single-run master closes' scripts/closure-menu.check.mjs`
checks that Close hides a child live requirement from an earlier delivery receipt.
It closes the master as Fixed without a proof exception and reads the unresolved
check back from the child's closure record.

The Notes browser scenario leaves a pending Discuss draft, unloads the preceding
page, and closes its Discuss service before installing its own injected provider.
Run `node scripts/flow-browser.mjs --ci-part=1b --project-discuss --sidebar-labels --local-notes`
to verify the Discuss-to-Notes sequence, including the sidebar text styles.
The browser assertions name the scenario that produced an unexpected error, and
`browser.log.json` retains the shard's browser events. Run
`node --test scripts/flow-browser-attribution.check.mjs` to replay the sequence
with an unexpected Discuss response, a Local Notes style change, and a Local
Notes console error in separate fixture runs. Each fault run waits for the first
Discuss reply before injecting the response error or continuing to sidebar labels.
The PR repair check then runs the full sequence once without faults, including
Discuss screenshots and Boss chat navigation. On macOS, each fault run uses
`caffeinate -is` to keep the host awake while Chromium observes the live stream.
Include `--project-night` to check the note link and issue header against the
number assigned by the shared store after Work All Night creates numbered issues.

The capture-start browser scenario waits for active route handlers before removing
its mocks. Issue refreshes can still be fetching the fixture queue when capture
finishes; removing those routes immediately can release a request before its
handler fulfills it.

Close and Retro match retained delivery manifests against the accepted
revision and the recorded delivery. Inherited manifests remain supporting
evidence. If no manifest matches, both report the gap.

When closing a delivered flow, the delivery manifest records the verified
candidate tree and the upstream Work blocks' requested proof. The Close export
copies checkout-relative files linked from Work proof by SHA-256. Each copy
keeps its original commit and tree, and Close marks proof from a different tree
as `different-tree`. Missing files and digest mismatches remain evidence gaps.
When an embedded browser result names an output directory, Close resolves
relative attachments there. Close can use a copy beside the Work proof only
if its SHA-256 matches the digest in the result.

Before checking required Daily tutorials, Merge reports any failed focused
command and its diagnostic. It keeps recordings from successful checks with
the attempt. Once the checks pass, a missing required recording still blocks
delivery. Run `pnpm run test:factory:merge-tutorials` to verify all three cases.

Boss Close keeps the sealed rows when an archived contribution is permanently
deleted. The batch takes ownership of the retained attachments its proof
references. The deletion record keeps the Fixed commit and tree. Both must
match the delivery for acceptance to count. Older deletion records without
this information leave outstanding checks open. Run
`node --test scripts/boss-close-deletion.check.mjs` to check the review after
restart and `node --test scripts/boss-deletion-retention.check.mjs` for
dependency holds and interrupted cleanup.

For a Boss contribution, Close compares the contribution merge with its first
parent after checking that the second parent is the issue head. Daily and Retro
use that same file list. A UI file inherited from an earlier batch member only
counts if this contribution changes it. When the merge is unavailable or lacks
matching parents, Close falls back to the workspace comparison. Run
`node --test --test-name-pattern='Daily Boss contribution' scripts/flow-delivery.check.mjs`
to check both cases.

For standalone deliveries, Close runs only missing focused checks in a clean,
detached worktree at the delivered commit. It verifies the saved result, log
and tutorial files against their digests before reusing them on retry.
For a shared PR, Close can recover a missing or damaged local replay from
another member's verified log for the same command, group, delivered commit,
tree and environment. A verified local failure takes precedence over a shared
pass. Browser checks and tutorial captures stay with their original issue. Failed
checks, unavailable revisions and missing required tutorials block acceptance.
If invalidation left a standalone UI delivery without current Work, Close
can recover one focused Node test command from the invalidated attempt's
digest-checked proof. The passing check and recording must agree, and the
tracked test must be unchanged from Work through the PR to delivery. Close
keeps the attempt invalidated. It saves the subject and command in
`.issues/tutorial-reviews` only after verifying a fresh recording on the
delivered revision. Each step must match the original captions. If the original
step recorded a live control, the replay must also match its name, tag, ID,
page, closure context, event and any recorded key. Older steps without live
metadata can still pass when the replay adds it. Restore missing or damaged
evidence before retrying.
`node --test scripts/standalone-close.check.mjs` covers recovery and retry.

Work runs `verify -- --work-checks --write-format --base REF` to format
issue files and check Fallow before running focused tests for the changed
behavior and Requested Proof. Run individual test files or scenarios directly
when an aggregate command would include unrelated tests. Work leaves aggregate
suites such as `pnpm run test:factory` to GitHub CI. Add a focused test when needed.
Concurrent Work invocations in the same checkout share the affected compatibility
run when their exported trees, revisions, bases, runner arguments and execution
environments match. Each caller keeps its own report and log. Later invocations
run fresh, as do interrupted checks and invocations without local socket support.

After Work's response, Factory runs `verify -- --work-checks --base REF --work-merge-checks`.
When the candidate changes Merge target reconciliation, PR readiness, conflict
metadata, or their verification files, this checkpoint runs the Merge ordering
browser scenario and the Artifact store conflict replay after formatting and
Fallow pass. A failure keeps Work open before Publish PR. The verification
summary records the candidate revision and the exact names of failed browser
scenarios from the runner's results.

A standalone focused browser check can be recorded as `node scripts/<name>-browser.mjs`
without extra arguments. A focused Flow browser command requires a scenario
flag registered in the candidate commit's `scripts/browser-scenario-policy.mjs`.
Register flags as quoted keys in the `flowBrowserScenarioNames` object. Factory
reads that declaration and the quoted flags in the candidate's
`flowBrowserCiParts = new Set([...])` during Work and publication validation.
An optional ordered Work replay comparison must support the same command. If
its revision lacks a scenario or CI-part flag, the Work summary names the
comparison revision and the missing flags. Work retains the candidate replay with its actual outcome.
Each focused command still requires a named scenario and accepts at most one
CI-part flag. You can add
`--reverse-fixture-scenarios` to change fixture order.

Running one Flow browser scenario on two revisions still counts as one
scenario. List the passing command in `focusedTests`. Put before and after
evidence in ordinary proof, including whether each checkout was clean.
Omit `orderedBrowserReplay`.

`{"focusedTests":[["node","scripts/flow-browser.mjs","--queue-header"]],"files":{"proof":"queue-proof.json"}}`

For Factory changes spanning scenarios that share state, run at least two
distinct registered scenarios together on the clean committed candidate.
For example, run `node scripts/flow-browser.mjs --local-notes --pinned-chat-composer`.
Preserve the runner's execution order and submit its checkout-local
`results.json` even if the run failed. Include `comparison` only if you ran
the same command on a clean comparison commit that registers every scenario
and CI-part flag in the command. Keep passing focused checks in `focusedTests`.

`{"orderedBrowserReplay":{"results":"candidate/results.json","comparison":"baseline/results.json"}}`

The runner records the
actual execution order and identifies the request's scenario when a later
console check detects an unexpected HTTP response. Work retains this evidence
alongside passing focused checks. A failed ordered replay blocks Work. The failure appears in Results and
carries through Update Branch and Publish. Merge reruns the same command on
the candidate and records that run in the delivery receipt. Only a passing
matching replay on the current revision clears the warning.

If you submit one scenario through `orderedBrowserReplay.results`, Work checks
the candidate commit, tree, passing scenario and matching focused command.
It retains the result and its attachments alongside any declared proof.
The Work summary explains why Factory excluded any attached comparison
from ordered evidence.

The aggregate Factory browser runner belongs to full verification.
Work accepts the Node `--test-name-pattern` value as a separate argument or
joined with `=`. It stores both forms as the same command. Node and Vitest
test-name filter arguments can use up to 16,384 characters, including the
option prefix. Factory passes the full regular expression to the runner.
When Factory rejects a focused command, its diagnostic identifies the entry in
`focusedTests`, the rejected argument when present, and the rule it violated.

Fallow 3.35.0 can miss CSS consumers in plain JavaScript HTML strings, and its
source-location attribution can mark unchanged findings as introduced when an
earlier line is deleted. Reproduce suspected inherited findings on the saved base.
When the intent is to remove a visible style, an explicit reset such as
`border-bottom: none` can preserve that intent without shifting existing findings.
Do not add meaningless padding or suppress diagnostics. The project extension at
`user/flow/extensions/blocks/fix-the-branch.md` gives repair runs this guidance.

When a Work check cannot install dependencies, the issue checkout retains
`.issues/evidence/dependency-recovery.json` and per-attempt install logs. A
continued Work resolves an unfinished recovery record before starting its model
turn. Transient network failures retry at most three times across interruptions;
the record marks dependencies ready only after the installed lock and workspace
dependencies pass `dependencyPreflight` and describes the recovery command.

Install the checked-in staged Fallow hook with `pnpm run hooks:install`. It refuses
to replace another hooks directory. It runs the audit on the index snapshot before
commit; it does not imply all tests passed. Run relevant checks as well. When the
caller does not have node on `PATH` (GUI Git clients do not load nvm), the hook
adds the `.nvmrc` Node bin, then Homebrew, and runs the staged audit with that
node. Fallow is pinned to 3.35.0. Checkpoint paths invoke the installed binary,
`fallow audit --base <resolved-commit> --format json`, in the exported snapshot,
using the existing local dependency and `.fallowrc.json`
`audit.gate: new-only`. Enforced checkpoints disable only Fallow's incremental
cache because each audit runs from a disposable export root and stale cross-root
cache warnings fail strict audits; the full configured audit and gate still run.
Full-tree `fallow dupes` and `fallow health` skip Vitest
files (`*.test.ts(x)`) and factory script tests (`scripts/**/*.check.mjs`,
`scripts/**/*fixture*.mjs`) via `duplicates.ignore` and `health.ignore`, and use
`production` mode for other conventional test paths. Dead-code analysis still
uses factory check scripts as tooling entry points. Checkpoint audit still
analyzes changed files in the diff, including tests, when those paths are not
ignored for that sub-analysis. A bare `npx fallow` (same as `pnpm run fallow:full`)
prints every function above the complexity threshold and can flood the terminal;
prefer `pnpm run fallow` (`fallow --summary`) for a short rollup, `pnpm run
audit:staged` or `audit:diff` for checkpoint scope, or `pnpm run fallow:health`
for the top 15 complexity hits only. The helper passes one Fallow `PATH` derived from the Git changed-file list (a single
file, their common directory prefix, or `.` when changes span unrelated roots) so
reported findings stay scoped to the diff instead of defaulting to the whole tree. Fallow may still build a project graph for import
resolution; the verdict uses only **introduced** findings in those changed files.
Inherited issues there do not block. They never use the always-successful
`review` mode or download another binary. Each changed file is analyzed in full;
line-only diff filtering must not hide introduced findings elsewhere in those
files. For a stricter manual check (all findings in changed files), run Fallow
with `--gate all` yourself.
An empty diff is not evidence that new uncommitted files were audited: the snapshot
helper stages its exported files before computing the diff. Sources, index, and
queue of the original checkout are not modified by verification.

For an independently empty exported index diff against the resolved base, the
pinned CLI's compact audit may omit analysis diagnostics. The verifier supplies
that Git-derived scope to the validator; a zero changed-file count reported by
Fallow alone never establishes emptiness. The result records `scope: "empty"`
and an `empty-source-diff` limitation, without claiming unrelated analysis passed.
Process success, pinned JSON/schema, zero findings, pass verdict and the all gate
are still required; warnings, degraded or malformed diagnostics and contradictory
scope fail. Every nonempty snapshot still requires analysis diagnostics, including
untracked additions and deletions. Callers without independently verified scope
retain strict validation and cannot infer empty scope from a saved tool report.

### Commit and step-completion checkpoints

GitHub Actions runs Verify for pull requests to any branch, including the
Destination selected in Flow. Direct pushes trigger Verify on `main` and `dev`.
When a new commit updates a pull request, Verify cancels its older run for that
PR. The separate Boss batch contribution workflow applies the same rule to its
own runs, while remaining independent of Verify so both checks can run together.

The **Verify job timings** table in the run summary records elapsed time for
each suite's verification commands. Early checks include the longest parallel PR repair
command group. Setup and evidence uploads are outside the timer.
A completed command can contribute a duration even if it exits with an error.
Each row compares the current duration with the last 20 prior successful Verify
runs triggered by pushes to `main`, including in pull request summaries.
The series lists runs from oldest to newest. A dash marks a missing timing,
which the mean and sample count exclude. Runs before timing was added and runs
whose timing artifacts have expired can have missing measurements.

The optional coverage job runs alongside the required test job once the suites finish.
The **JavaScript and TypeScript coverage** table in the Verify run summary
combines the app Vitest tests, the Factory test shards, Factory browser smoke,
and the Timey browser check. Download the `verify-coverage` artifact and
open `index.html` for the file-level report. The artifact also includes LCOV and
JSON totals. The report counts tracked JavaScript and TypeScript sources in
`src/`, `domain/`, and `scripts/`, including files the tests never load. It
excludes `node_modules`, test files, browser test runners, and generated files. Terraform and shell
checks have their own results in Verify. Missing coverage from a test job marks
the report incomplete. Coverage has no pass/fail threshold.

Factory formats issue reports when it captures an issue, saves report metadata
or a lifecycle result, or completes archive. Captured original wording keeps
its literal whitespace.

The pre-push hook checks each outgoing branch commit against its previous remote
tip, including fast-forward updates. Fetch first if the tip is missing locally.
For a new branch, Factory Publish PR passes the selected remote's verified
Destination commit to Git as `TIMEY_FACTORY_DESTINATION`. The hook compares
the outgoing commit with its merge base with that commit. A pinned Destination
takes precedence over the starting point. If the destination is unavailable or
has no common ancestor, refresh Destination and retry Publish after restoring
the missing history. Ordinary new branches still use the remote's local dev
tracking ref and fall back to the root commit. The hook ignores tags and
deletions. The verifier keeps full Fallow JSON in the evidence directory and
prints a short failure summary.

For a pending merge without a Publish marker, retry checks the issue head
and requires one blocked Publish attempt to identify the destination commit
and the full conflict list. If the evidence is missing or inconsistent,
Publish leaves the merge untouched for review in the issue checkout.
Run `node --test scripts/delivery-publication.check.mjs` to verify recovery
and rejection of independent merges after an earlier conflict.

When the local pre-push Fallow audit fails, Publish PR retries once with
the same commit. It checks the remote branch again and repeats the publication
checks before another push. The hook runs in full. A second failure blocks
publication and leaves both audit runs in the publication log.

For an existing issue checkout with the original dev-only hook, restart Factory
on the corrected revision and retry Publish PR through the usual confirmation
flow. Factory recognizes that exact repository hook by its digest and selects
the running version's hooks for that push only. This leaves the issue commit,
working tree, Git settings and custom hooks intact. Check the base printed in
the publication log. A changed candidate still needs its normal verification
and approvals.

Before a commit, the pre-commit hook formats staged issue reports and checks
formatting on other staged files. It updates a working copy of a report only
when it matches the original staged contents, preserving unstaged edits. It
then exports and audits the staged snapshot. The pre-merge-commit hook uses the
same audit for an automatic merge commit. Staged audits reject new findings and
warnings even when optional Fallow enforcement is disabled. Work also checks the
issue changes against its saved comparison base. Merge checks formatting and
Fallow against the fetched destination before pushing each candidate. If Fallow
reports that it could not create the temporary worktree, Merge retries once with
the same candidate and audit base. A second setup failure blocks the audit and
shows the Fallow diagnostic. Actionable findings still go to the owning repair
loop. Publish uses the existing committed candidate.
Strategy candidate checks and CI also enforce Fallow with
`TIMEY_FALLOW_ENFORCE=1 TIMEY_FALLOW_WARNINGS=error`. Skipped or warning-bearing
evidence cannot satisfy these strategy checks or be reused from the legacy cache.
Set `TIMEY_FALLOW_ENFORCE=1` to enable Fallow in `audit:step` or full `verify`
outside the required checks. Before declaring an implementation step complete,
including an uncommitted step, run `pnpm run audit:step -- --base <step-start-commit>`.
Use the recorded starting revision, not the new HEAD after committing (which could
hide that step's changes). Full `verify -- --base REF` runs types, tests,
build, and factory checks after formatting and Fallow pass. Fallow enforcement
is opt-in outside staged, push, Flow, strategy, and CI checks. A successful audit
does not establish type/build/device success.

A checkpoint fails on a nonzero Fallow process exit, a `fail` or `error` audit
verdict, warning text on stderr, degraded analysis, missing/unsupported JSON, or a
mismatched gate. A `warn` verdict with exit zero passes only for legacy commands without
`TIMEY_FALLOW_WARNINGS=error`; strict strategy/CI checks reject new warnings.
The verifier uses `--no-cache` for Fallow so base/head analysis does not reuse an
incompatible graph cache or produce cache-mismatch warnings. Analysis is unchanged.
Inspect and fix findings, then rerun. Do not suppress warnings, add exclusions,
weaken thresholds, or select a later base to make the checkpoint green. An active strategy authorizes necessary blocker repairs outside the original
feature under the [approved repair policy](../plans/autonomous-blocker-repair.md).
Preserve product intent and record repair evidence. Other workflows retain their
existing scope boundaries; actual human decisions and permission denials still stop.

Summary evidence records the full resolved base, source HEAD, exported Git tree,
changed files, checkpoint kind, actual command, raw log/JSON, reasons and pass/fail.
Recheck evidence after any relevant source/index change. An empty scope is recorded
as empty, not proof that unrelated code was audited. The two unconfigured-detector
diagnostics (architecture boundaries and policy rule packs) are retained as
unmeasured coverage, not counted as successful checks; configuring those detectors
is separate architecture work. Other diagnostics fail closed. The audit covers
configured analyses in changed files, not every unchanged file in the repository.

Repository-local Git environment variables are preserved only for reading the
source index; child clone/Git/check processes receive a clean repository context.
This supports hooks and alternate indexes without auditing or changing another
repository's index. The checkpoint commands enforce failure when invoked; agent
completion still depends on following this guide and reviewing current evidence.
There is no global chat-completion interceptor.

The original baseline passed 10 Vitest tests and the production build in a
disposable checkout. Typechecking failed on existing Prisma-nullability and UI
typing errors; repository formatting reported 13 existing files. These are not
waivers: `verify` still returns failure until repaired. Use the local baseline
issues/evidence to distinguish inherited failures from new ones.

## Hands and eyes

Run `pnpm run dev -- --host 127.0.0.1 --port 3000`, save server logs outside tracked
source, and inspect readiness before opening the app. Use a free port rather than
replacing another server. The home page is the initial smoke path; check actual
rendered controls, browser console/network failures, and navigation. An HTTP 200
or a screenshot alone does not establish hydration or interaction behavior.

Database-backed/authenticated paths require configured local services. Compose
defines Postgres; inspect readiness with `docker compose ps` and logs. The domain
datasource needs `DATABASE_URL`; Better Auth needs `AUTH_DATABASE_URL`, `BETTER_AUTH_URL`,
and `BETTER_AUTH_SECRET` (see [AUTH_SETUP.md](../../AUTH_SETUP.md)). Compose uses
`DB_USER`/`DB_PASSWORD`. Use supplied local configuration, never print secrets or
reset persistent volumes as a recovery step. Document unavailable credentials or
services instead of substituting mock-backed evidence for real integration.

Use disposable fixtures for writes. A prototype is labeled simulated evidence
unless it uses the real integration. Tutorial navigation is not a verification
verdict. Mocked MIDI cannot establish acoustic or physical-device timing.

## Authentication foundation

Run `pnpm run test:auth` for the actual app HTTP/session and disposable PostgreSQL
proof; see [setup and coverage](../../AUTH_SETUP.md). This creates its own cluster,
owners and databases under a unique temporary evidence directory and retains
commands, assertions and dumps. Existing Compose databases are not targets.
Database-session acceptance and profile recovery are exercised independently of
designated-admin authorization and other pending cutover work.

For authentication delivery, include `["pnpm","run","test:auth:browser"]`
and `["pnpm","run","test:auth:saved"]` in `focusedTests` when both pass.
Merge replays each named check against the candidate tree. The saved check
runs the session renewal and sign-out fixture with `--saved-auth`.
The saved checkout verifier uses the configured `PLAYWRIGHT_BROWSERS_PATH`
or installs missing Chromium in its disposable directory.

Run `pnpm run test:auth:browser` for the separate app-native `/auth/` screen
slice against that uniquely isolated PostgreSQL cluster and local SMTP capture.
This uses actual signup/login/reset forms in two browser sessions, validates
remember-me/reload/logout cookies and password-reset delivery, expiry, reuse,
old-password rejection and all-session revocation. It retains screenshots,
console/network output, assertions and command exits under the fixture directory.
See [setup](../../AUTH_SETUP.md) for browser prerequisites and partial-rollout
limits. Screen success does not establish domain authorization, coordinated admin
work, deletion behavior, human UX approval or live SES delivery.

The verifier links each declared workspace's installed dependency directory into
the exported snapshot, preserving workspace dependency resolution without changing source
or audit gates. Both application and auth use the approved Zod 4 pin; older framework
packages retain their declared nested dependencies. Use matching `pnpm install --frozen-lockfile` dependencies before verification.

## Human checks

Each issue can have `human_checks` in YAML, separate from `state`/`triage_role`:

```yaml
human_checks:
  - id: midi-device
    kind: evidence
    instructions: 'Perform the recorded MIDI timing scenario on the named device.'
    status: pending
    blocks: dependent-work
    revision: 'commit being checked'
    result: null
  - id: final-experience
    kind: judgment
    instructions: 'Judge the integrated workflow against the agreed outcome.'
    status: pending
    blocks: closure
    revision: 'commit being checked'
    result: null
```

Allowed kinds are `evidence`/`judgment`; statuses are `pending`/`passed`/`failed`.
Record the human's actual result and relevant revision. A code change invalidates
affected evidence. Check scope before declaring older evidence still applicable.
Pending checks can coexist with commits, but block dependent work or closure as
specified. Final acceptance is separate, explicit, and as late as possible.

## Private practice slice

Run `pnpm run test:auth -- --practice` for real server-function and rendered
transport checks with two users in uniquely disposable PostgreSQL. It reuses the
foundation fixture infrastructure without rerunning the completed foundation and
screen investigations. Inspect `practice-assertions.json`, `practice-commands.json`,
application logs and `output/playwright/` in the printed absolute directory.
Rejections must correspond to real server requests; JavaScript/import failures
are test failures, not proof of authentication rejection. Retain SQL before/after
snapshots for rollback and unrelated-history checks. Report expected rejection statuses, unrelated MIDI diagnostics and unexpected errors
separately. See [partial cutover boundaries](../../AUTH_SETUP.md#private-practice-verification).
Content authorization, designated Admin behavior, content deletion, hardware timing
and final human judgment remain separate obligations.

## Method/module write slice

Run `pnpm run test:auth -- --content` for real server-function/API requests and
rendered existing creation/edit controls with two users in uniquely disposable
PostgreSQL. Retain `content-commands.json`, `content-assertions.json`, SQL logs,
application logs and `output/playwright/` in the printed directory. The fixture
asserts actual rejection response statuses and unchanged rows, trusted authors,
owner edits/moves, destination-owner checks, forged fields/cookies, expired and
revoked sessions, profile failure/retry, concurrent ownership changes, public reads,
rendered permission errors and account switching. Browser/import failures fail the
proof. Run the separate `--practice` regression; completed foundation/screen
investigations need not repeat. See [setup and explicit legacy boundaries](../../AUTH_SETUP.md#methodmodule-write-verification).
Deletion, beat/admin permissions, retirement, integration, human UX judgment and
acceptance remain outside this slice.

## Beat creation/copy slice

Run `pnpm run test:auth -- --beats`, then the separate `--content` and `--practice`
regressions. The new proof covers owner creation, public-source copy into an owned
module, no-destination recovery, forged fields and sessions, expired/revoked sessions,
profile failure/retry, account switching, concurrent destination ownership changes,
nested-write rollback and source/history preservation. Retain the printed directory's
`beat-commands.json`, `beat-assertions.json`, SQL logs and `output/playwright/`.
Expected HTTP rejections must be real requests; browser/import failures fail the check.
See [partial cutover inventory](../../AUTH_SETUP.md#beat-creation-and-copy-verification).
Existing-beat editing, deletion, Admin enforcement, retirement and human judgment remain separate.

## Existing-beat editing slice

Run `pnpm run test:auth -- --edit-beats` for real server-function/API and rendered
editing checks in uniquely disposable PostgreSQL with two users. Run `--beats`,
`--content` and `--practice` separately as regressions. Retain the printed absolute
directory's `beat-edit-commands.json`, `beat-edit-assertions.json`, SQL logs,
application logs and `output/playwright/`. The fixture checks author edits/moves,
non-owner/unowned-destination denials, immutable authorship, strict forged-field
rejection, missing/expired/revoked/forged sessions, profile failure/retry, rendered
errors and account-switch draft clearing. Concurrent author, destination-owner
and current-parent changes must not bypass checks. Deliberate note-write failure
must roll back the beat update and note replacement. Both users' history and
unrelated content must survive. Browser/import failures fail this proof.
See [inventory and limits](../../AUTH_SETUP.md#existing-beat-editing-verification).
The missing designated-admin exception, deletion, retirement, integration and
final human judgment remain separate obligations.

## Ordinary-author deletion verification

Run `pnpm run test:auth -- --delete-content`, followed by `--edit-beats`, `--beats`,
`--content` and `--practice`. Retain the printed absolute directory's
`deletion-assertions.json`, `deletion-commands.json`, SQL logs, application logs and
`output/playwright/`. The proof uses two users, actual compiled server-function/API
requests and rendered confirmation/cancellation, refresh and account-switch paths.
It covers strict ownership/session fields, both users' history, descendants,
reference clearing, preserved auth/unrelated records, concurrent changes and
rollback. Browser/import failures fail the check and never count as rejections.
See [deletion semantics and lock tradeoff](../../AUTH_SETUP.md#ordinary-author-deletion-verification).
Designated-admin enforcement, retirement, integration and human judgment remain separate.

## Workflow compatibility

Run `pnpm run test:workflow` while changing issue decisions or evidence freshness.
This shared suite uses disposable queues, the actual decision handler and installed
human-input guard. Its fixture also supplies delivery tests. Full `test:factory`
and `verify` include it; use the focused command during editing before final checks.

Exercise all supported result formats: retained delivery receipts, completed stage
history and older prose-only commit records. For each, acceptance must survive an
unrelated commit, branch switch, dirty checkout, another issue's activity and an
unrelated coordinator lock. Acceptance retains the original result revision and
explicitly records that verification was not rerun. No mutation accepts by itself.
Pair these cases with selected-report freshness, same-issue work and pending/failed
observations. For formats with retained proof, changed or missing proof must block
with its path. Prose-only records preserve their limited evidence; never fabricate
missing historical tests. Keep the matrix current when adding a record format.

Review gate meaning with [review standards](../../CODING_STANDARDS.md), including
whether the tests assert the intended policy. Queue-wide freshness is not a default
for an issue-local decision.

## Persistent issue chat checks

Run `node --test scripts/flow-decisions-browser.check.mjs` to compare a workspace
tab with an editor button and check all three dashboard placements. The browser
checks that refinements stay with the chosen option and that only Reply and
continue records the answer.

Run `pnpm run test:chat` for shared issue history, stable event identities,
source attribution, native identity reuse, FIFO queue persistence, selected skills,
edit/remove races, exact-turn steering, lost acknowledgements and interrupted
output recovery. These disposable fixtures distinguish confirmed verification,
GitHub merge, local target update and closure from conversation claims.

Run the discussion and Clarify checks for durable stage interviews, reopened
review, main-composer human answers and generated-instruction quote rejection.
Strategy and server-control checks cover queue boundaries, saved verification,
noncancellable merge reconciliation, checkout creation and permission routing.
`test:browser` includes queue editing with skills, reload, removal, resume and
queueing during merge against actual candidate assets with disposable responses.
The aggregate factory suite includes the protocol checks.

Use a real provider smoke separately to verify the installed skill catalog and a
retro plus an ordinary history query in the same thread. If `what-did-you-do` is
not installed, the ordinary query is the coverage check. Fixture merge records
are synthetic and establish no actual GitHub merge. Foreign native writers that
the installed transport cannot observe must hold the queue with an explicit
capability limitation. Existing lifecycle and integration tests still own reviewer
independence, actual permission, merge approval and acceptance guards.

## Deployment readiness diagnostics

`node --test scripts/factory-deploy.check.mjs` uses disposable listeners and Git
fixtures. It includes an unsuccessful candidate (HTTP 503) and unsuccessful
recovery (runtime identity mismatch) through the real deployment waits, with the
production timeouts and failed-recovery lock intact. The fixture advances its
clock only after recording each expected failure. A separate real-time limit
bounds the wait if the listener never produces it. The test prints the retained
absolute evidence directory containing receipt, readiness observations and server
log. Separate probes verify transport refusal, runtime HTTP rejection, malformed
JSON, successful readiness, bounded retention and exclusion of response secrets.
These fixtures deploy no live service and do not diagnose a historical timeout
when its original readiness observations were not retained.

`node --test scripts/factory-source-bundle.check.mjs` creates the Factory source
bundle from a depth-1 checkout and from a complete checkout with no remote. It
clones each bundle and checks the deploy commit, the tagged ancestor, and
`git merge-base --is-ancestor`. The depth-1 checkout is fetched before bundling.
Leaving that fetch out omits the parent commit, and `git clone` of the bundle
exits 128.

## Issue PR delivery

Follow [issue delivery](issue-delivery.md) for contribution assembly, complete-issue
review, publication, recovery and server-enforced merge gates. New delivery uses
one PR per complete issue. Historical records retain their original meaning.

## Issue capture checks

Run `node --test scripts/issue-creation.check.mjs` for HTTP and direct Flow creation,
multi-issue capture, retry identity, and peer deletion after capture.
The disposable provider refuses unrelated report reads, so these checks detect
queue-wide refreshes during creation while confirming new report persistence and
preservation of the existing display snapshot. They measure no cloud latency.

Run `node --test scripts/factory-capture.check.mjs` for disposable reports and real
HTTP capture requests, including mapped routing, skip reasons, preserved original
wording, independent outcomes, collisions, concurrent/replayed submissions, partial
publication recovery, provider/output failures, local guards and zero work launches.
The aggregate factory suite includes these checks.

Run `node scripts/factory-capture-browser.mjs` for actual rendered keyboard/cancel,
polling and draft preservation, provider-error retry, filtered/scrolled list and
one/multiple toast navigation at desktop and narrow widths. It uses the installed
Playwright CLI and a deterministic assessor against a uniquely disposable queue.
The printed evidence directory retains `commands.json`, assertions and
`output/playwright/` logs/screenshots. Protocol fixtures establish no model access.
Run `node scripts/factory-capture-provider.mjs` separately to check the real
configured provider with synthetic single-bug/numbered-step and distinct-feature
requests. It retains generated reports/results in the printed temporary directory,
uses the existing login/model and fails closed for unsupported configuration.
Neither command targets the authoritative queue or starts factory work. Required
full verification and saved-start step/staged checkpoints still apply.

## Execution preflight and recovery

An explicitly started Flow **Verify** block prepares dependencies in the saved
issue worktree. It reuses an installation that matches the pnpm lockfile and
declared workspaces. If dependencies are missing or stale, it runs
`pnpm install --frozen-lockfile`, then checks the installation again before
running verification. The block records the install output and stops if setup
fails.

If the merge hook reports that installed dependencies differ from the staged
lockfile, Update Branch can recover even when the merge leaves the lockfile
unchanged. It confirms the mismatch in that checkout, runs
`pnpm install --frozen-lockfile`, and retries the commit once through the hooks.
The merge parents, branch, and staged tree must stay unchanged, with all
conflicts resolved. If installation or verification fails, inspect the command
log and the pending merge before retrying. Run
`node --test scripts/flow-update-dependencies.check.mjs` to reproduce the
conflict and recovery in a disposable checkout.

Before a final Boss batch merges a fetched target, Merge runs the worktree’s
`node_modules/.bin/vp fmt --help` to check the staged formatter. A failed probe
triggers the frozen install and a second probe. If setup fails, Merge retains
the installation log and stops before Git starts the merge.

When a fetched target changes the lockfile during a Boss contribution or final
batch Merge, the pre-merge hook can reject the staged merge because the installed
dependencies match the old lock. Merge checks the pending parents, issue branch,
and staged tree before running the frozen install. It checks the same state
again before retrying the commit once through the normal hooks. When Retry finds
a staged merge after a recorded lockfile mismatch, it also compares the index
with a fresh Git merge of the same parents. If the batch branch advanced, Merge
then synchronizes with the latest tip before verifying and delivering the
candidate. An install failure or unrecognized staged tree leaves the checkout
and diagnostics available for reconciliation.

Before any verification command runs, the exporter checks the installed pnpm lock
against the exported lock and requires dependencies for each declared workspace.
It resolves the immutable comparison commit and exported tree in the clone. Full
verification also opens and closes an actual localhost listener before running the
suite, so a sandbox refusal is an immediate environment failure with no claimed
checks. Audit-only checkpoints do not require networking. Preflight never grants
permissions or installs dependencies automatically.

For model-run checks, a `listen EPERM` or `listen EACCES` refusal requires a native
permission request for that exact command. Work retains the same conversation and
checkout when the model reports unfinished work, including uncollected proof.
It allows up to three continuation turns, separately from the three check-repair
attempts. A concrete human input requirement, denied or unavailable permission,
or unavailable external dependency stops the run with its reason. Factory never
grants permission itself. `node --test scripts/flow-executor.check.mjs` checks
continuation, its limit, and actual blocker handling.

Run `node --test scripts/flow-executor.check.mjs scripts/flow-stacked-master.check.mjs`
to check Merge and stacked delivery. Standalone Merge fixtures use a file-backed
Boss coordination store in the disposable project. The direct delivery test for
`number_2` disables batching while retaining coordination. The missing-store
case in `scripts/boss-batch.check.mjs` verifies that Merge stops before a GitHub write.

Fallow already skips hidden agent tooling. `.fallowrc.json` explicitly excludes
`.agents/**` so this intentional scope does not emit `skipped-source-dotdir`.
It also excludes `.timey-format-staged-*`, the temporary copies the staged
formatter writes while checking a commit.
Application code remains checked, including new unused exports; the real CLI
regression is in `scripts/fallow-css-reset.check.mjs`.

Summaries retain execution phase timestamps and owned command PIDs. Cancellation
stops the runner's own child process group, retains a failed summary and starts no
remaining checks. Concurrent checks for the same checkout and candidate share the
running independent check; conflicting candidates wait instead of starting an
obsolete second run. Existing independent proof reuse still validates exact inputs
and retained file hashes, including dependency lock identities. Cache diagnostics
record a key and hit/miss reason without environment contents.

Planning and review retain hashed input descriptions. A changed-input failure
identifies the changed source, report, action or policy file and assigns recovery
to the coordinator. Approved lifecycle Progress gets one recovery per unchanged
work basis through the existing scope and approval guards. It preserves previous
results; it does not authorize broader work, waive verification or infer missing
human decisions. A superseded failure cannot override later passing verification
for the same assignment or a checked, assembled contribution. Codex transport
receipts record request/reply/wait/finish timing without prompts or credentials;
uncertain creation still requires discovery of the original chat.

## Browser behavior on the combined candidate

Verification runs the Factory browser smoke before the Factory, type, app test,
and build checks. The smoke serves the exported candidate's UI assets with disposable data,
using the pinned Playwright CLI and Chromium, then closes its owned browser session
and listener. Install its browser with `pnpm exec playwright-cli install-browser chromium`
(`--with-deps` in Linux CI). Missing tooling or failed interactions fail verification.
No production issue writes, provider calls, publication or acceptance occur.

Keep state transitions, permissions, and persistence assertions in Node checks
against the owning API or store. Use browser scenarios for behavior that requires
rendering, navigation, or browser input. Wait for the observable state, response,
or event that proves the action completed. Register focused browser scenarios in
`scripts/browser-scenario-policy.mjs` so Work and delivery can replay them by name.
Use `pnpm run test:browser` to run the broad suite locally.

Raw logs, replay sources and screenshots live beside each verification summary,
with content hashes. Required browser proof is part of the exact-tree verification
summary and delivery evidence, including cached evidence validation. Source/tree,
dependency or runner changes invalidate the existing candidate check key; altered
artifacts cannot be reused. Older summaries without browser checks no longer
establish current delivery readiness. An unchanged candidate may reuse intact
exact-input proof; merging changed code requires new interactions. Human usability
judgment and actual provider/hardware evidence remain separate.

## Combined Clarify checks

`node --test scripts/factory-clarify.check.mjs` exercises old state aliases,
preserved active investigations and custom stages, diagnostic authority before
approval, pending answers across commits, retained plan approvals and explicit,
idempotent capture grilling. These are disposable protocol tests, not evidence
of live model availability. Full factory verification includes them.

## Verification ownership and output

Implementation workers run focused checks and the saved-base step checkpoint.
For PR iteration, start applicable focused local checks concurrently with the
issue-branch push after committing the candidate; record both outcomes. The
factory server owns aggregate candidate verification, so workers do not also
run the full suite locally. Local checks do not replace server verification or
GitHub checks. Optional Fallow enforcement follows project configuration,
including in worker prompts.

An unchanged failed candidate retains its failure and immutable command evidence.
Automatic continuation reports that failure without rerunning the suite. Explicit
Retry verification can start another attempt; source, base, dependency, runtime or
environment changes also invalidate retained attempts. Failure reuse never grants
passing proof or bypasses verified-delivery gates. Draft handoff discloses failures.

The aggregate console shows check starts, heartbeats, results and a bounded list
of failure lines. Full stdout/stderr remains in per-command logs. The outer
verification log updates while commands run, and factory activity receives the
same concise progress. Protocol fixtures inject both legacy and coordinator
connections and reject accidental access to the installed model provider.

GitHub Actions receives verification stdout/stderr as each child emits it. A
`RUNNING` line is a process heartbeat, not a completed test. The final failure
summary and retained evidence logs remain available after the command exits.
An already-running GitHub job keeps the verifier from its checked-out revision;
new streaming behavior requires a run containing the updated verifier.

The verifier runs the Flow browser scenarios in its disposable checkout.
`verify-browser-evidence.mjs` retains results and their indexed attachments in
`.issues/evidence/`, including for Boss preflight. It preserves the relative
paths and SHA-256 digests of screenshots, logs and measurements. Close and
Retro report missing or changed attachments as proof gaps. Fixture repositories
and browser runner internals stay in the disposable checkout. Standalone Flow
runs can still set `TIMEY_FLOW_BROWSER_OUTPUT`.
HTTP error records include the response body and originating request. Unexpected
browser errors fail verification.

Work All Night fixtures create the folders they assign, so execution reaches the
injected worker through the same settings validation as a real issue. Start/stop
checks have a 30-second test deadline and retain per-issue failure explanations.
The focused workspace check in `scripts/flow.check.mjs` verifies that the full
Flow view includes saved overnight reports and drafts, and that the embedded
Request view returns empty collections for both.
The dependency-failure scenario also checks that an independent issue adopts its
clarified route and records a confirmed automatic merge within the owning run.
Shared-chat DOM fixtures load the production template. Browser discussion
scenarios close the preceding provider before installing their own fixture.
Pending publication joins all preceding unfinished lanes. New blocks default to
insertion before publication. The Flow tests cover retiring legacy Verify
blocks, preserving their attempts, and reconnecting their successors. Publish
pushes a committed Factory change without starting a local test command.

Queue and settings snapshots must not create tracked Inbox or project settings
files. Startup and explicit setup own initialization. The source-cleanliness
regression in `factory-ui.check.mjs` checks repeated snapshots and a stable review
basis. Listener fixtures use `scripts/factory-installation-fixture.mjs` to copy
the installed scripts, `factory/system` assets, and shared `src/server` modules.
Browser fixture helpers identify the block created by an add action by its ID;
they do not assume additions occupy the last position in a flow.

Flow-card reveal checks wait for the whole card to be visible in the current
scroll viewport. Card bounds and viewport bounds are measured together; partial
scroll movement alone does not mean the reveal has finished. Failures retain
relative card bounds and viewport height in the polling diagnostic.
`node scripts/flow-browser.mjs --ci-part=2 --edit-destination --graph-bounds`
checks the scroll limits at two viewport heights and immediately after the header
shrinks the available graph area. It retains the measured bounds in
`graph-bounds.json`.
`node scripts/flow-browser.mjs --ci-part=2 --capture-folder-issue --save-request-route --block-reveal`
also checks that clicking the selected card reveals it without adding a history entry.
The `--project-navigation` scenario preloads Chromium history so it checks the
recorded destinations even when the browser evicts older entries.
It checks the destination URL, visible content, and title independently after
history traversal so Playwright does not need to resolve a pending document
navigation before it can read the visible destination.

`node scripts/flow-browser.mjs --error-recovery` triggers a rejected branch update
and verifies that a successful explicit Refresh clears its old error banner.
Run it with `--manual-close --error-recovery` to exercise refresh after the
manual-close scenario has initialized the Issue Store. Set
`TIMEY_FLOW_BROWSER_OUTPUT` to a new directory under a symlink to also check
that fixture writes use the canonical project path.
Background polling retains action errors. The running-Work browser scenario also
checks that both Update Branch entry points are disabled while a block is active;
opening the worktree remains available.

`node --test --test-name-pattern='Update Branch (stops conflict retries when dependency preflight|retries a staged lockfile)' scripts/flow-executor.check.mjs`
checks that a staged lockfile change triggers one frozen install and a guarded commit retry. A concurrent index edit stops the retry. Without a staged lockfile change, the resolved merge stops after one worker turn and one commit-hook failure
when installed dependencies are stale or their installed lock is missing. The
failure retains the install command and staged merge. These fixtures use a failing
Git hook and an injected conflict worker; they install no dependencies.

Update Branch automatically makes up to three conflict-resolution attempts in the
same conversation. Each attempt receives the previous failure, retains separate
evidence, and preserves the target, HEAD, and unrelated staged files. The repair
uses Factory's supplied instructions so it can start with a conflicted skill file. An explicit
`flow-result` blocker of `human-input` or a permission denial stops the loop early.
Only a fully staged resolution is committed. Failed attempts retain the merge.
Unresolved conflicts turn Fix Branch red after the operation stops, including
when an older repair record is stale or passed. The dialog offers **Fix Branch**
on the first attempt and **Retry Branch Fix** if that attempt leaves conflicts.
Both use the guarded update path. If the repair worker disconnects, **Check
Worker and Allow Retry** verifies that the worker stopped before allowing a
retry. Action errors appear inside the dialog.
`flow-executor.check.mjs` checks recovery on a later attempt, exhaustion, and human
input. `--branch-repair` checks the red fallback and retry through the real UI.
`flow.check.mjs` checks that Start and Resume recover a pending branch merge
before publishing completed Work.

Merge budgets repair attempts per distinct blocker within an explicit run. Each
blocker receives up to the configured `repairAttempts`; a new failure does not
inherit an unrelated check's exhausted budget. Repeated failing source trees and
unchanged repair candidates stop without another worker turn. GitHub failures
retain the exact failed run's uploaded verification summaries and command logs in
the issue checkout. Missing artifacts fall back to failed job output. Run metadata
must match the candidate commit before evidence is used. The repair worker gets
those local files, then Factory verifies, pushes, and waits for fresh checks.
`flow-executor.check.mjs` drives this sequence through CI-only failure, changed
candidates, multiple blockers, repeated failures, and cycles.

`node scripts/flow-browser.mjs --ci-part=1a --project-app` checks app detection,
reuse, managed startup, hot reload, and shutdown. It verifies Timey's default
launch settings, then starts the copied app on the fixture's loopback port after
the sample app has stopped. The shutdown probe uses a fresh HTTP connection to
check whether the app still responds while it is stopping.

`node scripts/flow-browser.mjs --project-issues` selects disposable closed issues
in the real Issues iframe, verifies that the editor and resize handle are absent,
archives only the checked reports, and opens an issue in the normal Flow view.
It also checks that open selections retain the bulk editor. All archive fixtures
are isolated; the user's production closed reports are never moved by this test.
The deletion assertions wait for acceptance to dismiss the dialog and use
Actions to check the reported counts before reading the saved files. The `project-issues-deletion-completion`
repair check runs Issue Reopen and Project App before replaying this scenario.

The project Issues browser check switches through the visible Open and Closed
buttons in both directions, verifies that switching clears selection and the
editor, and archives a closed selection with Archive selected. It also verifies that
the disabled direction caret is hidden for fixed status ordering and reappears
for an order whose direction can change.

The same browser check verifies **Delete selected** for archived and open
reports. It checks that Cancel keeps proposals, rejects a request whose
selection differs from the review, and verifies that deleting a child removes
it from its master while leaving its unselected sibling open. It then deletes
the selected master and sibling together. Select all on unapproved proposals
needs no Work approval, and a confirmed deletion includes selected reports
hidden by the search. Unchecking Select all clears hidden selections.

`scripts/store-report-access.check.mjs` measures packed Flow downloads in the
Archive handler with a mock S3 client. With `TIMEY_INDEXED_DELETE_TEST_URL`
pointing to a disposable PostgreSQL database, `scripts/store-deletion.check.mjs`
checks that indexed Permanent Delete skips packed bodies with complete reference
metadata and still preserves shared evidence and history.

`node --test --test-name-pattern='Deleting an open sub-issue' scripts/store-deletion.check.mjs`
checks that an unrelated incoming reference blocks deletion without changing
the master. After the reference is cleared, deletion removes the Sequential
membership and a repeated request returns the saved result.

`node scripts/flow-browser.mjs --issue-status-folders` checks the rendered In progress
and Blocked sidebar collections with disposable reports in multiple folders. Saved
attempts and an injected active registry entry cover running, blocked, human input,
approval, interrupted and stopped states. It checks live polling after status
changes and explicit Pause, collection order, foreign-project exclusion, unchanged
report bytes and folder assignments. It compares the icons in folder rows with
their sidebar counterparts, checks the Implemented checkmark and accessible
label for completed Work, and observes the Delivered ribbon replace it in the
open folder after delivery.
It saves `issue-status-folders-proof.json` with the source commit, tree, and runner
environment, and `issue-status-folders.png` in the reported evidence directory.
It starts no model.

`node scripts/flow-browser.mjs --local-notes` checks that the inline editor
starts hidden, opens and focuses from **＋ Note** and Alt+N, and keeps its draft
during issue navigation. It verifies create, edit, cancel and stale edit
protection in `local-notes-inline-editor-proof.json`. The check also verifies
that collapsed and expanded Notes retain their state after refresh and saves
`local-notes-disclosure.json`.
`node scripts/flow-browser.mjs --project-issues` checks the Archive selected dialog
with a successful batch and a batch with an active issue operation that blocks one archive.
It saves the title and count changes, final results, and screenshot paths in
`closed-issues-archive-progress.json`.
`node scripts/flow-browser.mjs --issue-status-folders` compares the rendered Blocked
and In progress carets with a regular sidebar folder in both states. It saves
`issue-status-carets.json` and screenshots of each expanded and collapsed section.

`node scripts/flow-browser.mjs --issue-scrollbar` checks the center issue flow's
scrollbar. It verifies that wheel scrolling moves the flow and shows its thumb,
then the thumb hides after scrolling stops. The flow width and scroll position
remain stable. It saves `issue-scrollbar.json` and screenshots of the idle,
scrolling and stopped states in the reported evidence directory.

`node scripts/flow-browser.mjs --server-heap` checks the Flow header
readings against the running Factory process. It records the header write for each
response, including two consecutive fixture responses that round to the same label.
A comparison failure includes the response bytes and the rendered label. The check
covers refresh and recovery without navigation and saves `server-heap.json` and
screenshots of the live and unavailable readings. It also saves
`server-heap-layout.json` with the readout position, header height, workspace top
and text fit across successive heap updates at each fixed viewport width.
The heap check advances Playwright's clock in disposable browser contexts. It
waits for each real response to update the header before advancing another
poll. The main browser context keeps its normal clock for later scenarios. The focused repair check runs
`--ci-part=1a --server-heap --project-investigate --inbox-flow` to verify the
Inbox after the heap and investigation checks. Publish PR uses this saved command
when the heap fixture changes. For other clock and shared browser changes,
Publish runs the affected scenarios followed by a normal animation-frame check.
It retains the selected cases and their outcomes with the exact candidate before
pushing.
The scenario configures the
fixture queue. Run `node scripts/flow-browser.mjs --ci-part=1 --manual-close --server-heap --project-navigation --sidebar-labels --local-notes`
to check the sidebar console after the intentional Close and heap errors. Each
expected failed response accounts for one matching console entry.

`node scripts/flow-browser.mjs --ci-part=1a --master-issues` checks hierarchy,
badges, and navigation to child issues. It waits for the full set of fixture
rows in the sidebar and the Issues tab before measuring their layout. The
fixture answers health probes in the browser to keep restart recovery from
interrupting those checks.
`node --test scripts/flow-startup.check.mjs` checks that rapid issue-stream
reconnects reuse filesystem watchers and that an idle project releases them.

`node scripts/flow-browser.mjs --manual-sub-issue-removal` removes sub-issues
from both the master and child pages. It checks active membership, links,
and badges after removal and saves `manual-sub-issue-removal.json`. A long
option in the attach picker exercises whether the adjacent inspector covers
the remove button.

`node scripts/flow-browser.mjs --inbox-group-drag` checks that trying to attach
a stopped issue shows the discard confirmation. Cancel preserves its run.
Confirm clears its attempts and leaves it available for a later attachment.
The scenario then attaches it by dragging it onto a master.

`node scripts/flow-browser.mjs --activity-indicators --project-discuss --automate-activity` checks
three-dot activity during streamed chat output and its removal after Stop or
failure. The issue fixture holds actual Flow execution and checks the overlay's
fixed position during wheel scrolling, mobile placement, pointer pass-through,
reduced motion, human-input waits, and completion. It also checks injected
branch-repair display states and held Automate me responses. It saves
`activity-indicator.json` and chat and issue screenshots. These fixtures start no
live model turns. `node --test scripts/interface-state.check.mjs` also checks
that streamed text preserves the same indicator node and that human-input and
terminal states remove it.

The `automate-activity-scroll` PR repair check runs the Automate me scenario
independently. It verifies that incoming history stays at the bottom, a reply
preserves an older reading position, and reopening shows the latest reply.
It saves those positions, the source commit and tree, and the browser runner
environment in `automate-chat-scroll.json`.

`node --test scripts/actions-menu.check.mjs scripts/factory-server-control.check.mjs`
checks two-second action-list admission, no overlapping requests, preserved feedback
and drafts, block purposes, and named triggers for operations outside blocks.
`node scripts/flow-browser.mjs --actions-menu` checks the rendered action headings,
linked issues and stable feedback height while two disposable Flow blocks run.
`node scripts/flow-browser.mjs --ci-part=1b --workspace-open --project-settings-initialize --action-list-toggle`
checks the Action list's empty state and the header button's expanded state
when the dialog opens and closes.

## Native agent integration

`pnpm run test:native-agents` checks model inheritance and the Claude Code and
Gemini CLI and Antigravity CLI adapters against disposable protocol processes. The checks exercise
approval-gated file edits, denial, Stop, continuation, uncertain operations,
explicit recovery, missing installation, human questions, and guarded MCP tool
calls. These fixtures do not establish live model access or vendor sandbox
behavior. `scripts/project-discuss-provider.check.mjs` additionally checks provider
handoffs and native skill discovery without a Codex process.

`node --test --test-name-pattern='native Flow approvals' scripts/flow-executor.check.mjs`
checks a permission decision against the owning issue, block, attempt, and request.
`node scripts/flow-browser.mjs --project-settings` checks native model choices and
hiding and restoring the effort control in the actual Settings UI.
`node scripts/flow-browser.mjs --native-agents` drives the real Flow input cards,
checks **Needs your input** and **Open request**, retains a typed answer through
Refresh, and submits decisions bound to the running attempt. It uses a disposable
held executor, not a live vendor model.

`node scripts/native-agent-probe.mjs` initializes both installed vendor protocols
without sending a model prompt. Optional `--claude PATH` and `--gemini PATH` select
binaries for a disposable installation. It uses temporary configuration directories,
retains no credentials, and reports only supported protocol metadata. A passing
handshake does not prove login, billing, coding, approval pauses, or continuation
against a live model. The authenticated workflow checks remain listed in the
[native agent plan](../plans/anthropic-google-model-support.md).

## AI provider settings

`node --test scripts/provider-settings.check.mjs scripts/provider-setup.check.mjs`
checks migration, saved choices, threshold boundaries, multiple windows, scoped
quota, freshness, explicit unknown-quota permission, exhaustion, revision guards,
and metadata discovery through disposable native-protocol executables. The
executables reject unexpected methods and retain requests, establishing that
Setup discovery sends no model prompt or sign-in request. These fixtures do not
prove live vendor entitlements or browser sign-in completion.
The Antigravity fixture also checks the scoped API-key environment, Neon discovery
and selection with or without Gemini CLI, and a retained ACP session resumed
in plan mode.

`node --test scripts/native-agent.check.mjs` checks actual child-process
interruption when a model is disabled and refusal of a later prompt. The focused
`node --test --test-name-pattern='provider disable lets' scripts/flow.check.mjs`
checks a publication already underway: it retains its outcome, receives no abort,
and starts no later merge after provider disablement.

`node scripts/flow-browser.mjs --ai-providers` checks the real Settings form,
explicit Save, unsaved edits, filtered model dropdowns, and desktop and mobile
layout. It checks the Settings sidebar and Close, fresh and upgraded provider
states, and configuration restored after re-enabling. A held fixture turn
checks that disabling a provider clears the quota warning, rejects a later
turn without dispatch, and preserves the original turn's quota error without
restoring the warning. The check saves `factory-provider-enablement-proof.json`
in its reported evidence directory. Vendor requests and login use fixtures.

Provider setup checks also cover missing Claude/Gemini executables, an installed
CLI that fails to start, npm prerequisites, recipe-only explicit installation,
terminal launch failure, and native executables in a user install directory.
The Antigravity version and install checks exercise the same missing and startup
states while preserving Google's existing model list and readiness.
The install launcher is injected: these checks install no software and open no
real sign-in or terminal. The provider browser scenario holds Setup responses,
checks scroll position before and after them, reads copied install commands from
the real clipboard, and verifies that only a clicked Install sends that action.
Both Anthropic and Google are exercised, including Google's separate Antigravity
test and install controls. Saving and ordinary Settings navigation
retain their existing checks.

`node scripts/flow-browser.mjs --investigation-toolbar` checks that the
Investigation settings tab opens its panel by keyboard and that the investigation
controls appear above the graph and disappear for an ordinary flow. It uses a saved
fixture flow, starts no investigation, and does not archive an issue.
The toolbar check waits for the live issue and measures the controls and graph
in a single browser evaluation. The batch repair replay includes the preceding
Inbox and investigation report scenarios.
The full investigation browser scenario also checks that saving settings keeps
the tab selected and persists the new instructions.

## Block models and blocking errors

`node --test scripts/block-model-errors.check.mjs scripts/flow-executor.check.mjs`
checks frozen defaults, idle block overrides, retained attempt settings and
results, live availability, admission rejection before an attempt, retained
errors after controller recreation, and successful resolution without erasing
history. It checks running and uncertain ownership guards, explicit provider
handoff and fresh conversation startup, fixed helper models, and command blocks.
Fixtures inject provider execution and make no live model turn.

`node scripts/flow-browser.mjs --block-models` saves a model through Details,
checks that earlier results remain valid, disables the saved model, and observes
its inline error. The Errors tab retains the rejected Run across block selection and reload
and links back to Work. Saving an available replacement leaves the error unresolved.
A successful retry marks the retained error Fixed. The scenario saves unavailable and recovered
screenshots. Provider observations and execution results are disposable fixtures;
this does not establish live model entitlements or output quality.

The `flow-block-models` PR repair check runs storage recovery before the block
model scenario and reports both results by name. The model scenario verifies
that a click opens the native picker. It observes the open state during the
gesture so Chrome can dismiss its popup before Playwright returns from the click.
The interface refresh and stalled action scenarios run in separate browser
contexts so their simulated clocks leave the native picker’s animation frames intact.
Replay the sequence with `node scripts/flow-browser.mjs --ci-part=1b --interface-state --stalled-flow-action --block-models`.

The PR repair-first step records V8 coverage under `.issues/repair-first-coverage`.
The early suite's Fallow audit consumes that coverage when the directory exists.
Verify also includes the replay's available coverage in the report. The parallel
test suites collect their own coverage and upload it with their suite evidence.
With no changed repair plan, the focused step skips.
Work runs affected PR repair checks against its staged verification snapshot.
It uses the same selection rule, running only records with named Node cases.
Other saved replays remain available to delivery
verification.
Merge compatibility checks read named Node passes from TAP output. They decode
escaped hashes and backslashes in test names and exclude TAP directives from
passing evidence.

Merge stops before requesting a code repair if a failed check logs
`ENOSPC: no space left on device` or a failed HTTP response for the scenario
contains `ENOSPC`. Merge retains the evidence. Free disk space on the runner and retry Merge.
The “Merge distinguishes runner disk exhaustion from locator failures” case in
`scripts/flow-executor.check.mjs` also verifies that ordinary timeouts and
assertion failures after a passing `ENOSPC` test still start a repair.

`node --test scripts/store-git-transaction.check.mjs` checks atomic Git metadata
publication, rollback, competing writes, replay, lost push responses, pinned
reads and detached callbacks. The manual operation tests in
`project-stores-flow.check.mjs` check failed admission and checkpoint ordering.
`RUNS=5 node scripts/branch-update-benchmark.mjs --compare --assert` compares the
original and current owned branch-update paths against disposable Git stores,
verifies completed work and released ownership, and counts metadata lookups and
pushes. It also measures plain fetch-and-merge. See the
[performance evidence](../plans/update-branch-performance.md) for scope and limits.

`node --test scripts/store-git-github.check.mjs` checks the GitHub metadata request
schema, exact object identities, conditional ref update, permissions and rejected
responses. The store-record tests verify that fresh writes avoid downloading their
just-uploaded payloads, while replay and later reads still validate storage.
They also check scoped payload reuse, independent values, failure retries and
expiry for detached callbacks. Git transaction checks cover disjoint peer updates
without callback replay and rejection of changed input or command prefixes.

`node --test scripts/store-snapshot-files.check.mjs` verifies legacy display-cache
conversion, scoped issue/claim/command preservation, fresh-process reads, immutable
objects, fragment corruption, failed-index rollback, deletion and authoritative
cache repair with local drafts. `scripts/snapshot-refresh-benchmark.mjs` compares
selected cache publication against a fixed Git revision in disposable directories;
it checks selected and unrelated issue values and never changes shared records.

`node --test --test-name-pattern="publication waits only" scripts/flow-delivery.check.mjs`
reproduces a successful push followed by a stale GitHub PR head. Publish briefly
waits only for that exact previous head, while another head, a changed title and
a persistently stale response remain blocking. Retries never repeat the push.

Closure recovery checks the merged PR comparison base from GitHub, its ancestry,
and both the CI report and local step audit for that base and exact candidate
tree. It retains the original workspace base. The proof suite covers target
updates, changed PR identity and invalid comparison bases.

`node --test scripts/flow-startup.check.mjs` checks that the first issue snapshot
loads without waiting for the live-update stream to open, including background
tabs. Later stream notifications still refresh the displayed issues. These checks
hold the browser event source unopened and execute the real startup scheduler.

### Interrupted flow recovery and pending CI

Run `node --test scripts/report-recovery.check.mjs` to reproduce a Generate Report
revision conflict. Recovery checks the original claim and retained evidence, then
confirms the completed attempt on the latest shared flow. Pause and Stop prevent
confirmation. Recovery never runs the report publisher.

Run the focused repair records in `.github/pr-repair-tests/` before full delivery
checks. `flow-executor.check.mjs` covers pending checks without repeated source
fetching, including the interval before GitHub registers required checks.
`issue-ownership-ui.check.mjs` holds claim lookup open to verify that recovery
controls remain hidden until their owner is known.

`project-stores-flow.check.mjs` verifies that publication conflicts retain uncertain
results without rejecting background work. `store-recovery.check.mjs` checks
confirmed receipt reconciliation and explicit interrupted-save cancellation: retain
request evidence, reject changed revisions and owners, and release only the matching
publication claim. Cancellation leaves issue reports and current flows unchanged.

`node --test --test-name-pattern='invalid chat settings' scripts/factory-chat.check.mjs`
checks that rejected local chat settings leave no uncertain startup marker, then
permits a creation request after the settings are corrected. It uses the real
Codex connection startup method with a disposable transport and starts no model.

`node --test scripts/factory-issue-create.check.mjs` creates an idle issue through
the external-chat command against a disposable server, replaces the service,
replays the request, and reads back the saved scope and unstarted route. It checks
project identity, preview refusal, strict request fields, and changed-request
rejection without starting a provider turn.

Close attributes the saved report, lifecycle and conversation to the recorded
decision source. A saved auto-close opt-in records Factory as the actor. A
separate manual Close records the user and direct-user authority.

Focused browser runs retain nested attachments before their fixture workspace
is removed. The attachment index maps the original reference to a retained
file and SHA-256, with a reason for files that cannot be retained. Work uses the
same index for checkout-relative proof files and keeps the original candidate
and uncommitted-source status. Close and Retro preserve the index and its files.
Merge repair archives resolve browser files relative to the original result
before the checkout disappears. The archive preserves the browser revision
and tree. When `files` lists the attachment index alongside individual files,
Factory checks each indexed file against the browser candidate. Close and Retro
report a `different-candidate` gap and omit the file if its revision or tree differs.
A saved repair result alone does not satisfy a final replay requirement.
Run `node --test scripts/repair-attachments.check.mjs` to check recovery and
corruption reporting after checkout removal.

In Close, expand a delivery revision, then expand **Evidence by revision** to
see the local replays and hosted CI recorded for that commit and tree. The
dialog identifies required browser replays that lack evidence on the delivered
tree.

If a standalone Close record has no direct browser replay, Retro uses the
verified results, log and attachments from the Close archive for the delivered
tree. A missing or corrupt attachment leaves a gap. An earlier replay on a
different tree cannot fill it. Run `node --test scripts/retro-close-replay.check.mjs`
to check both outcomes after the original files are removed.

When the batch candidate shares a tree with the full-suite verification commit,
Retro and Close prefer a replay on the batch candidate. They verify the results
and log digests and retain the commit and tree recorded by the replay.

Work records the Factory runner's Node version, platform, architecture,
checkout and temporary directory alongside its focused commands and candidate.
The paths include their resolved names. Merge records the same context for
focused command replays. These are runner observations. A check that overrides
its environment should record the override in its proof.

Merge can reuse retained Work commands on the same clean commit and tree
when the runner fingerprints match. Repairs, interactive review and named
authentication checks still request replay. Boss suite receipts compare
the resolved temporary directory so a symlink to the same directory matches
and a change of destination invalidates the receipt.

Boss plans focused verification from the sealed contributions and their
matching receipts. A conflict repair can complete without requiring a focused
replay. A browser replay used as input to a receipt fixture is covered by the
fixture command. A request to replay against the delivered candidate still
requires matching browser evidence. When Merge observes an already-merged PR,
it can recover passing checks from retained timing evidence for the same target
and tree. A prepared revision must be tied to the acknowledged final PR head
before its proof can be reused. Close keeps that source revision and attempt
with the result.

Closing an individual Boss contribution as **Fixed** requires confirmed
delivery, acceptance of the issue result, passing required GitHub checks, and
retained passing evidence for every required focused check on the delivered
tree. Factory accepts evidence from another commit after it verifies that the
commit has the same tree and the evidence covers the required check. The rule
applies to manual and automatic Close. If proof is incomplete, Factory names the
affected checks or identifies the unavailable evidence, leaves the issue
Resolved and open, and stops before cleanup. Sequential and stacked masters
require manual confirmation for outstanding child proof. That confirmation
applies only to child checks. Historical closure records retain the decisions
made at the time.

When you confirm **Fixed** on an individual Boss contribution, Factory first
checks the owning batch's retained evidence. It reruns supported focused commands
with missing proof in a clean checkout of the delivered commit. A successful
Close keeps the output and browser results with their commit, tree, and digests.
If a check fails or cannot be verified, the issue stays open.

Boss carries the child IDs, Work verdicts, and requested check bindings in the
contribution receipt. Expand an entry under **Integrated issues** in Close to
see its receipt and proof details. The checklist retains the source commit,
tree, attempt, evidence, and reason for each outstanding check. It also links
back to the batch receipt and recorded repair. If a legacy receipt has an empty
child list, Close can recover the IDs from retained group Work verdicts. Batch CI
appears alongside the checklist at the revision it tested.

When a contribution is already closed as **Fixed** for the same delivered commit
and tree, batch Close shows that acceptance and skips a second confirmation for
that contribution. Its proof verdicts remain visible, including any hosted or
browser checks without a matching observation.

For a focused or browser check that still needs a delivered replay, use the
existing `live-proof authorize` and `live-proof attach` commands with
`source: "delivered-replay"`. Authorize the exact child ID and check text shown
in Close. Use the delivered `candidate: { head, tree }` in both requests and
include the authorization ID, result, observations, and command logs in the
attachment. A passing attachment updates only the authorized child check. The
recorded closure decision and earlier proof remain visible.

### Verify Auto-restart on a deployed Factory host

Use a disposable GitHub repository and a disposable Factory host. Boss batches
use a target named `number_2`, so create that branch in the disposable repository.
Start it at the verified candidate commit. Configure active rulesets with
up-to-date required status checks and no bypass for the Factory App. Require
`test` from the Verify workflow on `number_2`. For targets under
`boss/batch/`, require `Batch contribution checks` from the Verify batch
contribution workflow. Allow merge commits and set required approving reviews
to zero so Boss can merge under the rules. Use a required check you can hold
and release on the final PR.

Configure the Factory GitHub App and the installed checkout's `origin` for the
disposable repository. Verify Boss automatically coordinates Merge on `number_2`, explicitly enable batching with `boss.enable({ batching: true })`, and give the
project its own stores and listener port. Give the Factory process access to an
audio output that you can record. Factory uses `say` on macOS and `espeak` on
other hosts.

[Deploy the verified candidate](factory-ui.md#managed-deployment) on the host.
Keep the deployment receipt as `deployment.json` in an evidence directory
outside the deployed checkout. Run the collector on the host against the
listener's loopback address, with `gh` authenticated to read the disposable
repository and its active branch rules. Set `repository`, `url`, and `evidence`
to the repository in `OWNER/REPO` form, the Factory URL, and the evidence
directory, respectively. Use this shell function from the candidate checkout.

```sh
script=scripts/boss-auto-restart-hosted-proof.mjs
snapshot() {
  name=$1
  shift
  node "$script" snapshot "$repository" "$url" "$@" > "$evidence/$name.json"
}
snapshot baseline
```

For these eligibility checks, leave the installed checkout and listener at the
deployed candidate. Use small, disjoint test contributions. Get PR numbers from
GitHub. In the browser's Network panel, inspect The Boss response to
`GET /api/boss-chat`. Find the batch by its issue in `targets[].batches` and
use its full `id`.

1. Enable **Auto-restart**. Merge a Boss contribution into its batch branch while
   the final PR is held. When the contribution lands, run
   `snapshot partial "$contribution_pr" "$batch"`.
2. Leave the final PR open on `number_2` with its required check pending. Run
   `snapshot open "$final_pr" "$batch"`.
3. Temporarily turn off **Allow merge commits** and let the required checks pass.
   Wait for Merge to show **Blocked** with the diagnostic
   `Enable merge commits in the GitHub repository settings before using Full Send.`
   The PR stays unmerged. Run `snapshot failed "$final_pr" "$batch"`.
4. Restore **Allow merge commits** and turn off **Auto-restart**. Retry Merge
   and let Boss deliver the batch. When GitHub confirms the merge, run
   `snapshot disabled "$final_pr" "$batch"`.
5. Enable **Auto-restart** again. Merge a separate PR into the same protected
   target through GitHub with no Boss Merge attempt. Run
   `snapshot external "$external_pr"`.

Each of these cases leaves the restart queue empty and the original listener
healthy. Keep the protected target's strict required checks in force.

1. Let Boss merge a fresh one-item batch. Run
   `snapshot one-pending "$one_pr" "$one_batch"` before updating the installed
   checkout. Match the pending request to the batch and its final PR's merge
   revision. Fetch `number_2` and use `git merge --ff-only` with that exact
   revision in the installed checkout. Let Factory restart.
   When the replacement is healthy at that revision, run
   `snapshot one-ready "$one_pr" "$one_batch"`.
2. Let Boss seal and publish a fresh batch with at least two contributions.
   Hold its required check while you start independent work through Boss. Keep
   that work active when you release the check and let Boss complete the final
   merge. Run `snapshot multi-pending "$multi_pr" "$multi_batch"` while the
   independent work is active and the checkout still awaits the merge.
3. In the installed checkout, create an untracked
   `auto-restart-proof-dirty.txt` with recognizable test content. Run
   `snapshot multi-dirty "$multi_pr" "$multi_batch"` before fetching and
   fast-forwarding to the exact multi-item merge revision. Leave the file in
   place. Let the independent work finish and wait for the **Auto-restart is
   blocked** banner. Run `snapshot multi-blocked "$multi_pr" "$multi_batch"`.
   Check that the file's contents and the running listener's identity match
   the observations before the fast-forward.
4. Move the test file into the evidence directory with its original name.
   Start recording the host's audio output before you select **Retry restart**.
   In the browser's Network panel, preserve the log and save the response body for
   `/api/server-auto-restart-retry` as `retry.json`. Wait for a new listener
   to become healthy at the exact merge revision. Run
   `snapshot multi-ready "$multi_pr" "$multi_batch"` once both announcements
   are visible in The Boss chat.
5. Save the recorded shutdown and healthy announcements as `shutdown.wav`
   and `healthy.wav` in PCM or IEEE float WAV format. Play both files and match
   the words to the corresponding Boss messages. Retain the capture times and
   what you heard with the run notes. The verifier checks the WAV structure,
   requires nonempty audio with complete frames, and records both file hashes.
   Listening establishes that the host spoke each announcement.

Run the verifier and retain the evidence directory with the verified candidate's
issue.

```sh
node "$script" verify "$evidence" > "$evidence/auto-restart-proof.json"
```

The export ties the deployment commit and tree to the protected PRs, batch IDs,
merge revisions, listener health observations, blocked update, and retry. Keep
the announcement files beside the export so reviewers can play them and check
their hashes. The local
`node --test scripts/boss-auto-restart-hosted-proof.check.mjs` check exercises
the collector's evidence checks without a deployed host or GitHub writes.

### Hosted Boss restart recovery proof

Run this scenario on a separate Factory installation and disposable project with
its own issue stores and port. Use a fresh GitHub `factory-proof/` target that
contains the delivered candidate and requires up-to-date checks without a bypass
for the Factory GitHub App. Configure the project's delivery target and GitHub
App for that branch before creating any issues. Run the preflight from a checkout
containing the proof script.

```sh
node scripts/boss-restart-hosted-proof.mjs "$project" "$repository" "$target" preflight
```

Create three disposable bug issues and reserve their IDs before starting any
blocks. The two Merge issues need ordinary merge-ready fixture changes. In the
disposable installation, add the following fixture immediately after
`controller.signal.throwIfAborted()` in `executeBlock` in
`scripts/factory-ui/flow-service.mjs`. Substitute the three reserved issue IDs.

```js
const restartProof = {
  WORK_ISSUE_ID: 'work',
  MERGE_ISSUE_ID: 'merge',
  FAILED_REPLACEMENT_ISSUE_ID: 'merge',
};
if (Object.hasOwn(restartProof, issue.id) && restartProof[issue.id] === block.kind) {
  const factoryBug =
    `Hosted restart fixture blocks ${issue.id} in ${block.kind}. ` +
    'Remove only this issue’s restartProof entry in scripts/factory-ui/flow-service.mjs. ' +
    'Run node --test scripts/boss-restart.check.mjs and retain its output.';
  throw Object.assign(Error(factoryBug), { factoryBug });
}
```

Commit the fixture on the disposable target using its protected PR process and
start the isolated installation from the resulting clean revision. Each linked
Boss repair should remove only the entry named in its blocker diagnostic. This
lets the first two repairs leave the later cases reproducible. Use real GitHub
PRs and the normal Factory delivery and restart paths for the three repairs.

1. Start the Work issue. Wait for Boss Chat to link the repair issue and for
   GitHub to confirm its protected repair merge. Interrupt the isolated runner
   after it saves `merged` and before it prepares the restart.
   For a controlled reproduction, break on the call to `prepareRestart` in
   `advanceRecovery` in `scripts/factory-ui/boss-restart.mjs`. At that point the
   `merged` checkpoint is durable and Factory has yet to prepare the restart.
   Terminate the paused runner.
   Record the operation ID, interruption time, and stopped PID in the run notes.
   Save the pending operation with the `snapshot` command below before restarting
   the runner against the same project and checkout. Record the new runner PID
   and confirm it differs from the stopped PID. Let Boss finish the saved recovery
   and continue the original Work.
2. Start the Merge issue. Let Boss publish, merge, drain and restart the
   isolated listener. Wait for the new process to continue the saved Merge.
3. Run the failed-replacement case last. Set the same `prepareRestart`
   breakpoint. While the runner is paused there, create an empty
   `.issues/factory-integration.lock` directory in the isolated project to hold
   the drain, as in `scripts/factory-restart.check.mjs`, then resume the runner.
   Once `supervisor.json`
   names the isolated supervisor PID, send it `SIGUSR1` to enable the Node
   inspector. Set a breakpoint in `waitForReplacement` in
   `scripts/factory-restart.mjs` after the child PID is written to the restart
   receipt and before readiness polling. Release the fixture lock you created.
   When the breakpoint hits, terminate only the child named in the receipt and
   let the supervisor finish. Retain the supervisor receipt and logs. Start the
   prior isolated installation again against the same project so Boss can record
   the failed receipt. Verify that it leaves the original attempt blocked.

Use the SHA-256 operation ID from the saved `boss-factory-recovery` coordination
record for each issue. Its input identifies the source issue, Work or Merge
block, original attempt, and linked repair issue. Capture the interrupted Work
record before restarting its runner. After all three runs, export the proof.

```sh
script=scripts/boss-restart-hosted-proof.mjs
node "$script" "$project" "$repository" "$target" snapshot "$work_operation" > before.json
node "$script" "$project" "$repository" "$target" verify \
  "$work_operation" "$merge_operation" "$failed_operation" before.json > boss-restart-proof.json
```

Keep the proof JSON and interruption notes with the issue. The export includes
Boss Chat, the linked issues, GitHub's PR and required-check records, restart
logs and receipts, and the original and resumed attempts. The exporter checks
for one linked repair issue and one PR on its branch, including closed PRs. It
checks that the Work retry retained its original issue and PR, that Work and
Merge each resumed their saved block once, and that the failed replacement
receipt belongs to the blocked recovery's restart job. Verification also requires
nonempty supervisor and replacement startup logs for that job. Keep the PID notes with
the export to show the interruption between the two Work captures.

Boss batch reports follow each contribution's final receipt back to the recorded
repair attempt and turn. Close saves the contribution receipt and the enclosing
batch receipt with their separate candidate identities. Retro follows those same
links, including legacy Close records, and retains the triggering failure, repair
diff and replay with their original revisions. The repair log export lists each
turn once per attempt and retains the related issue IDs and distinct log references.
Receipt or attachment gaps retain
the recorded digest and a reason. Contribution timing uses the saved slot wait
and PR merge timestamps. Missing boundaries leave the corresponding interval
unknown.

### Registered investigation tests and evidence

Use `factory_test_runtime` from a read-only Investigate turn. For example,
`{"runner":"work","id":"retro-merge-retry","repetitions":2,"concurrency":2}`
runs the registered Node manifest through the inspected PR repair runner.
Use `merge` for direct compatibility reporting. The checked-in manifest must
match the installed Factory registration. For `project`, choose `flow-save-git`,
`branch-repair`, `pr-repair-tests` or `factory-postgres-pool`. The tool accepts one request at a time,
1–10 repetitions and 1–2 workers. Both counts default to one.

Factory verifies the clean snapshot against its commit, tree and Factory history.
On macOS it prepares a disposable copy with frozen offline dependencies and
scripts disabled. A disposable Git comparison selects only the requested Work manifest. Each run gets its
own workspace, home and temporary files. Setup failure stops scheduling.
The investigation receives a redacted preview of up to 49,152 characters and timings.
Merge checks expected passes across the full stream, including output beyond
the preview. On macOS, `node --test scripts/investigation-output.check.mjs`
checks passing, missing and failing final cases after more than 2 MiB of output.
The runtime limits
each outer command to 15 minutes and preserves shorter manifest deadlines.

Use `factory_investigation_artifacts` with a linked `issueId` and optional
`attemptId`. Select an `artifactId` from the list to read text. To follow
a JSON reference, append its ID to `parents` (up to three levels). Pass
`nextOffset` as `offset` for the next 20 entries or 16,384 characters.
Missing, expired and corrupt results return no content. Truncated results
without a next offset exceed the 4 MiB read limit.

### PostgreSQL pool comparison for #648

Run `factory_test_runtime` with `{"runner":"project","id":"factory-postgres-pool"}`
on a macOS runner with initdb and pg_ctl on PATH. To replay the registration on
HEAD, run `node --test scripts/investigation-pool.check.mjs`. It runs five repetitions and saves the retained
evidence under `.issues/evidence/pool-<commit>.json` and checks failure cleanup.
The runner owns the password-protected cluster. Only this command gets outbound
access to its temporary loopback port and a non-superuser account.

The baseline models #641 (056c9b8dd) with the inspected revision's monitored
pg pool, four evidence workers per runner and compact reads that reuse histories.
This is a synthetic SQL workload. Two logical runners share one Node event loop.
IDs start at zero. Runner 1 takes IDs congruent to 1 modulo 5. Runner 0 takes
the rest. Each issue starts once, checks ownership before each of 12 checkpoints,
finishes once, uploads 64 KiB to PostgreSQL and refreshes the queue and status
four times. Every fifth 1 MiB history changes once. No production traces or
object storage transfers are involved.

Each runner gets ten connections. Priority admits up to three waiting critical
operations before serving another class. Split reserves seven for critical
operations and three for reads and uploads. One additional maintenance session
in postgres samples pg_stat_activity and controls the outage in every case.
After the timed replay it disables connections to usage_fixture, terminates
sessions during four active queries, then restores access. Recovery ends when
both runners have read completions and stored another checkpoint.

Each result line reports successful operations per replay second, timeouts,
and [p95, p99] milliseconds for admission plus acquisition, hold and total time.
The longest routine wait includes admission. Loop delay is p99 in milliseconds.
Outage attempts are separate. The measurements array retains redacted samples
and session counts outside the preview. Compare repeated runs before choosing
a policy. A failed assertion stops the remaining cases.

### Read-only auth investigations

For inspected snapshots with the Timey auth fixture, Investigate can call
`factory_auth_runtime` with `{}`. Factory accepts no command, environment,
path or revision from the model. It checks the commit against the running
Factory checkout's Git history before executing project code. A revision
outside that history returns an unverified result. The model stays read-only.

[The runner](../../scripts/factory-ui/investigation-runtime.mjs) checks the
detached clone's commit and tree, installs the frozen workspace without package
scripts, checks the nested auth dependency and launches Chrome through the
locked Playwright installation. The fixture uses loopback PostgreSQL, mail
capture and a local application. The tool returns once per attempt and shares
the result across repeated calls. Factory retains the observations with
the other investigation reads. Raw fixture files stay in disposable storage.

Each version probe and `pnpm store path` has a 30-second deadline. Cancellation and timeout diagnostics name the interrupted command and omit its output.

Run `node --test scripts/investigation-runtime.check.mjs` from a clean commit.
The linking probe substitutes Google responses at the provider boundary.
Run `pnpm run test:auth:sessions` for the isolated session probe alone.
It ages database sessions and persistent cookies, then calls `/api/session`
and `/api/auth/get-session` in both orders and concurrently. Chrome requests
the identity again after the former remembered expiry. The probe retains
cookie attributes under the name `session` and omits values. It also replays
pre-action cookies against `/api/session`. Expiry values are Unix seconds. A cookie expiry of
`-1` means session-only. A missing cookie or row has a null expiry.
Older fixtures without these probes can verify the browser flow alone.

### Historical Fallow investigations

Call `factory_fallow_runtime` with `candidate` and `base` commit IDs from
the saved investigation text or the source issue report. Factory verifies the
retained source attachment against its digest and reads only its report for
revision matching. To use a verified linked report as the source,
include its `reportId`. Supply `candidateTree`, `baseTree` and `fileCount` when
recorded. Both commits must resolve uniquely in the running Factory history
and the base must be an ancestor of the candidate. Missing evidence leaves
the comparison unverified. The worker stays read-only.

Each call creates a fresh detached clone, verifies both revisions, installs
the candidate's frozen workspace without package scripts and uses its Fallow
binary for both audits. For the baseline inventory, Factory stages the verified
baseline tree against the candidate in a separate disposable worktree and
runs `--gate all`. This avoids an empty merge-base diff. Only the forward comparison determines the strict decision.
A completed replay can still fail the gate. Factory retains the reports,
configuration, source paths and decisions with the investigation reads.
The default operation is `isolated`. Choose `paired` to also feed a new-branch
update directly to the recorded pre-push hook. The clone has no remote.
Factory sets the destination to the verified base and checks the push
snapshot tree, revision, file list and Fallow arguments. Both forward
decisions must pass. Choose `unused-selector` to run the same pair on a
disposable child commit with a unique class added to the already changed
`scripts/factory-ui/flow.css`. Run `paired` again to check the original inputs.

Read the retained Factory investigation evidence through
`factory_investigation_artifacts` on the linked issue. All runs include
each audit's attribution and introduced styling findings inline. To recover
the complete redacted JSON, decode that audit's `auditGzipBase64` as base64
and decompress it with gzip. Each invocation has a distinct run ID, including
strict rejections. A failed identity check leaves the run unverified.

Run `node --test scripts/investigation-pre-push.check.mjs` with full history
to compare the 211-file case before and after the selector control.
Run `node --test scripts/investigation-fallow.check.mjs` with full Git history
to replay the 61-file case and the disposable control.

Run `node --test --test-name-pattern="Fixer reconciles interrupted Merge" scripts/fixer.check.mjs`
to replay #440 with a disk-full error while saving the terminal result.
The fixture restarts Factory with the original claim and running pending Flow.
Fixer checks the repair request, provider turn and command statuses before
recording an interruption as blocked. The ordinary Merge route owns the retry,
approval and any later verification failure.

Run `node --test scripts/github-quota.check.mjs` to check recovery across
two runners. If the probe fails before GitHub responds, both runners wait
one minute before electing a single retry. A newer cooldown from another
runner takes precedence. Guarded work waits for fresh PR status.

Run `node --test scripts/github-quota-guard.check.mjs` to check a blocked
Merge or Resume. The fixture simulates GitHub failures before a block starts,
refreshes the linked PR, rotates the recent calls and reopens the issue.
Errors keeps the reason and retry details for each operation. A successful
check of the same PR marks those entries fixed. Run
`node --test scripts/merge-errors-browser.check.mjs` to verify the DNS
diagnostic in the Errors tab.

Run `node --test scripts/branch-lookup.check.mjs` for Play before a PR is linked.
A fresh lookup of the same workspace branch marks the DNS failure fixed even
when GitHub finds no PR. The check reopens Errors after restart and verifies
that another branch's failure stays open and its merged PR is ignored.

### Focused browser case evidence

When a Node test launches Chrome, Work can link the requested behavior to
the individual case regardless of the script name. Add a `browserCoverage`
array to the Work flow-result. Each entry has the exact browser request
sentence in `check`, the single-file `node --test` argument array from
`focusedTests` in `command` and the exact case name in `test`. Repeat the
link for each request the case covers.

Close checks retained repair rounds as well as the delivery receipt for both
the focused command and the named case. A replay on the repaired commit
can count for a merge with the same tree. Close verifies the candidate and
log digest and looks for the exact passing case name. A successful suite alone cannot satisfy a case link.
Historical replay uses the receipt’s comparison commit. Keeping Daily review
recordings creates no execution requirement. Asking to run both retained
scripts requires proof for each one.

Run `node --test scripts/browser-case-proof.check.mjs` and
`node --test scripts/tutorial-retention-proof.check.mjs` to check these verdicts.

## Reusing GitHub tests during Merge

For an open, published PR, Merge looks up the Verify workflow for the candidate
commit and target revision. It matches completed jobs from the same run attempt
to the PR repair plan. A passing shard covers its commands, named cases, replay
environment and timeout. An unrecognized runner, missing result or skipped test step
leaves the check local. Merge waits up to two minutes for active repair shards.
PRs using the preceding runner from `c3d216a6b` use the installed planner
after Factory checks the recorded source digests. The full Factory suite needs
every Factory shard. The application tests, build and type check can each use
their own passing job.

GitHub splits stacked master repairs across three test files. Merge reuses
a passing job when the runner matches the stacked master and all three files
and the job checks every expected test name. If the files differ or the job
cannot prove which tests passed, Merge runs the repair locally.

The Merge evidence includes the GitHub run, attempt, jobs, commit, tree and
comparison target. Work, local audits, browser checks requiring local artifacts
and final GitHub approval and readiness checks still run. Run
`pnpm run test:pr-repair:control` to exercise mixed results and fallback.

When the affected compatibility command times out after a heartbeat gap
at least as long as its entire deadline, the verifier retains the interrupted
output and retries once. The checkout revision and exported snapshot must
still match. Cancellation, uncertain process cleanup and recorded test failures
prevent this retry. A second timeout follows the ordinary failure path.

When repairing an open PR with a replayable test failure, Merge runs the
retained failed checks locally and pushes as soon as they pass. On a shared
PR, Merge keeps the command and log for each failed member check so the
repair can rerun the named failures together. After GitHub acknowledges the
repaired commit, Merge can prepare local evidence while CI runs. Matching
passing jobs count toward the final verification. Local-only checks and approval still
gate the merge. A changed target or candidate, missing replay instructions,
an imported project or a protected batch update uses normal verification.

After a restart, Merge checks that the repaired commit and tree, target and
PR identity (including its published head) still match the interrupted repair.
It reruns the failures before pushing. Older shared repairs can recover failed
commands from the same attempt's timing report and matching failure logs.
These records select tests to run and never count as passing results.

### Shared merge confirmation

Factory saves the asynchronous merge request ID before checking its status.
It polls that same request for up to 30 seconds. A pending result at the
deadline leaves the original request with Boss for recovery. Polling never
submits a second merge.

The queue counts a recovered delivery for the matching shared PR and exact
selection even if its lead Merge attempt ended blocked. The final head can
differ from the published head after repair. Once every member has confirmed
delivery, the group disappears from the queue. Merge history and each issue’s
Close review remain independent. The shared queue regressions cover PR #666
(repaired head) and #667 (unchanged head).

The shared leader saves the verified merge identity with its Merge result.
When an older result lacks evidence, Close checks the archived receipt against
the saved PR, selection, head, target, revision and tree. It checks both parents
in order and leaves the saved records unchanged. Run
`node --test scripts/shared-leader-acceptance.check.mjs` to replay review after
a restart and check that conflicting evidence blocks acceptance.

### Shared verification plan

A structured Node failure takes precedence over the same test inferred from
a GitHub job log. A standalone browser selector can use a passing scenario
anywhere in a matching group. Ordered groups still require their sequence.

While the final GitHub `test` job is queued or running, Merge shortens its
poll delay and prepares local preflight once the suite and repair receipts
are complete. Merge checks the workflow run, attempt, candidate, target and
receipt digest again before reuse. GitHub readiness and target freshness
remain mandatory. The goal is to merge within 30 seconds of required CI
passing when approval and all other gates are ready.

After a repair, only the failed checks run before pushing when the PR and
target still match and the failure has a supported selector. Focused browser
failures keep the scenario names and command in repair history. Merge records
`repair-verification-fallback` with the reason in Merge timing when it needs
broader verification. During fallback, Merge looks up prepared coverage using
the repaired commit and comparison target, even before it prepares the PR
candidate. A shared plan retains successful browser results across
repair, pending CI and final verification. Identical commands can share
results even when the runner executes scenarios in registry order. Different
targets, timeouts, settings and explicit order requirements stay separate.

Once GitHub confirms the published head, Merge compares the Work and repair
results, GitHub jobs, compatibility checks and shared PR member requirements
for that commit, tree and target. A member check may use matching GitHub evidence
after the repair passed locally. An independent proof request still runs.

When every Factory shard passes, Merge also reads the individual test reports
from that run attempt. A filtered Node check can use a broader file run if
every required case has one passing result in that file with compatible
settings. Missing reports, duplicate names, skipped cases and unsupported
selectors leave the filtered check local. The receipt records the job and
case IDs. A passing file alone cannot establish an individual result.

Merge retains successful local browser evidence for matching scenario
prefixes in the same plan. It checks the recorded output hashes, environment,
CI part, timeout and scenario order. Reverse-order runs stay independent.
Independent checks use up to four workers per group. Work checkpoints and
the initial named failure group finish before broader compatibility checks.
A repaired shared PR with passing Factory shards can run the remaining batch
suite alongside compatibility. Merge drains started checks before repair,
keeps results in plan order and still requires approval and a clean candidate.

While GitHub checks a published candidate or a pushed repair, Merge reserves
one worker for focused checks and uses up to three for independent compatibility
and affected checks outside the GitHub plan. The focused worker joins that
queue as soon as it finishes. A single worker runs them in
sequence. Within the attempt, prior failures take priority, followed by long
checks using measured durations or estimates. The pending queue can start
independent work beside a named group after the pre-push gate has passed.

The final affected pass verifies the prepared report and file hashes, commit,
tree, target, command, environment, timeout and case selection. Missing or
changed evidence leaves that check local. Retro runs separately. After
upstream integration, retained clean Work evidence can still cover a focused
check when the original commit is an ancestor with the same Git tree and
the execution context still matches.

The final pass still requires GitHub readiness, approval, a clean checkout
and the current target. A hosted failure stops scheduling more local checks
and lets running checks finish before repair. During CI, the poll delay is
at most eight seconds. The operating goal is a merge within one minute of
required checks passing for an approved, current PR.

Browser regression selection follows feature paths and failed suites. Shared
fixture, route and server changes keep broad coverage. Editing the scenario
registry, runner or Flow UI alone no longer selects every historical replay.
The optional coverage job runs alongside the required test job.

Merge starts retaining evidence in S3 as checks finish. Only the final save
publishes the manifest. It rechecks the files and retries missing uploads.
The attempt records the staged digest count, failed batches and remaining
wait in milliseconds under `evidenceStaging`.

### AWS investigation evidence

Use the [bounded diagnostics registry](../aws-diagnostics.md) and
[isolated benchmark procedure](../benchmark-stack.md) from a read-only snapshot.
The offline checks are `node --test scripts/aws-diagnostics.check.mjs`,
`node --test scripts/benchmark-controller.check.mjs` and
`node --test scripts/benchmark-worker.check.mjs`. They use simulated AWS
responses and two local directories. Live work requires separate approval.
