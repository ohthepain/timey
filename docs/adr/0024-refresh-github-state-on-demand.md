# Refresh GitHub state on demand

Display freshness does not justify recurring GitHub requests. Views reuse saved
observations across navigation and restarts. Missing observations and explicit
refresh requests can read remote state. A refresh updates the current view and
shares duplicate requests without scanning every issue's PR.
Opening a selected Flow uses the saved observation while any GitHub lookup runs
in the background. The completed lookup signals the page to refresh.

Operations check current facts when needed and can refuse an action whose
displayed availability is stale. Active operations retain bounded checks and
ownership synchronization. This preserves [merged issue
guards](0020-freeze-merged-issues.md) and provider-enforced merge protection.

Shared queue display synchronization follows the same policy. Remote changes can
remain unseen until a request such as **Refresh queue** in Project Issues or
an operation that needs current state. Failed refreshes retain saved values and
their last successful check time. See the [agreed design](../plans/github-refresh-on-demand.md).

## Recover after GitHub App quota exhaustion

Boss waits 15, 30 and then 60 seconds between observations of the same open
PR head. Merge also doubles its initial polling interval up to a minute while
readiness stays unchanged. Concurrent equivalent reads share a request.
A completed observation never substitutes for a fresh edit or delivery guard.

Factory shows the affected quota resource and UTC retry time. Runners sharing
the project coordination store reserve one probe per installation and resource.
The later of Retry-After and an exhausted bucket's reset applies. Without timing,
the delay doubles from one minute to fifteen minutes. Another runner can take
over after a lost probe. Standalone commands and Git-backed coordination use
local SQLite so checking the cooldown cannot itself require a GitHub request.
If the state directory is inaccessible, standalone cooldowns last only for
the process lifetime and local request history is unavailable.

A delayed view refresh can record an external merge. It cannot launch Work or
accept an issue. Active delivery resumes through its existing checkpoints and
write reconciliation. Stopping it cancels the wait.

For an incident, read the latest 10,000 App events from the `github_usage`
table in `$XDG_STATE_HOME/timey/github-calls.sqlite` (default state directory
`~/.local/state`) on each runner. The `details` JSON distinguishes sent calls
from suppressed requests. A nonzero retry marks recovery attempts. Resetting
call history clears this evidence and leaves the cooldown intact.

## Discover manual merges

The Boss checkpoint checks for delivery independently of display refreshes.
Every 15 seconds, runners share a cursor in the project coordination store.
One checkpoint examines up to 32 open issue flows and reserves at most one
linked PR with a completed Publish. A PR waits at least a minute between
ordinary checks. GitHub quota responses defer discovery until the retry time.
The cursor survives restart and wraps to revisit open work.

Factory checks the repository, source branch, PR and destination against Publish.
When the head advanced, GitHub must confirm it contains the published commit.
The target must contain the reported merge commit. A failed lookup or save
leaves the issue eligible for a later pass. Active claims defer the save.
Boss batches and contributions keep their own delivery checks.

A saved receipt makes the issue read-only and removes obsolete Run requests.
The Merge card shows **Merged externally** without adding an attempt.
[Fixed closure](0020-freeze-merged-issues.md) still checks acceptance separately.
