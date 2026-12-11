# Project Metrics and Tests

Factory starts recording when its live server starts with a dedicated PostgreSQL
connection. Set `FACTORY_METRICS_DB_URL` to use an explicit connection. Otherwise
Factory uses the PostgreSQL Coordination store, or `FACTORY_STORAGE_POSTGRES_URL` if
configured. Runners need to share the database and the project identity from
the store registry. In local mode they can use the same GitHub origin instead.
An unidentified local project uses its own checkout identity. Factory uses
ordinary tables in the `factory` schema and creates no PostgreSQL extensions.
Preview servers do not write telemetry.

The Metrics range applies to all charts. Each live server instance samples its
heap and action inventory once a minute. The work chart takes the peak observed
count per displayed interval after deduplicating action IDs and issue IDs across
servers. Automated polling counts as active work. Human input, permission,
required review, and shared-storage pauses are excluded. Open and close events
come from saved issue records and closure history. Collection keeps the first
rollout date and ignores earlier events. A missing interval in a heap series
indicates that the server did not report during that interval.

## GitHub Merge Conflicts

Open **Metrics** in the Factory header to see **GitHub Merge Conflicts** beside
**GitHub CI test failures**. Factory counts a merge when its local merge or
repair work detects unmerged paths in Git. Each issue branch and pair of
candidate and target commits count once, even if several files conflict or
Factory retries the repair. The graph uses the date when Factory first records
the conflict and shares the Metrics date range.

## GitHub Actions results

Factory reads workflow runs from the configured GitHub delivery repository. The
GitHub App or CLI identity needs Actions read access. A workflow can publish its
individual results as a GitHub Actions artifact with a name beginning
`factory-test-results-` and ending `-attempt-${{ github.run_attempt }}`. Put
`factory-test-results.json` at the artifact root. The Verify workflow publishes
the results it collects from Node tests, application tests, and Factory browser
scenarios.

```json
{
  "version": 1,
  "configuration": "Test (Linux, Node 24)",
  "tests": [
    {
      "id": "settings-update-1",
      "suite": "settings.check.mjs",
      "name": "updates saved settings",
      "status": "passed"
    }
  ]
}
```

Use the GitHub job name including its matrix configuration and one unique ID per
actual execution in the artifact. The IDs must stay stable if the same results
are uploaded again. Include successful cases as well as failures. Use
`failed` for a case that ran and failed. Omit skipped cases. Independent jobs
and partial reruns should report only the executions performed in that
attempt. Factory distinguishes cases by workflow-run ID, attempt, job
configuration and execution ID. This permits multiple servers to import
the same evidence without changing totals.

A job that publishes only an outcome appears as a coverage gap. The Tests
panel also identifies dates before collection began. GitHub makes reruns
available for 30 days after the original run and limits workflow execution to
35 days. Runners sharing the telemetry database share a collection schedule
for each project and repository. Routine imports scan the last day, at most
every five minutes. Once every six hours Factory scans the full 67-day window
to find older reruns and long-running workflows. It retains only attempts
completed after rollout. Factory downloads an attempt's artifacts together and
rechecks incomplete attempts at most every 30 minutes.

The Tests panel starts with the last 30 days sorted by distinct affected PRs.
The layouts share the search, filters, sort and dates. Time lost measures
first failure through next pass for the same test, PR and job configuration in
the selected range. An interval without a later pass is shown as open. Time
lost may include queueing and debug time, and parallel failures may overlap.
