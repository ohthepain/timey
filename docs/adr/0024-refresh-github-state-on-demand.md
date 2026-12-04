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
