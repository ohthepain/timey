# Local factory UI

Use the moon, sun, or computer in the top-right corner of the Factory header
to choose **Dark**, **Light**, or **System**. Factory starts in System and
follows device appearance changes while it is open. Dark and Light keep the
chosen appearance. Factory remembers the selection in this browser on this device.

At the right of the header, choose Dark, Light or System. Settings and the profile button follow the theme choices.

Use the Listly setup walkthrough as the light mode reference for new Factory
views. [The shared palette](../../scripts/factory-ui/factory-theme.css) supplies
the light side of `light-dark()` for the workspace and issue list. Use white
panels on grey, teal for primary actions and selections, pale teal for guidance,
amber for warnings and red for errors. Keep queue rows and Flow cards compact.
Check both manual choices against the opposite device appearance.

The Factory settings gear opens **General** in a full-page view. The workspace
header is hidden until you close settings. **Project name** is the first setting.
It changes the header, Project Home and Boss greetings for this Factory installation.
Clear it and save to use the folder name again.

**Auto-restart** is off by
default. When you enable it, a confirmed Boss issue or final batch merge records
a restart request for that merge revision and destination branch. Factory waits
for the installed checkout to catch up without showing a pending banner or
delivery list. Other issues and batches can continue during this wait.

Update the installed checkout on the destination branch. Once it contains the
confirmed merge, Factory pauses new Flow blocks and lets active work finish.
Boss speaks on the Factory host before shutdown and after the replacement starts
listening on the Factory port with the expected revision. Speech uses `say` on
macOS and `espeak` on other hosts. If local changes block the restart, preserve
them before choosing **Retry restart**.

Use the [hosted Auto-restart scenario](verification.md#verify-auto-restart-on-a-deployed-factory-host)
to verify protected merges and both announcements on a deployed candidate.

**Restart server** pauses new Flow blocks immediately and lets active work
finish. On local servers, select **Fast restart** to interrupt acknowledged provider turns in
Work and Merge on playing routes. Factory waits for confirmation, saves partial
output and releases the execution claim through normal finalization. The new
server continues the interrupted block only if the attempt and route still
match. An uncertain interruption requires recovery. Manual blocks, stacked
Work, Night Run, merge writes and other operations drain normally. Fast restart
applies to one request. **Pull latest changes** starts checked and remembers your last choice
in this browser. Clear it to reload the installed checkout without fetching.

While the queue is running work, a banner warns you if an unfinished Git
operation or unresolved conflicts in the installed checkout block a pull.
**Dismiss** hides the warning in this page until the queue goes idle or the
blocker clears. Factory checks again on the next status refresh.

Choose **Cancel restart** while a manual or automatic request is pending,
draining or blocked. Cancellation stops the restart but leaves any required
revision in place. The dependent issue waits until Factory runs a revision
that includes the delivery. Once **Restarting…** appears, cancellation is
unavailable.

Closing a verified prerequisite with **Require Factory restart after merge**
schedules a local pull even if both Auto-restart and the manual checkbox are
off. Factory combines pending deliveries and checks each commit on the new
listener before continuing eligible saved routes. Hosted deployments still
use the operator deployment path.

Factory fetches the installed branch’s configured upstream. When the branches
diverge, the temporary merge checkout links the installed root and workspace
dependencies for commit checks after matching the lockfile and workspace configuration. It stashes staged,
unstaged and untracked edits during installation and reapplies them with their
index. If restoration conflicts, recover the named stash and resolve conflicts
before retrying. Factory uses a clean worktree when local edits are present.
Codex proposes conflict resolutions in an isolated merge. If judgment is
needed, resolve the merge in the installed checkout and retry. Review the listed
local commits before choosing **Approve push**. A normal push runs alongside
startup. A rejected push keeps work paused. After correcting permissions or
reconciling the branch, choose **Retry restart**. If the replacement fails, Factory tries
the previous revision and logs both attempts in `.issues/factory-ui/server-restart.log`.
If neither starts, Factory saves the startup errors separately from the push
result. On the next start, Factory keeps dependents paused and recognizes a
completed push without publishing it again.

**Update** is a separate General setting for a local Factory checkout. It starts off.
Update checks for new commits after the Run dispatcher has tried to start
queued work and the runner is clear to restart.
It restarts automatically only to load a newer upstream commit. If the installed
branch also has local commits, Update merges the two histories locally and
restarts on the merge commit. It never pushes those commits. Uncommitted
changes or merge conflicts leave the files and branch intact. The header
shows the error. Live permission prompts and active operations delay shutdown.
The replacement restores saved Flow approval waits and per-issue pauses.
If the operator paused Factory itself, playing routes resume when they press
**Play Factory**.

During idle recovery, Factory skips closures with a saved error or a blocked
Cleanup attempt for the current closure and cleanup generation. A retry or a
change to the saved flow updates eligibility. Cleanup waiting for a repository
lock can still resume after restart. Fixer reads saved flows only for local
attempt claims without an active worker.

After a Retro or Cleanup finishes locally, the Actions list shows the result
save while Factory retains evidence and confirms the result in shared storage.
If shared storage is unavailable during that save,
Factory saves the result for its Fixer and releases the active action so
restart can drain. The Fixer keeps the original issue claim until it confirms
the result and resumes closure without repeating the finished block. Its chat
shows the storage error and provides the Pause and Stop controls.

If Merge is still running when Fixer tries to resume it, that check does
not use the retry for a later confirmed blocked result. Fixer can resume
the same run once after storage reconnects and confirms that attempt.
If an interrupted resume has no receipt, Fixer can also resume once after
it reconciles the interruption and confirms the exact result of a newer
blocked Merge attempt on the same route. An active owner, Pause, Stop or
required Merge approval still prevents recovery. The [revision 24 replay](../../scripts/fixer-merge-resume.check.mjs)
checks both recovery and these safeguards.

If Factory loses contact with Work before saving a result, Fixer checks the
pending attempt’s progress journal and reads the original provider turn.
A failed command counts as finished. Fixer can mark Work failed and retry
in the saved checkout only when the owner and turn match, the provider
confirms interruption, and no command remains open. Pause and Stop still
prevent recovery.

When a provider reports a terminal connection failure, Fixer saves the next
retry time. It waits 15, 30 and 60 seconds between attempts and checks
ownership before resuming. Human decisions and permissions still require input.

Work returns failed ordered browser checks to the same conversation for repair,
even when the destination also fails. Automatic Publish PR reruns the required
browser checks on a repaired commit before pushing. After a merge timeout,
Factory polls the original PR for confirmation without sending a second merge.

The **Issues** category edits tracked execution defaults in root `folder.md`.
**Issue Lifecycle** displays the human-input rules from the project adapter and
the contents of `.issues/triage-labels.md`.
On wider screens, the Settings category pane follows the width of the workspace sidebar.
There is no policy preset selector. The lifecycle file defines saved states,
transitions, priorities, and closure reasons; it does not define the adapter's
human-input policy.

**Merge Repairs** stores independent optional skill, model, and reasoning-effort
overrides for test-repair workers dispatched by Merge. Unset fields inherit the
issue's effective settings, with the normal Merge model resolution. Clearing a
field restores its inheritance. These values do not change Work, branch conflict
repair, or other Merge operations. Each Merge attempt shows the settings used by
its test-repair workers in **Merge repair worker settings**.

The GitHub icon in the developer tools shows API requests made by Timey.
Failed requests appear in red parentheses when the count is nonzero. Open the
counter to see the latest 30 requests, newest first, with their repository, start
time, result, and duration. Expand a failed result to read its explanation.
Authentication, retries, and pagination count per request. Git transport and
commands run independently by coding agents are outside this history.
Projects on the same Timey installation share counts and history across restarts.
**Reset history and counts** clears both after confirmation.

The pulse icon and recorded-turn count open **Codex API requests and usage** in a popup.
The CPU meter to the right shows busy time divided by total time across all logical
CPUs on the Factory server, including all processes. Hover for the calculation.
Visible tabs refresh every four seconds. A dash means there is no recent sample pair.
Both the Codex and GitHub popups offer Reset to clear their request count and recent
history for this installation. Codex reset preserves quota information and other
activity categories; turns already running before reset do not restore old records. Recent Codex turns show
reported input, cached input, output, and reasoning tokens, time to first output
when reported, and total time. **Codex by issue** groups the retained turns.
**Repeated work** highlights matching submitted inputs, repeated block attempts,
and verification reruns with matching inputs. Matches are diagnostic leads.
They do not assign a cost or establish that a rerun was unnecessary.

**Shared stores** shows refreshes, waits, record operations, and counts of
cached views and joined refreshes since server start. **Git and verification**
shows times and outcomes for tracked repository operations and checks. Timings
and turn summaries are local and retain up to 120 entries per activity type.
They do not store prompt text, command output, or credentials.

The panel also shows the signed-in Codex account's remaining ChatGPT usage
percentages and reset times when Codex supplies them. The check starts no model
turn and is cached for five minutes. **Refresh** fetches current limits.
API key sessions use separate OpenAI API organization and project limits.

If the lifecycle file is missing, settings offers a preview and an explicit
**Initialize lifecycle configuration** action using the bundled template. Restore
the original file instead if the project used custom states. Initialization
creates only the missing file, preserves reports and existing configuration, and
starts no work. Retry a blocked flow step explicitly after setup. Read-only blocks
remain available while the lifecycle file is missing.

Codex Work declines interactive requests from MCP tools, such as a request to
verify access to Chrome. The Work turn can continue with another tool or
report the specific check it could not finish. Reviewable Git and command
permissions still use Factory's approval controls.

The default page opens **Project home**, with rolling seven-day issue statistics,
saved investigations, and investigation controls. Select **Manage investigations** on Home
to start an investigation or reopen a saved one in the workspace.
Select **Reports** beside Project Chat to browse published reports.
The badge counts unread publications for investigations you created.
**Needs attention** on Home links to each one. Opening a report clears
its alert across sessions. Browsing the list or another user opening the report
leaves it unread. Retry preserves read status. Generating again creates a new alert.
Reports published before rollout have no alerts.

Factory identifies the creator by the signed-in developer account within the
hosted operator account, or by the operator alone without a developer login.
Local Factory without configured accounts uses one local identity. On a local
server with developer accounts, sign in before creating an investigation to
receive alerts.

**Automate me** contains
the session history and the control to start a conversation.

On Project home, choose **View reports**, **Open Tests**, **Open Automate me**
or **Open Metrics**.
Reports offers **Back to Home**. In Tests, Metrics
and Automate me, **Close** returns to the previous workspace. If you opened
the page directly, **Close** returns to Project home.

On wide screens, the tabs sit at the center of the top row, with **Admin**
immediately after **Night Run**. **Running** or **Paused** and **Restart server** stay in the top row.
**Dev mode** sits immediately left of the Git hash. It starts off. Turn it on
to show the GitHub, PostgreSQL and Codex monitors, open actions, heap usage
and **Publish** in a second row. The switch turns Hemi Orange when enabled.
The browser remembers the choice across sessions and projects on the same
hostname, including projects on different ports. On narrow screens, the
controls wrap and the tabs sit below them.

Investigations always cover the project and use a selected branch, defaulting to
the branch in Project settings. Optional discussion retains goals and codebase
questions in the investigation conversation. Its ordinary route is Request,
Investigate, Generate report, and Create Issues. Either output can be removed or
run independently after a completed inquiry. Request shows the saved investigation
prompt and additional instructions alongside **Your words** and uses them the next
time Request runs. Create Issues saves uncovered work
as Needs approval and links matching existing issues without changing them.
Approval does not start work. Reports retains dated publications and evidence,
with optional discussion below the reader. Recommended prompts sit above the
report composer and send their full text with the selected report as context.
Open the **Investigation settings** tab to edit the branch, prompt, instructions,
or reusable setting. Use **Archive issue** above the issue tabs to archive an investigation.
Archived investigations retain report access and discussion without starting another inquiry. See the
[investigation reports design](../plans/investigation-reports.md).

**Automate me** runs the installed PStack skill through a guided Codex conversation.
History defaults to four weeks with an editable duration and uses only available
project conversations. Review the proposed skill and destination before **Apply**.
Choose project-local or personal storage, with optional activation as the project's
default for future work. Both operations save progress and provide Stop and Retry.
Opening or refreshing Project home starts neither operation. See the
[project home design](../plans/project-home.md).

Selecting an issue opens its [explicit flow workspace](../adr/0013-explicit-issue-flows.md).
When you switch issues, you can select a block and read its status and intent
while **Loading issue details…** appears. For eligible blocks, you can edit
the name, lane, iteration count and system prompt or pick an allowed skill
immediately. On grouped Work, use **Sub-issues for this run** to choose which
children to include. Sequential and stacked groups keep their prescribed order.
Drafts and selections survive the refresh. Save and Run still check the saved
revision. Publish and Merge wait for full details. When you return to an unchanged issue within
a minute, Factory can reopen its full inspector while checking for updates.
Hosted Factory shares project settings and block definitions between the issue
list and the inspector for up to ten seconds. While checking Git, the inspector
can use the same operator’s unchanged issue list for up to one minute. It
rechecks expired settings as soon as Git responds. On first selection, the saved
Flow opens while **Checking Git…** appears. Editing and running Work are
available during this check. Publish, Merge and starting branch changes wait
for the Git result, as does the Close preview for grouped issues. Queue and
annotation details initially come from the issue list and refresh with Git.
The inspector updates automatically when the results arrive. On hosted Linux
servers, a background thread starts watching the selected checkout so that
scanning its directories does not block the next issue switch.
Hosted Factory can reuse the selected issue's details for up to ten seconds.
A changed Flow revision, a project change notification or a manual refresh
forces a new read. Save and Run always use the current stored state.
The `flow` entry in the response's `Server-Timing` header measures milliseconds
from the start of the API read through encoding, before network transfer.

Share a Factory issue by copying its link or address, for example `/?issue=421`.
Factory uses its saved issue number across Open, Closed and Archive. Older
links containing the report ID open the same issue and update the address
without adding a history entry. An unknown number shows “Issue #421 not found”
for that number. API requests and storage still use the report ID.

The browser's Back and Forward buttons and history menu traverse project pages,
folders, issues, investigations, and blocks. A block URL opens the same block;
if the block has been removed, Factory opens its issue. If a folder or issue is
unavailable, use the browser controls to continue through history. Inspector
tabs, sidebar filters, and refresh keep the current history entry. Block drafts
stay in the current browser tab when you leave and return through either
Factory or the browser controls. Use the browser's link menu or a modified
click to open workspace links in another tab.

Understand uses a read-only checkout. Factory retains the final response as its
Block response artifact; the agent does not need filesystem write access to save
that response. Missing historical evidence remains a reported gap. Retro follow-ups
retain the source issue and receive a sanitized snapshot of its saved attempts.
Conflict and CI repair attempts retain their worker turn IDs and declared command
logs. The retrospective export lists each combination of attempt, repair, and
turn IDs once. It links the recorded turn and includes a copy of each unique
command log with its hash, including logs saved on repeated references.
It shows issue folders, a downward block graph, and a block inspector. Issue names
include their numbers and wrap. The **Worktree** menu appears in the branch status
row. Its tooltip says whether a worktree has yet to be created or was deleted.
**Open** opens it in Finder. **Update** merges the configured target branch into
the worktree and shows progress while it runs. When an update needs to merge
destination changes, it commits local work before merging. **Delete** requires
a clean worktree and asks for confirmation before removing the managed worktree
and local branch. Drag the sidebar’s right edge or focus the resize
handle and use the arrow keys to change its width. The inspector also resizes from
its left edge. Its left arrow widens it and its right arrow narrows it. Home and
End choose the minimum and maximum width for either panel. The browser remembers
both widths and keeps enough room for the graph.

At 1200 CSS pixels and above, the issue workspace shows the sidebar, issue
and block inspector together. From 768 to 1199 pixels, selecting a block
opens the inspector beside the sidebar. Select **Back to issue** to see the
issue again. Below 768 pixels, select **Sidebar** to browse issues, then
select an issue to open Flow. A block opens full screen. Use **Back to issue**
and **Back to Issues** to retrace those steps. Resizing changes which panes
fit on screen and keeps the current browser history entry.

Use the scroll icon in a list section's title row to scroll that list on its own.
The icon starts off so the whole sidebar scrolls. A section starts with up to five
items in this mode. Select **Show more…** to double the number of shown items,
up to the total available. Turn the icon on to scroll the full list and drag its
bottom-right handle to resize it. You can also focus the handle and press Up or
Down. The browser remembers the setting and dragged height for each list.
Showing more items preserves the saved height.

Select **Issues** in the header to open Project Issues. At the top of the
sidebar, select **+ New issue** or press **N** to create an issue.
The count beside the filters shows matching open
issues. Select the magnifying glass beside the count to show or hide **Badge**
and **Attention first**. The controls start hidden. The browser remembers their
visibility and settings, and the filters stay active when the controls are hidden.

The Inbox, Queue, issue, playback and connected runners show the current
operation separately from the workflow block and slot ownership. Hover over
a queue tile or focus it to inspect available timing, checks and reservations.
Follow **Waiting for #…** to the blocking issue. **Merging** means the merge
request is in progress. **Implemented** marks completed Work, **Integrated**
marks a contribution in a batch, and **Delivered** requires confirmation at
the final target. Closing the issue is a separate decision.

The owner can show changes immediately. Other runners see the latest shared
checkpoint on their next refresh. An unchanged operation can run for a long
time. **Unconfirmed** means Factory lacks current evidence, while **Interrupted**
means the owning runner has confirmed that the execution is no longer active.

The Factory header's **Queue** row shows issues with a saved Boss Run or Merge
request. A Boss batch leaves Queue as soon as Factory confirms delivery, even
while Close is pending. Open the **Boss** folder to find delivered batches.
Shared PRs stay in Queue during recovery so you can see which issues still
need attention. Once Factory confirms the merge for every member, the group
leaves Queue even if the issues are still open. You can still find the PR
in **Boss** under **PR delivery history**.

If a shared PR member loses confirmation between Publish and Merge, Factory
checks the original runner, claim, saved Publish result and archived delivery.
It can finish that same Publish attempt and replay the member’s checks on the
delivered tree when Merge is automatic. A stop, changed ownership or mismatched
evidence prevents recovery. Factory never publishes or merges again during
this recovery. A matching shared receipt confirms the target branch for
**Resolved**, including older receipts that recorded it only in the shared
delivery manifest. Acceptance is optional for issue closure. Only Fixed records acceptance.

Find unstarted issues in the left sidebar and select **Start** to
request a Run slot. A first Start can queue before Factory saves the initial
Flow. If another worker saves it during admission, the stale request cannot
take the slot. Start and Work keep a single queued request when a
prerequisite is outstanding. The Queue tile lists each outstanding issue once,
for example **Waiting for #748 and #749**. Delivered issues disappear from
the label on refresh. Follow the links in the issue, Inbox or Queue to
inspect each prerequisite. Start it separately if needed. Factory skips the
waiting request without taking a slot, then checks again during queue dispatch
and before Work. Delivery can release the wait before human acceptance. A
required Factory version must also be available on the serving runner. Once
only capacity is missing, the tile reads **Waiting for Run capacity**. Pause or
Stop the issue to withdraw its request.

If an internal Run reservation expires before an attempt starts, Boss keeps
the queued request while its caller is still waiting. Once that caller exits,
the next queue check removes the unclaimed request on its own runner. Shared
PR recovery can then verify the saved delivery without another merge or a
Factory restart.

Select **Compact queue** beside **Queue** to show just the status or merge
position, issue number and GitHub icon where applicable. Read the first row
from left to right. Each following row starts below the last tile of the
previous row and runs in the opposite direction. A lone tile with another
row below it spans the strip to connect both turns. Tab follows queue order.
Hover over a tile or tab to its link to read the title and any dependency
details. Select **Expand queue** to restore the scrolling row with titles
and prerequisite links. The Queue starts expanded and remembers your choice
when you reload the tab.

If Factory cannot check prerequisites, the issue stays queued. The Queue,
sidebar and remote tools show **Activity unconfirmed** and omit the previous
blocker link until a successful check identifies a blocker or clears the wait.

When a Run slot opens, Boss gives eligible Retros from individual and bulk
closures first priority. Retros can run together up to the Run limit. Running
work continues, and regular requests can use any remaining slots. If a Retro
fails, only that issue’s Cleanup waits for a retry or a decision to skip Retro.

The issue currently merging appears first with **M** beside the title.
Other merge slot holders follow under **Waiting to merge**. Eligible
merges follow in Boss admission order, starting at **M1** even when the slot is idle.
An open batch stays visible without a merge number while child work is pending
or Queue cannot read the run queue to check for it. A successful refresh assigns
a position once Boss can admit the final merge.
Working issues come next, then issues waiting to start. Both groups show
the oldest requests first. Paused issues come last. A paused merge loses its position. Scroll right or tab
through the row to reach more issues. Hover over or focus a batched issue to
reveal its Boss batch name. Issues in the same batch share a saved outline
color. GitHub issues show the GitHub logo after the title.

The pen beside the issue title opens **Edit nickname**. Open views update as
saved data changes. In Project Issues, **Refresh queue** checks remote queue
data on demand. Find **Inspect UI** and **View index** in the workspace sidebar
footer. Click **Inspect UI** again to exit inspection and resume normal
interaction. In Details, click the displayed model name to choose a model
where selection is available. The **.md** menu and definition refresh wand
appear on the same row.
Opening an unattempted issue aligns Starting point with the graph viewport's top.
Starting point includes a Git branch selector. It lists local and cached remote
branches by latest commit date, newest first. Branches sharing a commit remain
separate options. Selecting a branch saves its exact starting commit for this
issue. New issues snapshot the configured delivery branch's current commit. The
selector locks when work starts or a checkout exists. Selecting a branch leaves
the project's checkout in place.

Select a folder name to see its issues and actions in the center column. The
triangle beside the name shows or hides the sidebar rows. It points down when
expanded and right when collapsed. Choose a
selection strategy to see suggested issues and the reasons for selecting them.
Adjust the selection before grouping issues or starting overnight work. **Find
issues to add** can scan another folder or the open queue. Review the proposed
moves or choose automatic approval for that scan. To keep an issue out of future
folder moves, enable **Prevent moves into folders** on its Request block.

**Group into one** previews a master issue with the selected requests. Creating
it leaves the original issues linked and assigns their work to the master.
The master's sub-issue links are left-aligned.
Drag an issue from the sidebar, a folder view, or a master’s sub-issue list
onto a master to attach or transfer it. Attaching a proposal marked **Needs approval**
by dragging or choosing **Approve and attach** approves it without starting Work.
Creating a master follows the same approval rules. Factory attaches unstarted
issues directly and rewinds Request-only runs automatically. If an issue has
progressed beyond Request, confirm its rewind separately. Cancel to keep the
work and leave the issue unattached. Factory rejects running issues and leaves
their runs alone. Standalone **Rewind** still asks for confirmation. Drop a sub-issue onto a sidebar folder
to detach it and move it there. Use **×** beside a sub-issue to detach it from
the master without moving it to another folder. Transfers require both masters to be idle and
the Issue and Coordination stores to support the same transaction. On a combined
master, the lock on a sub-issue identifies where Factory tracks its progress.
Click the lock to confirm detachment. A sequential master shows the progress
wheel on the sub-issue it is working on.

#### Preserve work when creating a single-run master

Select the issues in the folder and review **Group into one**. For started
work, check each implementation commit, evidence count and local change.
**Preserve and reuse existing work** is selected when all contributions qualify.
A blocked or failed Work attempt can qualify even if it never published a source
checkpoint. Stacked and sequential masters cannot reuse work this way.

Finish or stop active runs and reconcile uncertain ownership before trying
again. Commit pending edits, including staged and untracked files. Resolve
published PRs, remote cleanup, missing evidence and incompatible stores or
delivery targets separately. Preservation never closes a PR or removes a
remote branch. To intentionally lose work instead, select **Discard existing
work** and confirm the destructive rewind. Approving a proposal does not
confirm a rewind. Cancel any confirmation to leave the selection unchanged.

Factory reserves the selected issues and the master identity together.
Before rewind, Factory protects each implementation with a Git reference
and verifies a full source bundle in an independent checkout. The contribution
manifest identifies the original base, commit, tree, history and evidence,
including ignored evidence files. It retains artifact references separately
from the recovery log. Keep those references until the master or restored
issue owns and verifies them. Garbage collection must respect surviving
owners, including archived masters and shared evidence chunks.

If **Grouping interrupted** appears, open **View details** on the form or an
affected issue. Check the last saved actions and confirm the earlier runner
has stopped. A timeout does not transfer ownership. **Retry grouping** claims
the saved operation with a new token and reuses its master identity.
**Restore original work** detaches partially attached issues and restores the
original contributions without resuming execution. An abandoned master returns
to **Needs approval**. Resolve newer edits or conflicting ownership before
retrying. Restoration is unavailable after explicit discard.

Use the original runner for local recovery. A replacement runner with shared
storage must reconstruct all preserved contributions and retrieve their
evidence. Resolve outstanding local cleanup on the original runner when
available. Shared recovery cannot remove a worktree on another runner.

The master starts idle. Select all attached issues for **Work**. Factory uses
the master's normal delivery baseline and
integrates the preserved contributions in review order before agent execution.
Resolve conflicts before continuing. **View preserved work** opens the original
execution history and evidence. The combined candidate still needs fresh
verification, separate proof for each issue and the usual review for one PR.
Include the current Work attempt ID (`attemptId`) and combined Git tree
(`candidateTree`) in each `subIssueProof` entry.

A single-run master shows live Codex progress and keeps its commentary after
the run. An attached sub-issue's **Request** tab replaces its block graph and
shows its original request and proof status. The sub-issue also links to the
master and shows **Master delivery** and updates tagged with its full issue ID.
Detach the sub-issue to restore its saved Flow. The master lists all individual
results under **Sub-issue proof**. In Merge, **Codex progress** and **Sub-issue proof**
start collapsed. Each keeps its open or closed state as updates arrive.
Codex can address an update to multiple attached issues by listing their IDs
in `[Issues: first-id, second-id]` after the progress marker.

The moon tab opens **Night Run**. Use **+** to create a draft, then drag issues
from the sidebar or add them with the picker. Order the issues and save the
draft. The **×** confirms removal of a draft or hides a finished run while
retaining its history. To remove a finished report and its timing history,
select its tab, choose **Delete** in **Plan**, and confirm. The issues and their
current state are kept. Running tabs stay visible until the run ends. Use
**Same blast radius** to review possible master groups or **Different blast radii**
to review the overlap among independent work items. A master uses the first selected issue's folder and
target. Its children keep their own folders. The issues must be eligible and
share compatible stores and a target. Creating the master also saves the draft
with the master in the reviewed order. Select **Stacked Master** for a bug or
feature group to run child Work in parallel where dependencies allow and deliver
through a single final PR.
See [Stacked Master delivery](issue-delivery.md#stacked-master-delivery).
Select the ghost icon beside **+** to plan the current draft. **Plan folder** in
the **Plan** tab opens that same conversation with the selected folder. In a
folder, the ghost icon beside **Create master issue** opens **Plan Night Run**
and adds that folder to the current draft's planning scope. If a draft save is in progress,
Factory opens the planner after it finishes. The draft remains editable above
the conversation. Ask the planner to review or add folders and revise the
proposal. It explains the proposed Master modes, standalone issues, dependencies
and deferrals.

**Apply proposal** is the approval to create the proposed Masters and typed
**Depends on** annotations, then save the idle draft. Apply checks the current
draft and issue eligibility before writing. A partial result retains completed
writes and explains where it stopped. Retry reuses the recorded operations.
Replanning can include existing Masters and dependencies from earlier proposals.
Starting the run uses its separate control and the saved draft's existing checks.

**Start overnight run** uses the saved order and each issue's configured Merge
policy. The ordered list displays the run result and current issue status,
with children below their master. Automatic Merge proceeds after GitHub
confirms readiness. Human-first Merge waits for approval in the issue.
The project default is Default delivery. Choose a run override in **Plan**
to use poteto-mode or a Markdown skill in `user/night-run-skills`. Use **Open Markdown**,
**Copy Markdown**, or **Create project override** to inspect or customize the
instructions. A started run retains the exact Markdown and hash it loaded. Open
the run in **Delivery timing history** to read that version after closing its tab.

Default delivery uses the saved Retry control for a recoverable failure and
continues the route after verification. A required approval or pending input
pauses the affected issue while other eligible issues continue. The run lists
children detached through Stacked Master, their retained blocker or reason,
and the result of any independent continuation.
See the [folder design](../plans/issue-folder-strategies.md) for the master issue's
acceptance and detachment rules.

Open **Delivery timing history** in **Plan** to compare retained Night Runs by
grouping mode and original sub-issue count. The means use measurements from
deliveries that reached their finish condition. Savings estimates use standalone
runs with matching request types, folder, target, and finish condition. Factory
adds the mean standalone duration for each sub-issue type to estimate delivering
the sub-issues one at a time. Each estimate shows elapsed and worker time savings
separately and counts the distinct standalone runs used. Resumed runs and groups
whose membership changed still show their costs. Factory excludes them from
savings estimates.

Expand an issue's timing row to see when delivery reached its configured finish
condition, both from Night Run start and from the issue's own start. Worker time
adds recorded worker attempt and repair durations, so concurrent children each
contribute their time. The phase list includes waiting and verification evidence.
A new run after a pause keeps the earlier report and counts only worker attempts
it starts. **Unknown** means the run has insufficient timing evidence. A
recorded duration of zero displays as **0 ms**.

An empty chat composer can show one faint next prompt from the latest
assistant reply. Press Return or click Send to send the visible text once.
Press Tab to edit it first. Typing hides the prompt. Clearing your draft
brings it back if the same reply still applies. At a natural stopping point
the composer stays empty. This works in Discuss, notes, issue and folder
chats, Night Run, report and Markdown chats, the pinned and floating
composers, investigation discussions and Automate me. Sending a prompt
uses the usual permission checks. It cannot approve work or apply a skill.

The latest completed reply can suggest any number of distinct prompts and
actions in order of relevance, including none. Catch up and Prototype appear
when useful. Selecting Catch up sends `$catch-up` with the full skill in the
current thread. When Catch up comes last after two or more suggestions,
it wraps with the preceding button if they fit together. Asking for context
keeps **Needs input** on unanswered requests in the chat and its related
Fixer chat. Suggestions grant no approvals.

[Note discussions](../plans/local-notes.md#discussion-and-issue-creation)
include Next and Prev in the same list whenever those neighbours exist.
Factory checks the note and destination again before acting.

Destination uses the issue's resolved target branch by default. Starting point
remains a separate choice. Open the destination picker to list
branches on the configured GitHub remote, labeled with the configured remote
name (for example, `origin/main`). Selecting a branch pins it. Choose
**Follow starting branch** to restore the default. A local starting branch matches
the configured remote by name. A starting branch from another remote requires an
explicit destination. Older issues with a PR use its GitHub base. Destination
locks when the issue has a PR. If GitHub reports a changed base, accept that base
in Destination before running Publish or Merge.

The issue number appears in smaller text to the left of the title in the center
column. Use the pencil next to the title to rename the issue. The browser tab
shows a short nickname generated from the current title, prefixed with the issue number when the issue has one. Select **Edit nickname**
beside the issue title to save a custom nickname that stays through title changes. Clear the field and
save to restore the generated nickname. **Start** or **Resume**
runs the route; Publish runs when the candidate and destination checks pass. When running Publish directly,
review the title, source and destination branches, verified commit, and exact PR
description. The description contains Goal, Requested proof, and Original wording
from Request, with empty sections omitted. On later runs, Publish shows pending
title and commit changes and preserves the existing GitHub description. A
matching title and commit show **PR is up to date** with the link. **Confirm
current PR** completes Publish using the existing PR.
Publish and Merge retry temporary Git transport and GitHub API failures after
increasing delays. If a push or PR operation loses its reply, Factory checks
the remote state before trying the write again. An extended outage pauses the
block and retains the last error. When Merge resumes, Factory fetches the
configured target branch. If the issue branch already contains the fetched
commit, Merge continues immediately. Otherwise, Factory merges that commit into
the issue branch before continuing. For a protected Boss batch, Factory first
validates and adopts any landed batch repair so the target merge includes it.
A failed fetch or a merge conflict pauses
Merge and shows the reason. If a previous write lost its reply, Factory still
checks the remote outcome before repeating the write.

Work and Merge run focused tests and retain their results. Publish uses the
committed issue branch to create or update the PR.
The PR menu beside Worktree and Close shows the PR number. **Open** opens the
pull request. **Approve** opens the GitHub review page, where you submit the
approval using the GitHub account signed in to your browser.
The Worktree menu's **Open Terminal** option opens macOS Terminal in the
selected issue's checkout.
Closed issues open with Destination aligned at the bottom. Other issues center
their running or most recently attempted block within the content's scroll range.
The graph has 16 pixels of edge room. Column scrolling stays local, with native
bounce where supported and no pull-to-refresh. Selecting a block scrolls only enough to reveal it. The
circular plus button adds a step. The center-column Start/Resume/Pause control runs
the route one eligible block at a time. A confirmation link appears in the header
when the route reaches a protected block. The Run, Retry, Recover, or Stop button
beside the selected block's name controls that block individually.
Flow is the Factory workspace.
In the **Issues** tab,
you can filter and sort saved issues, edit shared fields across an open selection,
and archive a closed selection.

Editable work and protected operations require the project policy, human input,
credentials, and retained evidence. In the block inspector, **Progress** opens
to **Codex commentary** by default. It shows live updates from the selected
block and puts the saved attempt summary above them when the run finishes.
Choose **Full output** for detailed output and earlier attempts. The selected
tab carries across blocks in the same browser session.

Blocked commands show the error lines in **Full output** and link to the full
log. Known errors include a plain-language explanation beside the original output.

The Artifacts tab shows the selected block’s latest run. Expand **Previous
artifacts** to see the surviving files for an earlier run. **Inspect** opens the
raw text. Turn on **Restate** for a version that follows the bro skill’s
plain-language guidance.

The Details tab shows declared **Inputs** first. Each input can use a Manual
value or a matching upstream **Source**; unique Markdown source matches are
selected by default. **Outputs** are read-only fields from the latest run, while
earlier results remain in attempt history. The collapsed **System prompt** section
lets a block use prompt text or one of the skills allowed by its Markdown.
Select a passage in the prompt and use the usual copy shortcut to copy that passage. Block
Markdown can type fields as `text`, `long text`, `number`, `boolean`, `choice`,
`filename`, or `url`; untyped fields use text controls. Choice options are JSON
arrays. Filename inputs choose repository files and save relative paths; URL
outputs open only valid HTTP(S) links.

Every button provides clear feedback when activated. Show immediate progress for
asynchronous operations, then report success or failure. Use a popup or toast for
operations that run outside the block graph, such as updating a worktree. Keep
block execution progress in its block.

### Import an existing project

Run `pnpm factory:ui` for the local project selector. Without a registration,
Factory shows Add project and leaves the current checkout alone. Enter an
absolute primary checkout path. To clone, enter a new destination and a trusted
HTTPS or SSH Git URL. Use Git's credential store instead of embedding a token.
Factory keeps registrations, draft overrides, validation logs and history
archives under `~/.factory` or `FACTORY_INSTALL_HOME`, outside project folders.

Review the audit sources and unknowns. Next saves a private draft. Apply a
remote change only after reviewing the URL. Stop the selected workspace and
save local edits before switching its branch. Other open workspaces continue.
Check deployment triggers and confirm the delivery target independently.

Open **Preview factory.operations.json** in Review to inspect the exact shared
file. Initialize creates only the local issue store. If the file is missing,
Factory keeps validated settings private and supplies them in the isolated
issue checkout before dependencies run. Include the file with the application
change in the first PR. Setup neither publishes changes nor verifies the
candidate. Existing settings take precedence over detected commands. Reconcile
draft overrides and local edits before validation. Keep credentials in the project's ignored `.env`. List only
variable names in Environment names. Validate runs trusted shell commands with
your local account in a disposable worktree. A worktree does not sandbox code.
Review the commands, scripts and database destinations first. Use Test next to a command to run it with its prerequisites without
authorizing later runs. Services and migrations require this separate action.
Start scheduled workers manually only after checking their effects. Check
validation gaps even after a pass. Revalidate changed commands before Work.

If another issue lands first, update your branch from the actual target and
verify the combined change again. Resolve differing settings in review.
Factory checks the file from the candidate commit against the private review
and checks the environment again. Once the delivered tree matches, new issues
use the versioned file. A new installation needs its own validation.

Open workspace starts the project's Factory on a separate loopback port.
Use its Settings for active provider, storage and approval controls. Stop it
before removal. Preview Remove Factory describes the archive and cleanup.
Resolve nested worktrees and symlinks before archiving. On reimport choose
Start fresh or Restore history. Deleting archives requires typed confirmation.

### Open a single project

Run `pnpm run factory:ui -- --project /absolute/path/to/timey` from a checkout
containing this adapter. Open the printed loopback URL. Project settings can initialize
only a missing lifecycle file; it does not replace reports or create a registry.
The selected checkout owns the issue records and delivery configuration, so choose the
authoritative project rather than an old worker checkout. In live mode the
server uses browser assets and the restart entry from the installed adapter
checkout. Updating code uses managed deployment with exact passing verification,
HTML and authenticated queue probes. The in-page restart refuses changed installed
source; the external restart command below can install an already verified checkout.
Use `--port NUMBER` only when a fixed local port is needed.

Timey shows **Factory** in the account dropdown for signed-in users designated
by [the server-side link setting](../../AUTH_SETUP.md#factory-link-in-timey).
Local Timey links to the selected project checkout. A hosted Factory uses `FACTORY_PUBLIC_ORIGIN`
and an operator allowlist; deployment controls stay on the loopback address.
The [deployment guide](../deployment.md#hosted-factory) is the staging setup.
The live Factory launcher records its bound
port and instance ID in the project's `.issues/factory-discovery.json`. Timey
checks the loopback health response for the matching instance ID and hides the
link when the instance stops responding. The check also rejects a stale record
when another Factory takes over its port.

The queue and issue screens read actual reports and the dispatch ledger through
the existing factory helper. The issue page polls an issue endpoint that returns only the selected report, its assignments, and its runs. The queue page fetches the queue separately. Each queue refresh projects saved run history once
and reuses that projection for lifecycle availability; dispatch still reads current
history and applies its guards. No history projection is cached across requests. Refreshing and filtering are read-only. Lifecycle
stages come from the configured role mapping. Human input remains separate from
stage, worker completion and code integration. Links use the report's Parent,
Blocked by and Related sections; reverse links are computed from those explicit
references. Reports are displayed as escaped text, never executable HTML.

The queue toolbar has an icon-only **Refresh queue** button beside the settings
and create controls. It requests the current queue data and redraws the view in
place, without reloading the browser page.

Below the issue table, the queue shows the latest saved evaluation's decision and
next action. Earlier evaluations and the full diagnostics for the latest one are
inside the collapsed **History and diagnostics** disclosure.

Under the issue number, the issue screen shows the working checkout's current
branch and short HEAD commit, with the full hash available on hover. It uses
unfinished worker work first, then the assembled issue branch, then the last
worker checkout. Detached or unavailable checkouts and issues without assigned
work are labeled explicitly. Only the selected issue's Git identity is read
on refresh; the running server's branch is never substituted.

The issue screen shows configured lifecycle history as numbered expandable steps,
except Prototype, Implement, Verify, Commit and Final review. Their saved report
events and assignments remain unchanged, but they are omitted from the issue's
step list and queue filters. Issues currently in one of those states remain in the
queue, display a generic queued status, and do not offer lifecycle Progress
controls. Strategy controls remain the active work path. Opening a visible step
does not advance the issue. Stage expansion is preserved while live results
refresh. Earlier visible stages are not marked complete merely because the issue
currently sits later in the lifecycle. Saved timestamps and report notes provide
history where it exists; missing historical transitions are not reconstructed.
Unmatched assignment kinds stay visible under Other work.

### Files and issue folders

Search at the top of the left column matches saved note text, issue titles and
issue numbers across folders, including closed and archived issues and saved
GitHub issues. An exact issue number comes first. Clear Search to return to
your folders and Inbox filters.

In Local notes, use the checkbox on the left to complete a note. Click the
text to edit it. Drag the handle on the right or focus it and press Alt+Up
or Alt+Down to reorder the note.

The lists below Search scroll together. Local notes and each issue folder
also have their own scroll region. Drag the bottom-right grip or focus it and use
the Up and Down arrow keys to change that list's height. Each height is saved
across browser sessions. The column's width handle stays at its outer edge.
If Factory does not confirm a note save within ten seconds, the editor keeps
the draft and enables Save again. Retrying a new note uses the same note ID,
so a lost response after a successful save does not create a duplicate.

Open **Factory settings → Skills** beside **Flow**. Select a collection to
inspect its skills, or search by name or description across collections.
**Factory System** and **Uncollected** are permanent. Standalone project skills
appear in **Uncollected**. Use **Override** to customize an original for this
project. **Compare** shows the original beside your draft. **Reset** restores
the latest original.

Use **Add collection** to preview a trusted GitHub repository URL or a directory
on the local Factory machine. Relative paths start at the project root.
Resolve name conflicts before importing. **Update** previews the source again
and keeps your overrides active. **Delete collection** lists the originals to
remove and the customized copies to keep in **Uncollected**. Neither action
changes the source.

The sidebar omits the bundled and project `flow/` folders. Open **Settings**
to manage blocks and definitions. Other project files and added folders stay
in the sidebar. Use the plus icon on a writable folder row to
create a subfolder. Drop an outside folder onto the sidebar to browse it
in place. Files under `user/` are editable. Use **Install project skill** on
`user/skills/<name>/SKILL.md` to make the skill visible to Codex. Custom flow
definitions live in `user/flow/definitions/`.
The Flow dropdown lists valid definitions for the issue’s type and shows user
Flow names in italics.

Set `skill: my-skill` on a block entry under `blocks` to override its default
and issue-level skill. Use `skill: null` for **No skill** or omit the field to
inherit the default. For an issue already using the Flow, use **Rebuild flow**
to apply an edited definition.

Select a Markdown file in the left column or choose **Open Markdown** from an
issue's Flow or block menu to open it in the center column. Edit the source or
toggle **Rendered Markdown**. The menu next to the filename copies the absolute
path, reveals the file in Finder, or shows it in the project Files sidebar. Issue
evidence outside the Files sidebar returns to its issue view. The template picker starts at **None** for
existing files. **Save as user flow**, **Add user skill**, and **Save as user
skill** open drafts with the matching template selected. Use **Save** to write
the draft. Saved Flows and skills are available for explicit selection in their
menus. A Flow's **Preview** reads the unsaved draft and displays its blocks and
dependencies without starting a run. Validation feedback leaves **Save** available
for work in progress.
**Tab** inserts two spaces in the Markdown source, local note, and proposed
skill editors. **Shift+Tab** moves focus out of the editor.

**Chat** opens a saved conversation below the source. It uses the current draft,
selection, and file type. The chat header has a **Close Markdown chat** control.
**Tab** accepts a composer prediction as editable text. The composer also offers
**Reword**, **Bro**, and **Comments please**. Drag the bottom edge of the source
or the composer to change its height, or focus the edge and use the arrow keys. Chat edits stay in the draft until you save. If you have
edited the same text while a reply was running, the chat shows its proposed
replacement and preserves your draft.

Select a folder and click **Chat** to open its discussion alongside the folder
contents. Both panes start at equal height. Drag the divider or focus it and
press the up or down arrow to resize. Reopen Chat in a folder to return to its
saved conversation.

On the project page, open **Admin → Prune worktrees** to review stale Git
worktree records and their local branches. The button opens a preview. Check the
comparison branch and the selected entries before applying the batch. A branch
whose tip is outside that history requires explicit selection. Entries used by
open issues or whose checkout directories still exist are kept. The results
show what was removed, skipped, or failed.

**Admin → Preview remote branches** lists branches from the configured GitHub
delivery repository. A branch qualifies when its exact tip is already in the
delivery branch's history. Squash-merged branches may still have a different tip.
Factory keeps protected branches, branches used by open pull requests on either
side, the default and delivery branches, the shared issue queue, and the standard
`main`, `master`, and `dev` branches. Select the branches you want to remove,
review their names, and confirm the batch. Factory rechecks the live GitHub
state and submits only the still eligible branches, with their reviewed commit
IDs. Refresh the preview if GitHub does not confirm the outcome.

**Admin → Preview local branches** starts from local Git branches. The
comparison defaults to the configured delivery branch when available. You can
choose another local or remote-tracking branch; the comparison uses the locally
known commit. Factory keeps branches named by worktrees, including missing
checkouts, and branches referenced by open or unarchived closed issues. A
reference from an archived issue alone does not prevent cleanup. Factory
also keeps project and comparison branches, and checks protection for the configured
GitHub repository. Select eligible
branches, review their names, then confirm. Factory rechecks the reviewed tips
and references before deleting local refs.

In **Issues → Archived**, **Delete selected** can remove a master and its
sub-issues in one reviewed batch. If a selected issue is kept because of
references, Factory checks it again after all the issues holding those references
have been deleted in that batch. References from issues outside the selection
still protect the referenced issue.

**Admin → Preview archived issues** lists archived reports for permanent
deletion. Select one or more reports and optionally select eligible local
branches under each one. Branch selection starts off. Review the exact reports
and branches before confirming. Factory keeps reports that were restored or
changed after preview, and keeps branches that fail the local cleanup checks.
The results show report and branch outcomes separately. This deletes the local
archive copy and selected branches; separate issue cleanup owns worktrees and
conversation data. The issue's display number remains reserved.

To use `$prune-worktrees` from Codex in another Factory project, copy the
bundled `.agents/skills/prune-worktrees` folder into the project's
`user/skills/`, then use **Install project skill** on its `SKILL.md`. The skill
uses the live project's Admin preview and confirmation.

Folder rows share their triangle, type, color, and spacing. Issue folder names
are italic. Click a folder name to open its landing page. Its triangle expands
the contents. A folder without `folder.md` shows its name, **System folder**, and
**Create folder.md** when it belongs to the project. Installed and external
directories remain browsing-only. Finder and Delete use adjacent icon buttons.
Deleting confirms a move of the real directory and its contents to macOS Trash.
Installed folders use the same action and identify their role in Factory in the
confirmation. Move assigned issues out of a folder and its subfolders before
deleting it. Choose a replacement before deleting the default issue folder.

In a Factory chat, ask to remove a named folder to move it and its files to Trash.
The chat checks the same default-folder and assigned-issue rules as the sidebar.
Removing a GitHub-backed folder removes its local configuration. The repository
and its GitHub issues remain on GitHub.

In local folders, **Open issues** and **Closed issues** follow the current
catalog location for regular issues and Investigations. An older copy of a
closed report in the open directory does not put it back on the open list.

Create `folder.md` in a project-owned sidebar directory to enable issue actions.
A subfolder created inside an issue folder receives its own settings file.
Use **Move existing issue folders** to convert virtual folders and
store assignments on the issue reports. The sidebar lists Factory and GitHub folders together.
A GitHub icon precedes each GitHub folder name. Choose **New folder** or
**New GitHub folder** above the list to create a folder and its `folder.md`.
For GitHub folders, confirm the repository in the creation dialog. Hover over
a truncated name to see the full folder name. Use **＋** beside a GitHub
folder to draft a new issue for its repository. Open the folder to find the
GitHub link below its title.

Open the folder to see **Open issues** by default. Choose **Closed issues** under
**Show** to switch lists. **Select all** applies to the visible list and switching
lists clears the selection. Start and master creation use the selected open
issues’ Factory workflows. Choose a Factory folder for the master. **Delete
selected** reviews deletion of Factory workflows only and keeps the GitHub issues.

In Discuss, ask to create an issue in a named GitHub folder to publish directly
to its configured repository. Discuss can look up the folder with `issues_list`.
It sends a title and Markdown description in one request and returns a link
with the GitHub issue number. If publication fails, Discuss reports the error
without creating a local copy. An ordinary Inbox request stays local.

Issue actions stay above the tabs. **Pause** lets the current block finish.
**Pause Work** or **Pause Merge** interrupts the current attempt and keeps its
progress. A merge already sent to GitHub must finish confirming. Open **Flow**
to choose a flow or use **Rebuild flow** above the diagram.

Expand a GitHub folder to see its saved issues. Each row
starts with a status indicator, like a Factory issue, and shows the GitHub
logo after the title. Select an issue to open the full Factory issue
page with Flow, Chat, Issue settings, Start, Rebuild flow, and the same approval
checks. Opening the page keeps the issue on GitHub and starts no work. **Open
on GitHub** opens the authoritative issue. Factory retains its own flow, approval
and conversation history under a stable ID. Titles, request text, and Close and
Reopen decisions made from the issue page are saved to GitHub.
When delivery is confirmed, **Close** appears in the issue header, including
for issues delivered through a Boss batch. Select it to review and confirm
closure.
Hover over an issue row inside a GitHub Issues or Factory Issues sidebar folder,
or focus the row with the keyboard, to reveal **Chat** and **Play**. Chat opens
that issue's conversation. Play starts or resumes its planned route on the
current page and requires the same approvals as the issue's Start and Resume
controls. If Play needs to update the branch before retrying Work, it retries
the same attempt once after the update succeeds and the prerequisites still
pass. If Work fails again, the route pauses. Use **Reply and continue** to
confirm a pending answer. An issue comment grants no answer or approval.

**In progress**,
**Blocked**, **Closed**, and **Archived** are separate status views. Each Factory
folder shows its assigned issues and count. Expand or collapse it with the arrow,
select its name to open its actions, or use its plus button to create an issue there. Drag an
open issue onto a folder heading to move it. Every issue belongs to a folder.
The New issue dialog uses the project's default issue folder. A folder's plus
button explicitly chooses that folder. Older reports without an assignment belong to
**Inbox**. The destination expands after the move. Issue move restrictions
and active-work checks still apply.

Shift-click a Factory issue row to toggle it in the drag selection. You can select
rows across folders. Control-click two rows in one folder to select the
displayed range, including both endpoints. Control-click in another folder to
start a new range there. These clicks keep the current issue open.

Drag a selected row to move the group to another folder or attach it to a
master issue. The existing destination rules apply to each issue. A successful
drop clears the selection. A failed or canceled drop keeps it for retry.
Click outside the left column or click a non-issue item in that column to clear
the selection.

See the
[sidebar folder design](../plans/factory-sidebar-folders.md) for the planned
report storage migration.

### GitHub issue workflows

Open a repository issue in Factory to use the normal approval and Start controls.
Factory refreshes the issue body and comments before each attempt and pins the
inputs in its Details. A failed refresh prevents the attempt from starting.
GitHub status appears beside the issue link. An incoming Todo leaves Factory
approval in place. Repeated checks of an unchanged GitHub closure still reconcile
claims and queued work without notifying the list again about the same pause.

Idle GitHub issues are checked every 15, 30, 60 and then 120 seconds
while their saved state stays unchanged. Local changes, queued or active
work and explicit checks bypass the delay. A poll shares one folder and
block catalog snapshot. Paused shared delivery reservations and their
members still check for deletion without loading complete histories.
An archived batch with blocked Cleanup waits for explicit retry.

The prompt scheduler checks known queues every 1.5 seconds. It discovers
additional queue files at startup, on lifecycle changes and every 15 seconds.
New prompts submitted here register immediately. The PostgreSQL chat inbox
keeps the pending Boss question until a message revision changes.

Each 15-second Boss recovery cycle shares one issue list across restart,
closure, shared delivery and GitHub checks. Restart checks load the full Flow
only for potential Factory blockers. Reporting and status reads skip generated
accepted results. Full reports retain that evidence.

Project Home polls every 20 seconds while idle and every two seconds during
active Home operations. Local Notes reuses the project root for the server
session and reads the current notes on each request.

Flow caches a compact copy of each saved flow for list and sidebar rows.
It keeps status, graph previews and delivery information, omitting detailed
logs, evidence and Cleanup resource lists. A changed or replaced file is read
again. The investigation list and decision inbox use issue headers and
compact Flow records. The selected issue and actions still use the full flow.

When Flow builds the issue list, grouping checks share one copy of lifecycle
progress for that request. Later requests read current progress.

Every GitHub issue run verifies ownership before starting. With **Issue coordination**
set to PostgreSQL, Factory stores the claim in the project's Coordination store
under `github-run-claims/`, keyed by the GitHub issue node ID digest. Other
coordination providers use a branch in the issue's repository. The Issue store
selection alone has no effect on ownership. If verification fails, the run stays
unstarted. Factory releases the claim when the run finishes.

Before switching, drain active runs and update every runner for the repository
to use the same PostgreSQL database, project ID and Coordination store ID.
Older runners cannot see PostgreSQL claims. Factory checks GitHub for existing
claim branches before acquiring a PostgreSQL claim. Wait for the old runner to
release its branch or review it in **Ownership** and confirm recovery if eligible.
Factory never automatically replaces a branch when using PostgreSQL.

Choose **Ownership** to see the runner, its last check-in, the current block
and GitHub status. **Refresh** checks again. Use **Stop paused run** to release
a paused run owned here. On the owning machine, **Stop worker** stops the
reviewed attempt and **Resume** continues a paused route.

While it owns a claim, Factory checks in every two minutes, including while
paused. Five missed check-ins allow the next run to replace the expired claim
unless it was protecting publication, merge or closure. Losing ownership stops
the original runner at its next check. The ten-minute window tolerates short
network outages. A missed check-in cannot prove that a remote process exited.

**Recover ownership** releases an unreachable or legacy claim. For older
claims Factory displays GitHub’s creation time because no heartbeat exists.
Review the GitHub outcome and any in-flight delivery before confirming a
legacy or protected release. Recovery does not stop another machine or change
GitHub’s closure reason. Recover retained attempts in Issue settings first.
A changed claim requires a fresh inspection.

Checking for existing branches requires Contents read access. For branch-based
claims and manual branch recovery, credentials need Contents write access and rules must permit
Timey to create and delete the reserved `timey-issue-claims/*` branches. The
claim commit contains a run ID and a runner identifier that includes the host
name. These identifiers are visible to readers of the repository.

Factory updates a single progress comment with run state, blockers, input requests,
and GitHub links. Repository-native statuses are used when available. They do not
require a GitHub Project. Closing the issue in GitHub cancels queued work and
requests a safe stop for active work. The previous attempts and evidence remain
in Factory, and Factory checks the GitHub issue again before publishing or merging.
Reopen in GitHub and explicitly start or resume in Factory when ready.

### Folder settings

Root `folder.md` stores version-controlled project defaults. Each issue folder's
`folder.md` can override any inherited field listed in the installed
`factory/system/folder.md` reference. Missing fields and `default` follow actual
parent folders, then the project, then Factory's built-in fallback. The page shows
the resolved value and its source. The reference is excluded from folder discovery.

**Issue defaults** shows target branch, skill, model, and effort. **Folder
defaults** contains the other settings, including the storage profile and
repair controls. Both sections start collapsed every time a folder opens.
Folder views indent sub-issues under their master without divider lines. Each
issue shows its current status beside its title, using the same indicators as
the sidebar. Running work shows a spinner. Implemented issues show a green
checkmark, and delivered issues show a gold ribbon.

Use **Delete selected** in a folder to review the selected issues. The dialog
lists the open issues eligible for permanent deletion. Use Tab or Shift+Tab to
reach a blocked issue and Enter to open its reason. Cancel to keep the selection
or confirm to delete the listed issues. Factory checks eligibility again and
reports any issues it kept.

Open the action count in **Dev mode** and find **Background Jobs**. Each
Permanent Delete job shows its current issue, progress, cleanup status and
reasons for retaining issues. The header Pause affects foreground work only.
Use **Pause** and **Resume** on the job to control it independently. **Cancel**
skips the remaining issues. Factory finishes cleanup for any issue already
deleted. You cannot undo deletion or recover discarded work. Completed and
cancelled jobs stay here until you choose **Clear history**. This keeps the
store's deletion receipts.

Before scanning shared history for released S3 objects, Permanent Delete checks
that local reports and discussion attachments are readable. If that check fails,
cleanup retries later. Factory checks the local files again after the shared scan
before it deletes any objects.

Open an issue and choose **Delete issue** to review it individually. You can
also use **Delete selected** in a folder or in **Issues → Open**. For a paused
run with managed resources, Delete uses Rewind to close draft PRs and remove
the run's worktrees and branches before deleting the report. Rewind discards
uncommitted changes. A cleanup failure keeps the report so you can resolve
the reported problem and retry. Deleting a master leaves unselected sub-issues
open. Deleting a sub-issue removes it from its idle master.

**Is default folder** appears first in Folder defaults and never inherits. Exactly one issue folder
is the default for creation without an explicit destination. Zero or multiple
defaults show an error. The magic wand lists missing fields and preserves all
existing fields, comments, and Markdown when adding them. A red wand explains
invalid settings and previews proposed corrections. Unsafe syntax opens for editing.

The issue list switches between **Open** and **Closed**. The top checkbox selects
the displayed results. Text Search matches displayed issues; AI Search sends the
natural-language query and all folder issues in the chosen view through a prompt,
independent of checkbox selection or earlier text filtering. It returns explanations
without changing issue records or selection.

**Start all** and **Archive all** preview checked issues and report each outcome.
Subset selections use **Start selected** or **Archive selected**. Starting uses each
issue's saved route and preserves its eligibility checks and confirmation stops.
Grouping requires each selected issue's PR target to match the folder's resolved
default target. Copying a selection strategy creates an editable file beneath
`user/selection-strategies/` and selects that copy without changing the built-in.

## Open an issue directly

A direct issue link shows the last saved title and Flow graph while Factory
loads current issue details. Editing and run controls become available after
the current view arrives. The issue sidebar and project tools load in the
background.

The Flow page includes its startup code so graph rendering works during source
updates while the running Factory process still uses its existing asset routes.

## Queue sorting

The queue defaults to merged issues, then running issues, then queued issues. Other
statuses follow in saved implementation order; ties within each named group also
use that order. Select Implementation order to drag rows and change the persisted
order in `.issues/implementation-order.json`; the scheduler selects the earliest
eligible issue in that saved order, regardless of priority. Hidden rows retain their
positions when dragging within a filtered view. New issues are appended after saved
entries using configured priority, age and ID as the default order. Priority labels
and other views are unchanged.

The issue sidebar also groups reports into user-named folders. Folder assignments
are stored in the ignored `.issues/issue-folders.json` file, separate from report
content and lifecycle state. Drag a sidebar issue handle onto a folder to move it;
drop it on another folder to change the assignment. Issues in sidebar folders appear newest first. Select a folder to reorder its issues
with Implementation order. The ordering is shared with the queue's implementation
order, and hidden issues keep their positions during a folder-scoped reorder.

Open issues show a checkmark after their flow completes and an X after a terminal
failure. The sidebar still marks in-progress, paused, and blocked work.

Drag a block by its handle to reorder the issue flow. The graph shows the
proposed position and connections before drop. With a block focused, use
Alt+Up or Alt+Down to move it.

In Reports, the selection controls sit directly above the report rows.
Select all selects the reports in the library. Open a report to delete it or
select rows and choose Delete selected. Deleting a report removes its retained
copy and evidence from the report library. An empty library shows a message.

The sort selector also offers implementation order, latest progress first, lifecycle
progress, creation time, completion time and required human input. Direction is a
toggle: a downward triangle means descending and an upward triangle means ascending.
The status and implementation orders have fixed directions. Other modes start
highest/newest/required first. Missing dates stay last
in both directions, with ascending issue ID breaking ties. Filters and sorting
remain selected during live refreshes.

Progress ranks the furthest configured stage actually started, following Next
links; planned and skipped stages alone do not count as starts. Last progress
includes saved stage events, worker activity and results within a stage. Polling
creates no activity timestamp. Completion uses recorded entry into Final review,
excluding closure without a fix. Missing historical dates remain unknown. Human
input includes actionable requests, connected approvals and final acceptance;
deferred requests and future prerequisites do not count. Alternate sorts are
presentation only and do not change readiness or grant authority.

Human-input sorting uses the shared reader's current availability and deferral
overlays, including revision-bound readiness prerequisites. Deferred or upcoming
requests do not count as actionable input; their requirements still block affected
work. Connected worker approvals and current lifecycle questions remain visible.
Final acceptance is projected from recorded finished work, not a stage name alone.

## Model and effort preferences

Use Folder settings to edit inherited model and reasoning effort defaults. Built-in defaults start at GPT-6 Luna and medium. The model selector offers Luna,
GPT-6.1 Sol, GPT-6.1 Terra, GPT-6 Astra, Claude Sonnet, Claude Opus, Gemini Pro, and Gemini Flash.
Codex effort choices are low, medium, high, and max. Native-agent choices hide the
effort control. The issue page has separate model
and effort selectors. An unset issue choice follows its folder's inherited setting
until work starts; explicit choices remain fixed if defaults change. Legacy local
defaults migrate into the project file. Explicit legacy issue overrides remain in
`.issues/model-settings.json` and are preserved.

These preferences select the agent when a new conversation starts. Resuming keeps
the same agent; explicit turn settings may change its supported model. Started Flow work retains its resolved
settings snapshot. `model-settings.mjs` validates preferences against the settings
reference. `codex.mjs` passes the effective model to `thread/start` and accepts model
and reasoning effort on configured turns. Native-agent execution uses the installed
Claude Code, Gemini CLI, or Antigravity CLI and its own supported login, billing,
and permissions.

Claude Code, Gemini CLI, and Antigravity CLI support issue chats, project discussions, and ordinary
model-driven Flow blocks. Install and sign in through the vendor CLI on the machine
running Timey. Missing installation, authentication, quota, or required capability
stops the operation with an explanation. No other provider, model, or billing method
is silently substituted. Background helpers remain on Codex; when project defaults
select a native agent, these helpers use the built-in Codex defaults. The named Sol
reviewer still selects an advertised Sol model.

To select **Gemini 4 Neon**, open **Factory settings → AI providers** and enable
**Google**. **Test Antigravity CLI** checks whether `agy` starts on the Factory
host. When it is missing, **Install Antigravity CLI** opens Google's installer
in Terminal on macOS. On other hosts, copy the displayed install command and
run it on the Factory host. After installation, sign in with `agy` or configure
[ACP API-key authentication](https://antigravity.google/docs/install/?tab=cli#agent-configuration-authtype)
to use the project’s `FACTORY_GEMINI_API_KEY`. Choose **Refresh models and quota**
or **Check again**. If Antigravity advertises
Neon, select the desired variant and click **Save**. When Factory cannot read
the account’s remaining quota, **Allow work without quota monitoring** makes
the enabled model selectable. Existing Gemini CLI conversations continue on
Gemini CLI. Choosing an Antigravity model for a conversation that supports
handoff starts a fresh agent session and retains the previous history.

A waiting native permission or question appears as **Needs your input**. **Open
request** opens the running block's input card without starting another operation.
Approvals stay bound to the current issue, block, attempt, and request. Native
conversation recovery requires inspection of retained work and explicit confirmation
after the original process group ends. Project discussion provider changes start a
fresh native conversation with a handoff while retaining the original history.
Started issue execution settings retain their existing freeze.

See the [native-agent plan](../plans/anthropic-google-model-support.md) for setup,
verification, and the initial capability limits.

Descriptions follow the current [OpenAI model-selection guidance](https://developers.openai.com/api/docs/guides/model-selection).

## Persistent issue conversation

Reading a chat leaves **Needs input** unchanged. A reply or a completed
response that explicitly clears the question removes the conversational flag.
Optional suggestions alone do not set it. A successful retry clears the request
for that step. Independent questions and pending approvals remain visible.

Chats shows Needs input for unresolved product decisions on blocked attempts,
including older summaries. Open the flag to review the question in its owning
issue. For conflicting sub-issues, reply once in the master chat. If Factory
cannot identify the affected issues, first enter their displayed numbers
(for example, `#359, #366`) or full IDs. Check the linked issues before you
answer the original question. Only those issues receive the answer. Select an
option or type an answer. Prototype opens a comparison in another tab and keeps
its preview and refinements in this browser. When comparing how to open the
editor, Tab appears in workspace navigation and Button appears beside Save in
a sample Markdown editor. Dashboard placements show a card, a separate box or
both. Refinements apply only to the displayed option. Use this option drafts an
answer. Only Reply and continue records it against the current flow revision.
Eligible retries use normal Continue checks. Plan and candidate approvals still
require their own controls.

The sidebar keeps Project Discussion and The Boss pinned above chats that
need input. The list starts at five rows and scrolls independently. Drag its
bottom-right grip up or down to resize it, or focus the grip and use the Up and
Down arrow keys. The browser remembers the chosen height after you close and reopen it.

Choose **Needs input** to jump to a pending question, approval or decision.
Right-click the flag and choose **Dismiss** to hide it permanently for that
request or **Postpone for 24 hours** to see it again if it still needs input.
Project Discussion and The Boss stay pinned without the flag. Other rows
disappear while hidden. Factory remembers the choice across devices and
restarts. Factory uses its own clock for the 24 hours, so changing devices
doesn’t change when the flag returns. A new request in the same chat gets its own flag. Neither choice
answers the request, grants approval or resumes work.

Reading the chat keeps the flag. After the last answer, the sidebar removes
the entry. Reopen issue and Fixer chats from the issue’s **Chat** tab and local
note chats from the note’s notepad.
If coordination storage goes offline, pending local chats remain visible.
The issue’s **Chat** tab still links to local Fixer conversations. The sidebar
keeps the last known Boss flag until it can check again.

The chat buttons have transparent backgrounds. The notepad on each note row opens
its chat directly from the sidebar. The banana opens the discussion for an
investigation report. A configured folder chat opens from the folder icon in its
heading.

Issues open on **Flow**. Select **Chat** to open the issue conversation and its
draft in the main issue area, or **Issue settings** to edit the issue’s
settings. Drag anywhere along the top border of the issue chat panel to show more
or less of the conversation. Its bottom edge stays in place. The **⤢** button at the right of the tab bar expands the area by
hiding the block inspector. Switch tabs while expanded or use **⤡** to restore
the inspector. The **Errors** tab lists retained issue blockers and all failed,
blocked, or uncertain block attempts, including failures replaced by later
retries. It shows each error's time, status, and resolution method when the flow
recorded one. Select **Open block details** on an entry to open its block.
Successful retries mark earlier failures Fixed. Skipping or removing a block
marks its failures Handled. A badge counts unresolved errors.

The **Error:** banner shows the latest failure. Select **×** to dismiss it.
Starting or resuming work also dismisses it once Factory accepts the action.
A rejected action leaves it visible. The browser remembers dismissal across
reloads and visits. A new failure appears even if the message repeats.
Dismissing a banner keeps the failure in **Errors**. Permission and live verification blockers remain visible with their
required actions.

The issue inspector’s **Conversation** tab retains Flow block messages and
responses from capture through closure. Opening or refreshing either
conversation view reads saved messages without starting a turn.
While a Flow block owns the issue, Chat shows the transcript and any mirrored
Boss exchanges. You can save a draft and send after Flow releases the issue.
Open a linked **Fixer** chat to read its recovery history.

Paste one or more local report links into Chat to include their
retained contents in that message. Links to retained report evidence also
identify the parent report. An explicit request can create one follow-up
issue from several reports. The new issue starts at Needs approval and
its description links the reports supplied with the creation request.

The timeline includes the original request, reviewed decisions, work reports,
confirmed verification, GitHub merge, local target update and closure. Factory
events link to their evidence and preserve stable identities across reloads.
Conversation text and worker claims do not establish verification or approval.
GitHub merge and local target update are separate events. Independent reviewers
keep their own context and return sourced findings.

`messages.jsonl`, `chat.json` and `queue.json` live under the issue conversation
directory. Before a checkout exists this is `.issues/conversations/ISSUE_ID` in
the project; normal checkout setup moves it into the managed issue workspace.
`context.json` supplies the same complete timeline to skill-driven work and history
queries. A bounded recent context accompanies each turn, with the full history
linked for older details. Sent prompts and responses survive navigation and restart.

Opening, reopening or switching conversations starts at the latest retained
message. A conversation that stays open follows new messages at the bottom and
preserves the reader’s position when they scroll up.

Discuss saves the draft text, attachments, and selected skills together.
If the saved model is unavailable, the draft still saves. Choose an available
model to send it.

In Discuss and issue chats, **Pin** keeps the composer open and shows its
destination above the draft. When space is tight, open **More chat controls**
for model, effort, skills, context and navigation. The microphone stays in
the bottom row. Hovering over text no longer adds a Dictate button.

The context button shows the latest provider-reported token
count and percentage when the context limit is known. Open it for expandable
messages, instructions, files, tool results, and summaries. Unsent drafts and
queued messages are excluded. Codex uses the current provider history, including
replacement history after compaction. Category counts are estimates, and content
and limits that a provider does not expose are marked unavailable.

Project Discuss displays contextual prompts above its composer when the current
conversation offers them. Clicking a prompt sends its full wording. A local
note conversation offers actions based on the saved note and its neighbors.
**Create issue** links the saved issue in the conversation. If confirmation
is interrupted, retry with the same wording and destination. Factory uses the
note ID to recover the original local creation receipt. A different request
against that receipt is rejected.
The combined action keeps the source note until issue creation succeeds, then
deletes it and opens the next note’s conversation.

In Project Discuss, click **New folder** above the issue folders, enter a
folder name, and click **Create folder**. You can also ask in chat, for example,
“Create an issue folder named Release planning.”
Both methods create a top-level issue folder that inherits the project's folder
settings. You can select the new folder as an issue destination immediately.
When an older Codex chat resumes, Discuss keeps its transcript and starts a
provider thread that has the folder tool. If the original thread is unloaded,
Discuss loads it without sending a message and confirms it is idle before the
handoff.

In Project Discuss, name an open, approved issue and a configured reason to close
it. You can include details to save with the reason. If required child proof is
outstanding, Discuss shows the issue, reason, and outstanding checks. Select
**Close with outstanding child proof** to record the exception, or **Cancel** to
leave the issue open. If the issue or proof changes, review and confirm the
updated details. Discuss returns the recorded reason and the issue link. To
remove an issue awaiting approval, ask to delete
the proposal, then confirm permanent deletion of the named proposal. If the
proposal changes before you confirm, resolve it again before deleting it.

## Project Metrics and Tests

**Metrics** applies one date range to three full-width charts. **Work and issue
activity** shows active actions, active issues, issues opened, and issues closed
on a shared count axis. Active totals show the peak for each interval after
deduplicating action and issue IDs across servers at each sample. Automated
readiness polling counts as active work. Human, permission, PR review, and
shared storage waits stay out of these totals. **GitHub CI test failures** uses
its own count axis. **Node.js heap usage** shows a series in MiB for each running
Factory instance, with gaps where samples are missing.

Collection begins when Factory first connects to the project's PostgreSQL
telemetry store. Factory can use `FACTORY_METRICS_DB_URL` or an existing
PostgreSQL Coordination connection. Servers that serve the same project must
use the same database. Factory records coverage separately for workflows and
jobs whose individual test results it cannot read.
The shared collector scans recent workflow runs at most every five minutes.
Older runs are scanned every six hours to pick up late completions and reruns.

**Tests** defaults to **All tests**, ranked by distinct PRs affected over the
past 30 days. Choose a test to inspect recent failures. The **Triage view**
shows failures alongside the selected test. **By suite** groups the same results
into expandable sections. The date range, search, filters, and ranking carry
across layouts. Factory counts executions from reruns separately and deduplicates
repeat imports. Open failure intervals stay separate from the estimated time
lost to completed intervals.

## Delivery finalization and runtime identity

On the issue page, open the repair round count on the Merge block to see failed
test runs in order. The first failed run is round one. A failed rerun adds a
round, and a passing run adds none. Retry keeps the earlier rounds under their
original attempt. Each round lists the suites, their start times, available
failed test names, and links to the run output.

`pnpm run factory -- runtime http://127.0.0.1:PORT` identifies the running UI's
source checkout, revision, branch, authoritative issue project and live/preview
mode. Continue using `factory issues` or the installed `issues` skill to list
issues; runtime identity is additional context, not another issue list.
Start disposable review servers with `--preview --authoritative-url URL`.
Their header links to the real issue, and site-review writes are rejected.
Live review receipts retain the issue project and mode alongside the candidate.

After independent verification of the remote PR merge, finalize eligible issues through the shared `scripts/factory-ui/delivery.mjs` owner. New finalization requires that verified PR receipt; worker or assembly completion is insufficient. For a separate delivery checkout, invoke
`pnpm run factory -- finalize-delivery /absolute/manifest.json` from the issue
project using the UI source's `scripts/factory.mjs` when that project lacks it.
This records existing integrated work; it performs no merge, deployment or acceptance.
If a `url` is supplied, the command checks the running server's identity first.

The manifest names a stable `operationId`, full `issueId`, `expectedState`,
`reportDigest` (SHA-256 of exact report bytes), canonical `checkout`, exact
`revision` and starting `base`, `verification` summary paths, reviewed
`requirements` (`description` and hashed `evidence`), and hashed `authorization`.
Each evidence entry is `{path, sha256}`. Full verification and step audit must
pass against that base and delivered tree; the delivery checkout must be clean.
Earlier human results need explicit `reviewApplicability` entries
(`checkId`, `revision`, `reason`) unless they match the delivered revision or
approved prototype. This records applicability without fabricating new testimony.

Finalization retains evidence and an operation receipt before atomically updating
the issue. Retry with the identical manifest after interruption. An already
recorded operation adds no duplicate history; changed inputs or issue bytes fail
closed. Verify and Commit are completed, integration is recorded, and the issue
stops at Final review. Custom stages keep their own exit review. Closure accepts the recorded artifact and retained evidence. It does not certify
later checkout changes or require the issue project to own that code. Changed
verification evidence and unfinished human obligations still block acceptance.

Queue polling omits command events and instructions and includes a bounded live
output tail only for the selected issue. Expanding transcript details fetches the
saved run on demand. Polls do not overlap; retained RunStore history is unchanged.

## Acceptance of recorded results

Close issue accepts the result recorded for that issue. It is independent of the
current project HEAD, branch and uncommitted source. The acceptance receipt names
the recorded revision and checkout when known, retains supporting bytes and
explicitly states that verification was not rerun. Legacy Final review reports
without structured delivery metadata remain usable; an unknown artifact revision
stays unknown rather than being replaced with the current HEAD.

The decision token covers the selected report and lifecycle configuration.
Another issue changing or another branch advancing does not invalidate it.
Changes to the selected report still require refreshing the decision. Same-issue
active work, unfinished implementation criteria, pending observations and failed
human checks remain blockers. Close supplies pending final judgment only through
the user's actual click, never missing physical observations.

For tracked source evidence, acceptance reads the exact blob from the recorded
commit when the working file differs. It never substitutes newer code for that
snapshot. Changed or missing immutable test logs still fail with the exact path.
Queue reports and the registry are mutable context; their current bytes and
original recorded digests are retained separately from technical evidence.
Verification and commit operations continue to require current source checks.

## Diagnosing a heap crash

If the browser cannot reach Factory, run `pnpm factory:health --url http://127.0.0.1:4317`
with the address from the affected tab. The command checks whether that server
responds and reports the latest recorded Node heap crash separately. A previous
crash can still appear after recovery.

Run the server with `pnpm factory:ui` or the Factory restart controls to enable
Node's fatal diagnostic reports. They go in `.issues/factory-ui/node-crashes/`.
The launchers pass Node's environment and network exclusion flags before
startup. The health command can also identify fatal heap errors
in older restart logs. A crash report records what stopped Node. It takes
separate evidence to identify what held the memory.

## Direct issue links

Opening an issue link starts the selected issue request while the browser loads
the workspace scripts. The embedded preview stays read-only until the live
response arrives. Remote Git checks for prerequisites run asynchronously so
Factory can serve pages while it waits for the destination branch.

When Factory refreshes the shared queue, it leaves unchanged private reports
and issue numbers in place so open tabs do not reload the same data.

## Programmatic restart

Run `pnpm factory:restart` from the selected checkout. It defaults to this checkout,
this project and `http://127.0.0.1:52995`. It starts the current working folder as-is,
including uncommitted WIP, and never runs tests, pulls code, merges branches or accepts
an issue. Both `pnpm factory:restart` and its alias `pnpm factory:reset` load
`.env` from the current working directory before starting; the replacement server
inherits those environment settings. The `.env` file must exist.

```sh
pnpm factory:restart
pnpm factory:restart --checkout /absolute/checkout --project /absolute/project --url http://127.0.0.1:52995 --verification /absolute/summary.json
```

The external launcher permits changed installed source, pauses new actions, waits
for existing work/approvals/chats/locks to drain, verifies process ownership and
rechecks the candidate before stopping only the identified old PID with SIGTERM.
It then verifies the replacement's HTML, authenticated Flow issue list, PID and commit hash.
`--timeout MS` bounds each waiting phase (default 30000). Busy work is never force
killed. Issue work paused at an action boundary stays saved for explicit Continue.

The restart button and command intentionally do not require verification or a clean
checkout. A failed startup is reported with its log and receipt under
`.issues/evidence/`; the old server is left running when the drain or replacement
cannot be completed. The command shares the managed deployment lock and never removes
unknown operation locks.

## Managed deployment

After committing and verifying a candidate, run:

```sh
pnpm run factory:deploy -- --checkout /absolute/verified/checkout --project /absolute/queue/project --url http://127.0.0.1:52995 --verification /absolute/verification-summary.json --base FULL_START_COMMIT
```

This switches the local listener to an already committed checkout; it performs no
Git merge, issue acceptance or workflow advancement. Record delivery through the
existing finalizer separately. The full verification summary must match the exact
candidate tree and base, with passing raw check evidence. Keep the prior source
checkout clean and unchanged so it can be restarted on failure.

The running server must support deployment preparation and report its PID. Older
servers need one manual restart onto this version. Preparation rejects connected
work and running lifecycle controllers, then blocks new mutations while draining.
Deployment waits for the old listener to release its port, starts the candidate,
and checks its runtime identity. Failure restores the previous unchanged checkout;
failed recovery retains the deployment lock for reconciliation. Logs and receipts
remain in the authoritative project's `.issues/evidence/`. Never clear an unknown
deployment lock or stop another listener to retry.

Candidate and recovery readiness each retain observations in the receipt's
`readiness` links to an adjacent `.readiness.json` file. Each attempt records HTTP
phase/path/status, transport error names/codes, elapsed time, and expected versus
observed runtime identity with mismatched fields. Response bodies, headers,
session cookies and arbitrary runtime fields are excluded. The file keeps twenty
recent attempts per wait, its first failure and its latest failure of each kind
(HTTP, transport, decode or identity), so failures survive a later successful poll.
The receipt and diagnostics are updated during polling, including unsuccessful
candidate and recovery waits. Identity requirements, request/polling timeouts and
recovery/locking rules are unchanged. A later passing run does not establish the
cause of a historical timeout without those observations.

When a saved assignment cannot launch because the target has uncommitted files,
the current issue shows Uncommitted changes, the affected paths and the local
commit/Continue next step. This live blocker takes priority over a finished review's
historical summary. Issue notes and grilling answers are already local records;
this message refers to project files and requires no GitHub push. The UI never
stages, commits or discards those files itself. After the changes are preserved,
normal source freshness and approval checks apply before the task starts.

## Header action control and version

In **Dev mode**, the header shows the running Factory server's Node.js heap usage and effective
heap limit. Both values come from the same server sample. The reading refreshes
automatically and shows **Heap unavailable** when Factory cannot obtain a reading.
The reading keeps the same width as its value changes.

The Dev mode row counts open actions and temporary chats on this server.
The Boss Run queue shows usage across runners and the configured limit. The Action list shows when
a Flow action has released its Run slot while waiting, for example for a Merge
slot or a check. Factory still tracks those actions until they finish. Select
**Play Factory** to dispatch saved Boss Run requests as slots become available. **Pause Factory**
lets active blocks finish and keeps waiting requests in place. Chats, permission
replies, and saving or ending a temporary chat remain available. Factory saves
Play and Pause for this runner and restores that choice on restart.

A server restart holds new actions while current work finishes. A playing
Publish PR or Merge route can give up its slot between polls for merge capacity
or GitHub checks. Factory saves the stopped attempt and retries that block on
the replacement after rechecking the route and attempt. Queue position can
change. Paused routes stay paused. Factory skips saved routes for issues that
are no longer in the project catalog, so they cannot block other routes.
Active writes, manual single-block runs and
Night Runs still drain normally.

The header
shows the restart status separately from Play or Pause. You can list Git branches
in the Destination dialog during the wait. Saving a new branch requires Factory
to admit changes again. The replacement clears the restart drain once it starts
listening with the expected revision. It checks the queue when the saved choice
is Running.

If Factory briefly stops responding, Flow keeps the current view visible while
it reconnects. A response from the same server refreshes the issue in place.
Flow reloads the page when it detects a replacement server so the new server can
issue a fresh page session.

The running-action count includes saved actions still marked preparing, running,
or checking. This includes interrupted preparations that block a server update.
The count opens the **Action list** once Factory has loaded the server status.
Every action and temporary chat counted in the header has a row, including
artifact cleanup, archive deletion, and other operations without an issue link.
Factory checks issue cleanup files for changes on each status refresh. It reads
active records every time and skips unchanged history after startup recovery.

Automatic artifact sweeps are paused across restarts pending Factory issue #651.
Targeted cleanup and Permanent Delete remain available. Use **Stop** on a
running **Artifact cleanup** row to stop its scan. Restart and Permanent
Delete also ask an active scan to stop. The action stays visible until the current storage operation finishes
and cleanup releases any new claims. Once cleanup starts deleting an S3 batch,
Factory waits for its results before restarting. Stopping a scan leaves queued
objects available for later checks and does not cancel Permanent Delete.
Factory refreshes the header and open Action list as cleanup changes state. Unlinked rows show
the action name, target and status and include
an Action output link when one is available. The list also keeps recent stopped
work that can be resumed or skipped. Completed and incomplete cleanup results
are available on the issue page. The open list refreshes while it is visible.
An issue-linked Flow block shows one summary link in the form
`#319: Group: Inbox: Work`. Issue rows show their saved issue links and retain
their Action output link where available. Elapsed time uses the recorded start
time and updates while the list is open. Recent stopped actions show their
duration. Action rows use icon buttons for Stop, Restart, Skip, Cancel,
Pause issue and Steer. Stop interrupts an
interruptible current response while retaining its saved work. Pause asks the
issue to finish its current action before stopping later work; it does not
interrupt the current response. Steer sends text to the exact active turn.
Restart is available for stopped or failed work and continues its saved issue
strategy or worker assignment within the existing scope. Skip cancels a stopped
or interruptible worker assignment while retaining its checkout and conversation;
it is disabled for an issue strategy whose approved checks and delivery would be
discarded. Unavailable controls explain why they cannot run in the current state.
For a disconnected strategy still preparing with no worker thread, use **Cancel**
to cancel that exact attempt. Factory keeps its history and any checkout. If a
newer attempt owns the issue, its progress stays in place.

On an issue running locally, **Pause Work** or **Pause Merge** interrupts the
current attempt and pauses the route. Factory keeps partial output and checkout
edits. A merge already being sent to GitHub must finish confirmation. If the
outcome is uncertain, reconcile it before continuing. **Resume** continues the
route, while **Resume block** continues only the selected block using its saved
context. **Resume block** becomes available once the paused attempt releases the issue. Interrupted commands may run again. The ordinary **Pause** waits for
the current block to finish. A disconnected runner has no live block to pause.
Use **Release claim** only after checking the runner and outstanding operations.
Confirmed recovery also clears the same attempt’s legacy reservation if it has
no queue entry, delivery slot or pending write. Other reservations stay in place.

On hosted Factory, **Restart server** keeps the web process and container running.
The supervisor waits for Factory to drain and exit, then starts the same image
under the workspace lock. Factory verifies the listener and revision before
resuming work. The supervisor logs a failed startup and retries once. An
unexpected exit still fails the container. Use the operator deployment command
to replace the task or change the image.

A local restart drains current work, permission replies, temporary chats and
coordinator locks before handing the installed listener to a replacement on the
same port. It installs no build. Saved chats, pending questions and progress
remain in the project. The button is hidden on preview copies and while a restart
is already in progress.

When Investigate reports a demonstrated Factory defect that blocks its inquiry,
Boss can repair it through a linked issue while Investigate stays read-only.
Work and Merge on bug issues use the same path. Boss Chat records **Restart
required for issue** with links to the blocked block and the repair issue.
Boss runs the linked repair through Work, Publish, and Merge.
Work retains focused check results. The separate **Boss fix** PR uses the
protected destination and its required checks.

After GitHub confirms the merge, Boss prepares a clean checkout that contains
the repair and the running Factory revision. The graceful restart drains
active work before the replacement starts. The original block continues after
Factory verifies the replacement's issue page, queue, process, and revision.
Boss Chat records the outcomes. A failed repair or unverified restart leaves
the block and its evidence available. Interrupted recovery reconciles the
saved issue, PR, and continuation before taking another action.

The right edge of the header shows the first seven characters of the commit
from which Factory started. Select the hash to copy the full commit ID. The
value identifies the Factory source checkout and stays fixed until restart.

Queue roles use 24-pixel squares. Future roles remain outlined squares on dotted
connectors. Skipped roles use slightly smaller, lowered squares, with the dotted
connector above them. Every square still links to its expanded issue step.

## Closing without completing the work

For an open, approved issue, choose **Close** beside **Worktree**. Choose a reason and
optionally add details or the duplicate issue ID. The project’s editable
`.issues/triage-labels.md` defines the reasons in a Closed reasons table with
ID, Label and Meaning columns. Older projects use the standard reasons until
they add that section. The stable `fixed` ID always means verified, accepted
work and retains final-review checks. All other reasons close work that is not
currently running, without claiming implementation, passing checks, acceptance,
or review of a finished worker result. Work that is still starting or running
must finish first. Accepting the issue as Fixed still requires that outstanding
result to be reviewed. The report records the reason, label, time and optional
details, and the page shows them after closure. Reopening preserves the decision
in history.
Changed reports or reason lists invalidate an open decision. In Flow, manual
Close records the decision, runs Retro if selected, then starts Cleanup.
If protected files prevent removal, Close shows their count and up to five paths.
Cleanup rechecks the entire checkout, including files omitted from the preview.
Submitting Close dismisses the confirmation dialog while Factory saves the
decision, so you can navigate and queue other issues during that save.
Work saves each ordered browser result with its attachment index and verified
files before its checkout can be removed. Close and Retro can read that archive
alongside the separately declared Work proof. The archive keeps the Work
revision and tree, checks recorded SHA-256 digests, and reports missing or
changed files as proof gaps. When Close or Retro combines archives, it lists
each identical gap once. Differences in source, digest, revision, parent or
failure reason keep gaps separate. Close also resolves nested relative Work proof paths
under the checkout's `.issues/evidence/` folder and hashes files that have no
recorded digest.
If Retro stops, open its block and choose **Retry Retro** or **Continue to
Cleanup**. Cleanup can also be retried from its block.
Automatic Cleanup waits its turn across all worktrees of the same Git repository.
While it shows **Waiting for the repository cleanup lock**, choose **Stop** to
cancel that job. Other repositories proceed independently. Factory waits for
the lock owner to release it and rechecks the saved selection before removal.
A planned restart drains active jobs. A replacement can resume a saved wait
for the same closure. Interrupted mutations still require review.
Cleanup can remove a clean Stacked Master worktree when its registered path
and branch match the original Work attempt recorded on the issue.
The Retro checkbox starts with the saved Request setting for Fixed and starts
unchecked for other reasons.
Turn on auto-close in Request to record Fixed after Factory confirms its own
merge and the existing acceptance requirements pass. Each branch requires its
own deletion choice. In shared queue mode, Cleanup waits for the reviewed
closure to reach the shared queue.

Create issue offers **Run a retro** and **Needs approval**. Both start unchecked.
Retro files follow-ups in **Retro items** as **Needs approval**. **Approve**
keeps the item in its folder without starting work. **Start**, **Resume**, running
a block, and an explicit start in Factory chat move the selected issue to **Backlog**
as soon as Factory accepts the request. The issue and sidebar show **Backlog**
while the request waits for capacity or prerequisites. A rejected request leaves
the issue in **Needs approval**. If the proposal changes while queued, review it
and start again.
Night Runs and other automated starts require prior approval. Later confirmations
still apply. **Delete** names the
proposal in a permanent-deletion confirmation and shows **Deleting…** while
Factory checks and removes the proposal and its exclusively owned evidence.
Work and pending operations for other issues can stay in progress. If the
confirmed proposal changes before deletion, Factory asks you to review it again.
[Issue retros](../plans/issue-retros.md)

## Issue priorities

Select open issues in the **Issues** tab to set their priority together.
The project’s Issue Priorities table in `.issues/triage-labels.md` controls the
available levels. Saving changes keeps each issue’s report and route history.

## Issue PR delivery

**Publish PR** uses the saved Destination. The preview refreshes when the issue
is renamed. **Merge** starts by fetching that
target into the issue checkout and combining it with the issue branch. Factory
resolves conflicts in the checkout and pushes the resulting commit. GitHub must
observe that commit before Factory checks PR readiness. If the target advances,
Factory updates and pushes the candidate again and rechecks it on the new target.
Review and approval remain tied to the exact candidate and target. A failed
fetch, resolution, or push stops Merge and retains the checkout and command output.

See [issue delivery](issue-delivery.md) for protection and acceptance requirements.

## Create an issue from the list

Use **Create issue** or the plus beside a folder. Enter the request wording and
choose a folder and storage profile. Review the saved issue in Flow. Creating an
issue saves its Request and route. Starting the route is a separate action.

## Factory credentials

Put Factory credentials in the owning project's ignored, private `.env` or
inject them from the deployment secret manager. Worktrees use the owning
project's credentials. For an environment that serves one project, set
`FACTORY_CREDENTIAL_PROJECT_ROOT` to its absolute path to bind injected values
to that project. Hosted Factory already binds them through `FACTORY_WORKSPACE`.
A bound injected value takes precedence over that project's `.env`. Settings
can report names, presence, and connection status. Add or rotate values
outside Settings.

| Integration                             | Factory variables                                                                                    |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| GitHub App delivery                     | `FACTORY_GITHUB_APP_ID`, `FACTORY_GITHUB_APP_INSTALL_ID`, `FACTORY_GITHUB_APP_PRIVATE_KEY`           |
| GitHub Issues folders and workflow sync | `FACTORY_GITHUB_ISSUES_TOKEN`                                                                        |
| Shared queue PR publication             | `FACTORY_GITHUB_QUEUE_PR_TOKEN`                                                                      |
| Postgres storage                        | `FACTORY_STORAGE_POSTGRES_URL`, `FACTORY_STORAGE_POSTGRES_USER`, `FACTORY_STORAGE_POSTGRES_PASSWORD` |
| Provider API key                        | `FACTORY_OPENAI_API_KEY`, `FACTORY_ANTHROPIC_API_KEY`, or `FACTORY_GEMINI_API_KEY`                   |

In **Settings → GitHub**, choose **Check GitHub Issues access** to check
`FACTORY_GITHUB_ISSUES_TOKEN` independently of the GitHub App. Factory requests
one page of at most one issue from the saved repository. An empty list confirms
read access. The check does not sync folders or test write permissions.

For providers using native account authentication, run the provider's sign-in
command in a terminal, then check the connection in Settings. Factory supplies
the key only to the selected provider. Codex uses an in-memory login for the
key. Claude and Gemini receive their native API-key variables. Restart Factory
after rotating a provider key.

The **AI providers** page has a tab for OpenAI, Anthropic, and Google. Switching tabs preserves unsaved model and quota changes.
When **Allow work without quota monitoring** is enabled, unknown quota alone does not trigger a banner. Low allowance warnings and blocked models still appear.

Under **Factory settings → AI providers → OpenAI**, **Use project API key when
available** defaults to on. Factory uses `FACTORY_OPENAI_API_KEY` when it is
configured. Turn the option off and save to use the Codex CLI’s existing sign-in
on the Factory host while keeping the key stored. Factory can read the ChatGPT
allowance when the CLI is signed in with ChatGPT. API-key sessions cannot report
that allowance. Let running work finish, restart Factory to reconnect Codex,
then choose **Refresh models and quota** to check the selected sign-in.

### Choose where Codex runs

In hosted Factory, **Remote** runs Codex on the server. **Local** runs Codex and its tools in a worktree on the paired computer. The hosted server keeps the queue, approvals and delivery. A new browser starts on Remote. Use **Local → Connect this machine** and confirm the same fingerprint on the computer and in Factory. See the [runner setup](../deployment.md#pair-a-codex-runner).

**OpenAI settings** names the machine you are configuring. Choose **Configure Local** or **Configure Remote** to view the other connection. Select **ChatGPT** or **API key**, then **Save settings**. Settings shows readiness for the method you select, even as credentials refresh. The header keeps showing the saved method until Save succeeds. Factory remembers the method for that machine, operator, project and browser. Only the **Local** and **Remote** buttons in the header change where new work runs. Existing threads and queued work keep their connection. If the computer goes offline, reconnect the same runner to continue. **Disconnect** revokes its access.

Factory checks the current Codex installation before starting new Remote work, even before the first status refresh. If the header shows **Upgrade required**, open **OpenAI settings**. Install or update the Codex CLI on the named machine, then choose **Check again**. The header and settings show **Connected** once the runner and selected credential are ready.

**Found** means the machine has a configured key. To verify the credential, use **Test API key** or **Test ChatGPT**. Each button sends a short, billable test through that method. Testing and signing in leave the saved selection intact. Use the paired computer's browser for local ChatGPT sign-in. Shared hosted tasks require an API key because operators share a filesystem and process identity. Project defaults for unattended work remain under **AI providers → OpenAI**.

On a [private server configured for Remote ChatGPT](../deployment.md#remote-chatgpt-on-your-own-server), run `node scripts/factory-chatgpt.mjs` on the browser computer. Select **Remote → ChatGPT → Continue with ChatGPT** and paste the helper's receipt into Factory. If the browser cannot reach `127.0.0.1:14555`, paste the entire address from that tab into the receipt field within five minutes. Keep both the address and receipt private. Choose **Save settings**. The computer can go offline after sign-in. Use **Manage usage** to check your plan limits. This connection has no live Codex allowance reading or Factory credit override. You can still select **API key** for new work.

For another Remote ChatGPT subscription, run the helper again and choose **Add account**. Account numbers distinguish similar masked addresses. **Switch account** selects a saved login. Adding, switching or signing in takes effect immediately for new Remote ChatGPT work on this private server. **Save settings** changes the method. **Sign out** affects only that account. Its existing work may pause until you use **Sign in again** with the original identity.

### Monitor Codex usage

Open **Pulse** and choose **Codex by issue**, **Codex by project** or **Codex by night run**. Each view shows up to 500 recently active groups from this installation. Totals include paired turns once the server accepts their terminal report. Disconnected work may appear late. Unattributed turns remain separate. Resetting Codex history clears all three totals on this installation.

**Estimated API cost** covers identified API-key turns. **API equivalent** values all priced turns at standard short-context API rates, including ChatGPT turns. Compare the amounts without adding them. Counts next to each estimate show how many turns could be priced. Cached input is part of input and reasoning is part of output.

In **Factory settings → AI providers → OpenAI**, new configurations warn at 10% remaining and pause at 5%. Existing settings keep their thresholds. The standalone credit checkbox applies to this project's saved CLI login. Hosted users can enable **Continue with available ChatGPT credits** in **OpenAI settings** after selecting ChatGPT. Save the choice separately for each machine. Hosted consent is scoped to the operator, browser, project and credential for new work. Existing connections keep their original choice.

Credits are off by default. The override requires a positive reported balance and fresh readings for all applicable windows. OpenAI may spend existing credits automatically on active requests, including between quota checks. Factory does not purchase credits or change billing methods. API-key connections have separate API billing and report no ChatGPT plan allowance.

### Upgrade an existing installation

At each live start, including the first start after an upgrade, check the
server log for **Factory credentials** before the listening address. Factory
checks saved GitHub connections, GitHub-backed folders, shared queue publication,
enabled provider models and Postgres destinations. It reports missing names
and obsolete store references without printing values or changing files.
These checks do not contact providers. Native sign-in can still work without
an API key.

Set the missing names in the owning project's private `.env` or its bound
deployment secrets, then restart Factory. Keep application and personal keys
separate. Use dedicated Factory credentials for each integration.

| Previous name                                        | New name                         |
| ---------------------------------------------------- | -------------------------------- |
| `FACTORY_GITHUB_APP_ID`                              | `FACTORY_GITHUB_APP_ID`          |
| `FACTORY_GITHUB_INSTALL_ID`                          | `FACTORY_GITHUB_APP_INSTALL_ID`  |
| `FACTORY_GITHUB_PRIVATE_KEY`                         | `FACTORY_GITHUB_APP_PRIVATE_KEY` |
| `TIMEY_QUEUE_GITHUB_TOKEN`                           | `FACTORY_GITHUB_QUEUE_PR_TOKEN`  |
| `GH_TOKEN` used for GitHub Issues                    | `FACTORY_GITHUB_ISSUES_TOKEN`    |
| `OPENAI_API_KEY` used by Factory                     | `FACTORY_OPENAI_API_KEY`         |
| `ANTHROPIC_API_KEY` used by Factory                  | `FACTORY_ANTHROPIC_API_KEY`      |
| `GEMINI_API_KEY` or `GOOGLE_API_KEY` used by Factory | `FACTORY_GEMINI_API_KEY`         |

Update existing Postgres destinations in `.issues/stores.json` so their
`urlEnv`, `userEnv`, and `passwordEnv` references match the configured variables.
The defaults are `FACTORY_STORAGE_POSTGRES_URL`, `FACTORY_STORAGE_POSTGRES_USER`,
and `FACTORY_STORAGE_POSTGRES_PASSWORD`. Use purpose-specific names for additional
destinations, beginning with `FACTORY_` and ending in `_URL`, `_USER`, or `_PASSWORD`.

If the installation used `.issues/github-app.json`, migrate the App ID, installation
ID, and PEM key to the three GitHub App variables. Confirm the GitHub App
connection in Settings and remove the old credential file.

**Factory settings → Git** shows the current checkout, remote, Git storage connections, and maintenance operations. **Factory settings → GitHub** configures the GitHub App connection, repository, and pull request target.

### Configure the GitHub App locally

Run `pnpm factory:setup -- --project /absolute/project` to configure the GitHub
App in that project's `.env`. The installer preserves existing values and prompts
for missing IDs and a PEM file path. It validates the PEM, stores it with escaped
newlines in the owner-only file, and adds `.env` to `.gitignore`. Edit `.env`
directly to replace configured values.

The server discovers the installation, limits tokens to the configured
repository and refreshes them before expiry. Delivery uses those tokens for
GitHub CLI calls. Investigate uses them on the server for read-only Actions run,
job, history and Verify timing artifact checks. Use `github_actions_read` with
`kind: "browser-timings"`, a `runId`, an `attempt`, and the Verify suite ID
(`flow-browser-1-workspace`, `flow-browser-1`, `flow-browser-1b`,
`flow-browser-2`, or `flow-browser-2b`).
The result includes the job's runner labels and step timestamps for that attempt.
`timing: null` means the matching job exists and its scenario timing artifact is
unavailable. The `timings` operation still reads the aggregate Verify durations.
Installation authentication does not use
`gh auth login` or the user identity endpoint. A configured app failure stops
rather than falling back to personal credentials.

Give the app Contents and Pull requests read/write, Checks, Commit statuses,
Actions and Administration read-only, and install only on the intended repository.
Grant PR-only bypass of review rules, and no bypass of the separate strict CI
ruleset requiring the existing GitHub Actions `test` check. Owner bypass can remain
for personal direct pushes. Reload through `pnpm factory:restart` after changing
credentials. An active Actions read recovery assignment can resume after a
restart within its saved Fixer window.

## Shared issue queue

In [shared queue mode](../plans/shared-issue-queue.md), the issue strategy claims an issue on the remote before starting and keeps the claim until Factory confirms the report checkpoint on the queue branch. Timey publishes new checkpoints directly using its GitHub App. Use the issue page to retry publication or reconcile an interrupted claim. Queue pull requests already in progress retain their existing merge and confirmation controls. Legacy assignment launches are unavailable in this mode.

## Skill choices in blocks and chat

The `# Skill list` in the active block Markdown defines its declared skills.
Personal extensions in `~/.config/timey/flow/extensions/blocks/<type>.md` and
existing additive project extensions can add to that list.
`XDG_CONFIG_HOME` replaces `~/.config` when set. Existing project Markdown
overrides can still replace the bundled list. Work defaults to `poteto-mode`;
explicit selections, including No skill, remain unchanged.

Open Factory tabs refresh project Flow Markdown after file changes. Factory
checks those files every two seconds while tabs are connected so an editor's
atomic save still refreshes the view if the filesystem omits its notification.

In a block’s **.md** menu, **Open extension** opens the user file in the editor.
On first use, it copies the current block Markdown into
`user/flow/extensions/blocks/<type>.md`. The
`<!-- Timey: block definition -->` marker tells Factory to use the copied
document as the project's block definition. Save edits in the Markdown editor.
**Reveal user extension in Finder** selects the existing user file in Finder.

Click a block’s skill label to see its installed declared skills and saved user
skills in alphabetical order. Selecting a skill saves it to that block
immediately. A skill saved with **Save as user skill…** appears the next time you
open the picker. **Add skill…** opens the block’s project Markdown extension,
where you can declare additional skill names and installation sources.

```markdown
# Skill list

- my-installed-skill
- [team-work](https://example.com/team/SKILL.md)
- [local-work](../../../skills/local-work/SKILL.md)
```

Local links resolve relative to the Markdown file. A link declares a source; it
does not fetch or execute it. Use **Set up skills** to request installation through
Project Discuss. Use `# System prompt` to edit the copied block’s instructions
or to append instructions in an existing additive extension. Opening the editor
or changing a selection starts no block.

Chat grilling uses `factory/system/chat/grilling.md`, with additive project
`user/chat/grilling.md` and personal `~/.config/timey/chat/grilling.md` extensions.
Its selector offers the same Add skill and setup actions. No Grilling is a
built-in choice with no skill dependency and always appears last.

Installed user skills live in `user/skills/<name>/SKILL.md`. Required collection
sources remain in `user/skills/requirements.json`. Refresh after editing a list.

Closure resolves issue type from its declared input, the current Request fields,
then the saved flow type shown by the Request selector. Invalidated derived fields
do not erase that saved type. Candidate verification, retained proof, and merged
PR identity checks still apply before Fixed acceptance.

When Run a retro is enabled, Retro is a planned closure block. It uses the normal
block status and solid outline before it starts. Saved suggested Retro blocks
are normalized without replacing their selected skill or attempt history. During
closure the saved closure decision controls whether Retro remains enabled.

Saving changed Your words invalidates Request and all subsequent blocks, across
all lanes, before clarification runs. This includes Work and any retained
verification, publication or merge results, even if clarification derives the
same goal and proof criteria. Attempts and evidence stay in history. Rerunning
unchanged wording keeps the existing criteria-based invalidation behavior.

After clarification, resume the route to run Work in the existing checkout.
Publish PR and Merge wait for current Work. Work and Merge handle testing and
repairs. An open PR stays linked to the issue.

## Issue annotations and blocked sub-issues

Select the **Annotations** tab (tag icon) in the issue view to add a blocker,
readiness concern, or comment. Select it again to collapse the annotation panel. Anyone with annotation access can clear an entry. **Cleared history**
retains the original entry and the first clearance. A badge stays visible while
any active entry reports that label. Filter the issue list by badge or turn on
**Attention first** to move blockers, readiness concerns, and pending approvals
above other issues.

Add **Investigate** in **Annotations** to make the next Request run classify
the issue as Investigation and apply the Investigation flow. Clearing the
annotation restores ordinary classification on the next Request run.

For a master in Work, select the children the attempt will work on when you run
the Work block. Factory records that scope and the checkout state before the
provider receives write access. A master run can detach its own blocked child
during Request or while Work is scoped to siblings. If a Work grant covered the
blocked child, or the checkout cannot be reconciled with the Work log, Factory
keeps the group for review. A reverted change still belongs to the grant under
which it was made.

A child detached by a master run stays open with its annotation history and a
link to the former master. When you remove a child yourself, the child stops
linking to the master and the removal adds no badge. Work and verification use
the remaining children. The original Request and earlier attempts remain in
history. An empty master pauses. Reattach a previously detached child from the
master to resume work.

## Issue relationships and pull requests

Open **Boss** and select **Merge coordination settings** below the **Merge queue**.
In **Boss coordination**, choose a **Managed target**. Enter a positive whole
number in **Maximum issues per PR** and select **Save PR limit**. The default
is 5 for each destination branch. Choose 1 for individual delivery. The next
group uses the saved limit. The current PR keeps its members.

The **Merge queue** shows each issue, its activity, the shared PR link and
any failing checks. Waiting issues keep their order while Work continues.
Only one group at a time can publish and merge for a repository and branch.
For new automatic groups, Factory waits up to 30 seconds for more eligible
issues and starts sooner when the group fills. Single-run masters
deliver alone. If a destination update changes a manually reviewed commit,
review the new preview before publishing.

### Existing Boss batches

Existing contributions and deferred work keep their batch route. New issues
use [shared PR delivery](issue-delivery.md#shared-pr-delivery).

A Boss batch gets an issue page when its first contribution lands. The
contribution's **Boss batch #number** link opens that page while the batch is
still accepting contributions and after it is delivered. The batch issue lists
each integrated member by issue number and title under **Included issues**,
with the same current status indicator as the sidebar.
Pending assignments appear under **Assigned issues**. Removing a member
keeps its issue, progress and contribution evidence.
Once final Merge seals a batch, its membership is locked. On a killed batch,
contributions still waiting to carry over appear under **Included issues**.
Past members appear under **Previously included issues**. If a successor was
also killed and still holds a contribution for carryover, the earlier batch's
trash button names that successor before excluding the contribution. Factory
keeps the original membership in both batches' history.
Choose **Cleanup and Delete** on a killed Boss batch and confirm to run Rewind
before permanently deleting the batch's issue record. Rewind discards
uncommitted batch changes, removes managed batch worktrees and branches, and
closes open batch PRs. Factory keeps member issues and integration branches
needed by retained contributions. It can remove evidence once it verifies the
evidence has no remaining references. If Rewind fails, Factory keeps the
batch's issue record so you can resolve the reported problem and retry.
The batch's Merge inspector omits the **Name** and **Parallel lane** controls.
Select a member to open its issue page. Each contribution
PR menu shows the associated issue numbers on its button and lists the issue
numbers and titles when opened. A PR with an empty association shows
**No associated issue** inside its menu.

## Daily closure review

On Project home, open **Review** and choose **Review retros** to prepare a Discuss draft.
Choose **Daily closure review** in the same menu or
open the **Review** tab. The calendar defaults to yesterday in UTC. Pick any
past date or choose **Today** for a partial review. Only closures from the
selected UTC day appear, newest first. Empty days stay empty.
Sub-issues closed by a master appear indented directly below its matching
closure. A sub-issue stays visible on its own if that report is unavailable.
Numbered group headings link to the original issue. Only standalone issues
and children count toward the day's outstanding reviews. Each retains its
own status and evidence, even when the same issue closes twice.

Choose **Show me** to practice a visible change on disposable Factory or
Timey screens. Click the highlighted control and compare the result with
the expected change. **Review later**, exiting and finishing leave the
review status unchanged. **Reopen with feedback** saves your explanation
on an eligible issue.

Work lists full IDs in `workExecution.tutorialSubjectIds`. Return one
`tutorialRequirements` entry per listed ID, including children awaiting live
checks. A group lists only attached children in this attempt. After Retro
consolidation the standalone issue owns every absorbed requirement. Keep
source references for attribution without adding rows for them.

If any part of a subject has a meaningful interaction, record it with
`captureTutorial`. Use the listed owner for every recording. Set the row’s
`command` to one exact recording command from `focusedTests`. Keep every
passing check and its recordings in the proof so Daily can show them all.
Use `command: null` with a short `reason` only when the entire subject has
no interaction to demonstrate.
A browser check or a UI filename alone does not decide applicability.

Merge and Close match required captures to passing checks and the right child.
Close saves the decisions with delivery evidence. Retro checks those decisions
against the retained recordings. Other proof requirements still apply.

For older work, Factory checks the changed paths, focused commands and verified
recordings. If a possible interaction remains unresolved, open the reported
`.issues/tutorial-reviews/*.review.json` and inspect the delivered diff and
linked proof. Save a JSON object with `tutorialRequirements` for the listed
IDs at the answer path in the message. Retry Close or Retro without rerunning
Work. The answer applies only to that issue, delivery and set of missing IDs.
An interactive decision still needs a verified capture.

Daily looks for older
recordings in verified Close attachments and matching group recordings.
If a known recording is unavailable, Daily identifies the gap.

Choose **Open investigation report** to read published findings directly.
Other changes show saved observations and passing checks inline. Missing
behavior evidence is explicit. Boss batch issues stay out of Daily.

When a passing delivery check includes a tutorial, **Show me** walks through
the verified steps. **Verify this** asks for a separate human judgment after
the walkthrough. Choose **Clear**, **Unclear** or **Defer** to save that
answer on the closure. Only **Mark reviewed** changes review status.

**Show me** opens a floating guide. Drag **Move** or focus it and use the
arrow keys. Follow the arrow on the real page. Your changes persist, including
design comments on the closure title. **Back** and **Next** only move the
guide. Return to the indicated page to resume. If a control is missing,
**Skip step** continues without credit and **Exit tutorial** closes the panel.
Only performing all steps completes the walkthrough.

New recordings include control and page information. For older recordings the
guide uses the instruction to find a unique control. It never clicks recorded
coordinates. For Timey, choose **Open Timey** to use the configured App URL
with the Factory integration enabled.

Choose **Open original issue** to open the saved issue. On the current eligible
closure, choose **Reopen** and enter a comment to save with the decision. Factory
keeps closure reports and review status under `.issues/closure-review/` on the
serving project. Archiving or deleting the issue preserves these records.

Run `node scripts/closure-review-tutorial.mjs` to try the workflow in a guided,
disposable Factory project. The guide opens in Chrome and uses fixture issues,
including one you can permanently delete.

### Sidebar selection

Use **Search notes, issues and chats** to find notes, issues, chat titles and
saved messages. Results include closed chats. Press Tab to move through results
and Enter to select one. A chat opens in a read-only preview at the matching
message. Press Escape to return to search. Previewing leaves tabs, drafts,
attachments and running work unchanged.

To continue a closed project chat, press Tab from its result to **Reopen** and
press Enter. Factory checks your access again, focuses the original tab and
scrolls to the matching message. Your draft stays unsent. If Factory cannot
recover the agent context, you can still read the saved messages and attachments.

While filtering, you can collapse a status section until the search or badge
changes. Opening an issue keeps your scroll position and filters in place.

### GitHub issue refresh

Click **↻** beside **＋** on any GitHub folder in the sidebar to refresh all
GitHub folders, including collapsed ones. The left column and the Issues page use the same confirmed snapshots.
Creating an issue adds its row as soon as GitHub confirms it and preserves the
current selection. The GitHub and Factory rows identify their sources.

### PostgreSQL evidence for Merge attempts

Merge keeps up to 64 redacted PostgreSQL failure observations per attempt in
`.issues/factory-ui/flow-evidence/<attempt>/merge-store-failures.json`. It keeps
the first 32 and most recent 32 observations and records how many it dropped.
Preserve the project's `.issues` volume when replacing the runner. This
journal uses that volume during a PostgreSQL outage and remains readable
independently of the rolling diagnostic activity.

Read `/api/merge-store-failures?attempt=<attempt>` to correlate with available
Coordination receipts. Add `operation=<operation-or-receipt-id>` to narrow the
result. A missing pool sample is null. A receipt can be matched, unmatched, or
unavailable if Coordination cannot be read. The diagnostic captures the logical
store role even when the stores share a PostgreSQL server.

## Setup guide

Open **Factory settings → Setup guide** or use `/?settings=setup`. Choose a provider and enable it to run checks. **Check Codex CLI** runs a version check on the Factory host. If the CLI is missing, the guide shows the install command and offers to open it in Terminal on standalone macOS with npm available. Check again when installation finishes.

On standalone macOS, the sign-in button opens the provider’s native login in Terminal. On other standalone hosts, run the displayed command. Finish authentication and use **Check sign-in**. Hosted OpenAI uses the selected machine’s connection dialog. Under **API key via environment**, choose **Recheck environment** after adding a key. **Test API key** requests the provider’s model list from the Factory host. It does not send a model prompt or verify billing, quota or access to a specific model.

Skip Postgres if you use files or Git. The storage step shows the default profile and explains which destinations support each role.

The guide keeps tutorial choices in memory. Enabling a provider takes effect immediately. Login, installation and tests run only when requested. Open the linked settings pages to test and save actual changes. Select Setup guide again to resume during the same page session. Finish closes settings without changing credentials, moving data or starting work.

## Factory developer login

Set `FACTORY_DEVELOPER_ACCOUNTS` in the Factory server environment to a JSON object mapping each developer's username to a salted password hash. To generate one value, enter the developer's password at this Bash prompt. The command writes the salt and hash to standard output.

```bash
read -rs -p 'Developer password: ' developer_password
printf '%s' "$developer_password" | node -e "const {randomBytes,scryptSync}=require('node:crypto');const salt=randomBytes(16);const password=require('node:fs').readFileSync(0);console.log(salt.toString('hex')+':'+scryptSync(password,salt,64).toString('hex'))"
unset developer_password
```

Restart Factory after changing the account map. Select the user icon beside Settings to sign in from the current view. Select the same icon and choose **Log out** to end the session. Developer sessions expire after eight hours or when Factory restarts. The Factory developer cookie is separate from the Timey account. Hosted Factory continues to require operator access.

## Project releases

Open **Publish** at the right of the second header row. In **Compare branches**, choose origin branches and preview the release to inspect included issues, pull requests, unattributed changes, version and approval requirements. Selecting **Compare branches** again keeps the preview. Changing a branch or version clears it. **Confirm Publish** above the preview submits the reviewed release and opens **Release History** on success. If confirmation fails, the error appears next to the action and the preview stays open. **Promote** selects a verified candidate and has its own preview and confirmation.

**Release History** shows delivery progress, verification, deployments and related releases. Follow an issue link to its Factory page or select a version on an issue page to open its release record.
