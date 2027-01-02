# Configure and move Factory stores

Factory uses one Coordination store for the project. Each issue saves its own
Issue and Artifact destinations, selected through a named Issue storage profile.
The project also selects a Coordination artifact store for large coordination
records and operation receipts. See [the profile decision](../adr/0023-select-issue-and-artifact-storage-per-issue.md)
for these boundaries and the [store specification](../plans/issue-stores.md) for
ownership, outage, and retention behavior.

Local mode uses files on your machine. Remote mode uses Git, Postgres, or DynamoDB
for Issue and Coordination stores, and Git, Postgres, or S3 for artifacts. Local
file stores are not used for remote issues. The project's mode is fixed after
its version-2 configuration is saved; changing mode requires a separate project
migration that is outside the initial profile implementation.

Adding credentials or a configured destination does not move existing data.

Before the first import, Factory moves untracked local reports in the configured
Closed state from the open directory to `.issues/closed/`. It keeps the report
bytes intact. Move tracked reports and reports on a shared queue through review
before importing. Reconcile duplicate IDs and reports in Closed with conflicting
states first. A pending import requires its original snapshot. A confirmed
catalog skips this migration.

Factory reserves display numbers for the
local reports before it starts writing the shared catalog. The import and local
issue list then use the same numbers if a list request arrives during import.
Keep the Coordination number counter and the complete local number registry when
clearing or migrating issue data. If a counter is restored from an older copy,
new assignments advance past the highest display number recorded in surviving
local or remote-tracking issue branches. Branches provide only the numbering
history they still contain.

When one Git destination holds all three roles, Factory imports up to four
legacy reports per Git commit. Each commit includes their issue records, catalog
entries and artifacts. On retry, Factory checks reports already imported against
the original manifest before continuing. Concurrent artifact uploads to the same
Git provider wait for the preceding write to finish.

## Prepare Postgres

1. In **Factory settings → Data Connections → Postgres**, select **Add connection** and give the connection a name. Save it and expand its row to check its
   `FACTORY_STORAGE_POSTGRES_URL`, `FACTORY_STORAGE_POSTGRES_USER`, and `FACTORY_STORAGE_POSTGRES_PASSWORD`
   environment variables are available. Configure missing values in the project's
   private environment. The URL
   names a dedicated database, such as `timey_issues_db`; it cannot be the
   application's database, including through another schema or another user.
2. On the Postgres page, use **Test connection**. To provision a database, open
   **Data Storage → Coordination → Postgres database setup and disk usage**, expand the connection, and select
   **Create database and prepare Coordination** after a successful connection test.
   The configured role needs `CREATEDB` when the database does not exist, and
   permission to create the `factory` schema and its tables. The setup action
   prepares Factory's Coordination store in the new database. Select the connection under **Issue coordination**, then press **Save** to run the checked migration of
   existing Coordination data. No separate database is needed for each storage
   role. Keep credential values out of `.issues/stores.json` and source files.

Expanding a connection under **Data Storage → Coordination → Postgres database setup and disk usage** reads disk usage for that database. The total covers the whole database. The list shows
existing Factory storage tables, including their indexes, largest first.
Select **Refresh** on a connection to read its current sizes again.

Factory keeps idle Postgres connections for up to 30 seconds so periodic checks
can reuse them. Within each Postgres record store, the runner queues writes that
need the same database lock before checking out a connection. Reads can use the
other connections while a write waits for the lock.

For a file record store, the runner queues its writes to the same store directory
before taking the filesystem lock. A per-store SQLite transaction protects
creation of `write.lock` and its owner marker. A paused writer keeps the
transaction. If it exits before writing the marker, the next writer can take
the transaction and remove the empty directory. Populated locks still require
evidence that the recorded local process exited or its PID was reused.
Stop older runners before upgrading a shared directory because they do not
take the transaction.

When the database is unavailable, Factory explains whether it timed out waiting
for a free connection, timed out opening one, or lost an open connection. It
shows a general database error when it cannot identify the cause. A pool wait
timeout names the waiting operation in the top error banner when shared storage
is unavailable. Postgres settings also show the operation when a connection
check times out.

Under **Diagnostics → Shared stores**, pool wait timeouts and successful waits
of at least 250 ms include the operation and time spent acquiring the
connection. Diagnostics also show the failure category and the pool counts
at the time of the observation.

Factory also saves local evidence in
`.issues/factory-ui/flow-evidence/<attemptId>/postgres-incidents.json`.
Background operations use `_background`. Each file keeps the latest eight incidents
and counts older ones. Merge retains its separate failure file.

At 250 ms a pending checkout saves the last 30 seconds of pool counts, event-loop
delay and up to 512 recent events. Match the waiting operation to its outcome by
`waitId`. Each holder has its own checkout ID, backend PID, age and release time.
A separate connection checks transaction ages, wait events and blocking PIDs.
A missing backend, restricted access or an unavailable observer leaves the local
timeline intact. A late callback can record an elapsed wait after it ends.
Acquisition failures always trigger capture. SQL, record keys and values stay
out of the incident file.

If another process locks the local SQLite diagnostics, Factory continues serving
database requests and may skip diagnostic entries until the lock clears.

## Prepare S3

1. Use the existing private artifact bucket. Set `FACTORY_ARTIFACTS_BUCKET` to its
   name and `FACTORY_ARTIFACTS_BUCKET_REGION` to `eu-central-1` for the supplied
   bucket. Factory passes this region explicitly to the S3 client.
2. Give the runner's existing AWS role or profile `s3:ListBucket` on the bucket
   and `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on both object
   prefixes. The configured issue evidence prefix defaults to
   `factory/artifacts/`. Coordination artifacts and overflow operation
   receipts use `factory/coordination-artifacts/` in the same bucket. Older
   references use their existing locations. Use the checked Artifact store
   migration to move existing objects. Grant access to
   `factory/tests/artifacts/` separately for contract tests.
   `HeadObject` uses `s3:GetObject`, and `ListObjectsV2` uses `s3:ListBucket`.
   See [S3 API permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html).
3. If the bucket requires a customer-managed KMS key, allow the corresponding
   encryption and decryption operations for that key. See
   [S3 encryption permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html).
4. Keep retained evidence outside automatic expiration rules. Storage moves keep
   old verified data; they do not authorize deletion or change retention policy.

In **Factory settings → Data Connections → S3**, select **Add bucket** and give
the connection a name. Enter the environment variable names for the bucket and
AWS region. The form starts with `FACTORY_ARTIFACTS_BUCKET` and
`FACTORY_ARTIFACTS_BUCKET_REGION`. Use **Test connection** to check access, then
save. To use that bucket for new issue artifacts, select its name in **Data
Storage → Artifacts** and save the storage settings.

Factory uses the AWS SDK credential chain. Use the existing AWS role, SSO session,
or profile; no Factory-specific AWS access-key secret is required.

For a blocked artifact upload, check the attempt summary for the provider code,
SDK attempt count and total retry delay when available. For `EPIPE`, `ETIMEDOUT`
or `RequestTimeout`, check connectivity to S3 before retrying. For `AccessDenied`,
check the runner’s write permissions for the bucket and prefix.

Open **Diagnostics → S3 requests and bytes** for cumulative counts by
project, Artifact store, and S3 command. Totals persist on the Factory runner
across restarts. Counts include failed calls and SDK attempts. Byte totals
cover complete object downloads and accepted uploads. Requests such as HEAD
and LIST count as calls and contribute zero object bytes.

Failed conditional uploads with HTTP 409 or 412 count as PUT conflicts.
Diagnostics show other PUT failures separately. Older failures recorded before
classification remain in the failed-call total and appear as unclassified.

Each GET started to verify an object after a PUT conflict counts as a conflict
readback. Readback calls and bytes are subsets of the GET totals. A readback
counts bytes once the full body downloads, including when digest verification
later rejects the body. An incomplete download counts as a call with zero
object bytes.

To assess duplicate uploads, take two snapshots of these totals on the same
Factory runner and store over a representative period of normal activity.
Compare the timestamped deltas for PUT conflicts, conflict readback calls,
and conflict readback bytes against the total PUT calls, GET calls, and
downloaded bytes in that period.

For packed coordination objects, each S3 Artifact store keeps up to 256 recently
read bodies within 64 MiB in memory. A later GET sends the cached ETag. If S3
returns HTTP 304, Factory verifies and uses the cached body and records a
completed call with zero downloaded bytes. A new body still goes through the
size and digest check. Missing objects and access errors still surface to callers.
Ordinary evidence reads and upload verification use full reads when they need
the body.

## Prepare DynamoDB when selected

1. Create a table with string partition key `PK` and string sort key `SK` in the
   selected region. Factory does not create runtime tables. No secondary index
   or ownership TTL is required.
2. Configure the table name and region on the named DynamoDB store. Issue and
   Coordination records can share that table; Factory separates projects and
   configured stores in the partition key.
3. Grant `dynamodb:GetItem`, `dynamodb:Query`, `dynamodb:PutItem`,
   `dynamodb:DeleteItem`, and `dynamodb:ConditionCheckItem` for that table.
   Transaction permissions apply to their underlying item actions; see
   [DynamoDB transaction permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html).
4. Choose a separate Artifact destination for large histories and file contents.
   DynamoDB stores bounded references to those immutable artifacts.

## Connect services and choose storage

1. In **Factory settings → Data Connections**, use the **Postgres**, **S3**, or
   **DynamoDB** tab to add a named connection. For Git branches, open **Git →
   Manage Git storage connections**. Use **Test connection**
   on a draft or a saved connection. For additional databases, use distinct
   environment variable names. For multiple S3 buckets, enter each connection's
   bucket and region variable names.
2. On an S3 connection, **Browse stored artifacts** opens the inventory filtered
   to that bucket and titled with its connection name. The artifact storage
   settings also open the selected S3 bucket. The **×** removes an unused connection from Factory’s
   configuration. References in profiles, issue records, or retained operations
   block removal. Factory verifies references before removing a connection.
3. In **Data Storage**, the **Issues**, **Artifacts**, and **Coordination** tabs
   offer compatible named connections, including Git. Use **Manage connection**
   to open the corresponding Data Connections tab. Local installations keep
   file connections under **Issues → Advanced**. Changing to shared services
   requires a separate migration.
4. **Issues** and **Artifacts** set the defaults for new issues. Name other
   profiles or switch the default under **Issues → Advanced**. Folders can override
   the default under **Factory settings → Issues**. Existing issues keep their saved choices.
5. **Coordination** sets the stores for the shared work queue and its files.
   Review the transfer before confirming. Affected work must be idle and pending
   operations reconciled first.

For a shared Git queue, Factory reads publication settings from
`factory.config.json`. GitHub branch rules govern repository enforcement.
The main **Git** page shows GitHub App checks, the Factory checkout branch,
and repository and PR settings.

Configured destinations and roles are fixed after saving. To change a
database, table, directory, or Git branch, add a new connection and perform
a checked move. Display names remain editable.

Profile edits and defaults affect future selections. Existing issues keep their
saved Issue and Artifact stores. Retiring a profile removes it from new choices
without rerouting those issues. A retired profile cannot be the project default.
Invalid selections block creation instead of falling back to another destination.
Existing physical stores remain configured so retained references can be read.

On another runner, configure the same named destinations and its private
credentials. Runners derive a common project identity from the repository remote
and keep distinct runner identities. A runner follows completed project-role
migrations only after verifying their shared receipts and configured target.
An unknown target blocks shared changes and keeps cached browsing available.

Flow and its Issues tab show the last confirmed local snapshot immediately
while one shared refresh runs in the background. Polling starts another refresh
no sooner than 30 seconds after the previous refresh finishes. After a server
restart, cached issues remain read-only until storage is confirmed. A failed
refresh shows a warning and preserves cached browsing. Shared edits and execution
still wait for fresh authoritative checks. The local snapshot keeps issue
metadata in memory and loads full reports and flows from verified fragments
on demand. Postgres reads the selected reports, flows, and sequential
memberships in batches during a shared refresh.
When a deleted issue has neither a cached evidence manifest nor a previous
flow, refresh skips the scan for shared files that other issues still need.

When Boss checks a queued Publish candidate, it reads the claim, flow and
catalog revisions before refreshing the issue. The refresh still reads a
fresh snapshot. Within that candidate check, the bounded record cache can
reuse an unchanged artifact payload so the snapshot connection needn't wait
for a second download. A changed digest requires a new read. Selection still
checks the saved revisions at commit.

Opening an issue refreshes its retained
evidence manifest in the background. Issue views and evidence listings use
manifest metadata. Opening a file or command log verifies the requested bytes
against the saved digest and reuses a valid local copy. A log stored in chunks
fetches only the chunks for that log. Execution paths that
verify multiple pieces of evidence can still hydrate them in bulk.
Work retains its source issue snapshot as a single evidence file. The
snapshot's historical file references remain with their original issues.
Evidence collection retains every verified file path and reuses uploads for
identical contents of the same media type within a single save.
Within a Factory process, concurrent evidence collections for one project
share four upload slots. This leaves room for ownership reads and checkpoints
in the default ten-connection pool when uploads check the migration gate.
When an evidence file matches the path, digest, and size already recorded for
the same S3 store, Factory keeps its existing reference. When a recovery finds
the same contents at another path, it verifies the stored S3 object before
reusing it. Factory reserves and releases the references in bounded batches
when it publishes an evidence manifest.

Rebuilding an idle flow saves its changed structure and confirmed operation in
one Coordination transaction. The transaction checks the catalog, original flow,
absent claim, migration gate, and operation revisions together. It does not
publish a temporary claim before saving. New saves belonging to a running attempt
also record the flow and confirmed operation together, checking the exact claim
revision without releasing it. Confirmed saves retain the input digest and
attempt identities for replay and discard. The transaction retains the full Flow
in its Flow record. Older pending operations retain their recovery protocol.

## Move existing issues

1. Open an idle issue's **Issue settings** and choose its **Issue storage profile**.
   Selecting a different profile starts the checked move automatically. Progress
   and errors appear beside the selector. The destination-branch dialog and bulk
   editor also show the profile choice. Move a master and all attached sub-issues together.
2. Confirm when the move includes a master and its attached sub-issues.
   Factory copies and verifies issue records and owned artifacts
   before switching both saved destinations. IDs, display numbers, and original
   report bytes remain stable. A failed copy preserves the source destinations.
   Within a move attempt, shared references to the same source and destination
   objects reuse one verified copy. Each issue retains its own copy ownership.
   A merged issue stays read-only throughout storage migration.
   When only the Issue store changes, artifacts stay in their existing store;
   the move does not scan or copy retained project artifacts.
3. If the move fails or the connection is lost, the selector returns to the
   last saved profile and shows the error. Select the intended profile again to
   retry the same operation. The move retains its operation identity; it does
   not report success until authoritative readback confirms the destination.

Normal profile changes check the issue's saved migration references and this
browser's retained retry identity. To discover older unfinished moves from another
runner that stopped before sealing an issue, open **Factory settings → Storage → Transfer history and recovery**
and choose **Check for interrupted transfers**. This explicit recovery
search reads historical operations and can take longer than a profile change.
Factory keeps only pending operation details for recovery as it scans the history.
It also identifies other pending updates that can block permanent deletion.
**Reconcile stale save** retains the original operation and marks it rejected
once Factory verifies that the issue has advanced and released its claim.

A master and all attached sub-issues must use the same Issue and Artifact stores.
Grouping compares actual destinations, so profiles with different names can still
be compatible. If either destination differs, move the issues explicitly before
grouping them. Grouping never moves data automatically.

### Sequential master references

The Coordination store saves a master's active **Contains sub-issue**
annotations together. Each annotation holds one child reference and a position
that determines Sequential Work order. The child's catalog entry indexes its
master reference, so Factory can show the holder and check deletion directly
from the selected child.

Create, attach, detach, and reorder use the guarded grouping controls. The
membership transaction checks the affected child catalog revisions and matching
destinations when membership changes. The same check prevents two masters from
attaching one child. Detaching releases the master's reference. A **Fixed**
closure keeps the references and closes the attached children as **Fixed by**.
Other closure reasons release the references and leave the children open.
Factory retains each child's Request scope and detach history in the master
report, and keeps saved Work and Close scope with their proof. Existing
Sequential masters retain their saved order when Factory migrates them to
membership annotations.

## Before enabling or upgrading Git coordination

Stop older writers on every machine. Factory can inspect the stored bootstrap
and profile versions, attempts, claims and publication receipts. A stopped or
offline runner cannot advertise which binary will start next. Upgrade those
installations before reconnecting them.

1. Choose a queue branch separate from delivery, source, `claims/*` and
   `queue-updates/*`. Follow the [queue cutover](../plans/shared-issue-queue.md)
   to verify the seed, detach tracked reports and numbers and commit that change.
   Keep the source revision and local drafts until you have compared them with
   the queue. Resolve any differences in content, numbers or open and closed
   locations explicitly.
2. On each owning runner, confirm outstanding queue PRs and checkpoints with
   the previous version. Recover interrupted attempts there. Check the exact
   claim owner before release. Reconcile remaining claim and publication refs
   and locks before retrying. Resume a pending import on its original runner.
3. Restore missing named stores and private environment references. Repair
   invalid folder defaults and missing group members. Keep attached members
   on the same Issue and Artifact destinations. Use a checked migration for
   an intended storage change.
4. Open Factory again. The Git import reads the verified queue revision without
   refreshing local drafts or reconciling claims. A confirmed import keeps
   current ownership on restart. Projects using only Postgres need no Git
   queue setup, even if a legacy shared queue flag remains.

## Upgrade an existing registry

Stop older Factory runners before activating profiles. Version-1 registry reads
produce a deterministic version-2 view without rewriting the file. Generated
profile IDs retain the old Issue store IDs, paired with the previous project
Artifact store. The previous project Artifact selection becomes the Coordination
artifact selection. Existing issue catalogs receive concrete Artifact destinations
through checked activation. This configuration upgrade copies no artifact contents
and retains existing physical references.

The selected legacy destinations must agree on local or remote mode. Unused
configured destinations remain available for historical reads; incompatible legacy
profiles are retired. Resolve incompatible existing issue destinations or master
groups before the new model activates. Invalid or retired folder defaults block
new selections until repaired. The upgrade never silently moves data to satisfy
these rules.

Stop and upgrade older Factory runners on connected machines before activating
canonical stores. Older binaries cannot honor the new shared ownership records.
The first canonical bootstrap copies verified local reports, display numbers,
saved flows, and Flow evidence. Active Flow attempts and existing shared queue
claims require explicit recovery first.
Factory starts canonical storage without launching the old shared-queue writer or refresh path. The catalog
owns issue routing; local Markdown and flow files become display projections.
Unconfirmed local edits are retained as drafts. Status changes, claims, and
storage refreshes do not update source HEAD, the source index, or workspaces.

## Verify a configured installation

Run the local contract and UI checks before a live cutover:

```sh
node --test scripts/storage-profiles-config.check.mjs scripts/storage-profiles-ui.check.mjs scripts/store-settings.check.mjs scripts/store-runtime.check.mjs scripts/store-records.check.mjs scripts/store-artifacts.check.mjs
node scripts/flow-browser.mjs --stores
```

`node --test scripts/store-git-http.check.mjs` checks large artifact uploads
through a real HTTP Git server. It covers rejected chunked uploads, retained
authentication, exact branch leases, and recovery after a lost acknowledgement.

Remote contracts require explicit opt-in and isolated test namespaces. Record
contracts select providers with `TIMEY_STORE_TEST_PROVIDERS`; disposable DynamoDB
tables must start with `timey-store-test-`. Artifact contracts enable Postgres and
S3 with `FACTORY_STORES_LIVE=1` and read environment references from
`FACTORY_STORES_ENV_ROOT` when set. Tests create random project/store namespaces
and remove their own data. Disposable DynamoDB provisioning additionally needs
explicit `TIMEY_STORE_DYNAMODB_CREATE=1` and table creation/deletion permissions.

During an outage, inspect cached history and keep local drafts. New shared
changes and runs wait for storage. An existing Work attempt can finish locally;
its retained result remains pending until synchronization succeeds. Local Stop
still cancels the owning runner. Remote Stop remains a request until its owner
acknowledges it, and neither a lost connection nor elapsed time releases a claim.

Active attempts retain progress on the owning runner as it arrives. The runner
checks shared ownership and remote Stop requests every five seconds. A Stop
request flags the claim in the same commit that saves the command. An attempt
admitted by the current process uses that flag to skip reading the command
history when Stop has not been requested. Recovered attempts read the commands
directly so they also see older requests. Other
runners receive periodic progress and Flow updates about every three minutes
when the issue or Coordination artifact store uses S3, or about every 30 seconds
for other stores. When an attempt enters a checkpoint wait or finishes, the
runner flushes pending progress before yielding capacity or confirming the
result. Repeated flushes with no new journal events reuse the confirmed
progress after checking that the attempt still owns the claim.

The Postgres record store batches the changed records, operation receipt and
reference index updates within its checked transaction.

## Finish an interrupted deletion

Permanent Delete removes the issue and evidence whose exclusive ownership it can
verify. Files shared with retained issues stay available. Archive retains the
report and history. For a shared archive move, report checks use the report and
its revision. Factory still reads the Flow to confirm the result and refresh the
display. An already confirmed move does not require a second publication.

When Factory accepts a confirmed Permanent Delete from an issue or issue list,
it saves the reviewed selection, closes the dialog and hides the accepted
issues while the job runs. A failed removal returns any surviving issue to
the list. Factory shows a storage blocker in the confirmation dialog or, if
the job already started, on the initiating page. When a job resumes or finishes,
its waiting alert clears automatically. Other jobs’ warnings stay in place.
Failure messages remain visible until dismissed. A completed rewind can leave
the report intact. Review and confirm deletion again after resolving the blocker.

Migrations and deletions share the project storage lock. Factory releases a
leftover lock only when its operation and token match a confirmed operation
and the active store receipt or deletion tombstone agrees. It checks all three
revisions together. A pending operation, an unknown owner or a redirect keeps
the lock in place regardless of age.

**Actions → Background Jobs** counts an issue as complete only
after cleanup. If storage fails, check the error there and restore access.
Factory retries automatically unless you paused the job. A restart preserves
the selection, results and any manual pause or cancellation.
The store guards the issue and its affected membership while removing records.
Legacy shared local artifact removal retains its exclusive reference check.
Unrelated issue navigation and local notes remain available.

Postgres uses a partial index to find pending operations before Factory checks
deletion admission. The first admission builds the index concurrently on an
existing database. Other storage operations can continue while it builds.
Factory verifies older external payloads and records the revision of each
finished operation, so later checks can skip it. A changed revision is checked
again. The proposal Delete button waits for confirmation while the store checks
admitted work and shared evidence.

The Postgres adapter escapes embedded NUL characters in record and receipt
payloads before writing JSONB and restores them on read. Existing rows need no
migration. Upgrade all runners that share the store before they read newly
escaped rows.

Permanent Delete releases the selected issue's indexed S3 references. It queues
objects with no remaining indexed references. The job waits for
the collector to check and remove its queued S3 objects after the issue seal
is released. A failed object deletion remains queued for the idle collector
to retry. The collector verifies surviving shared records and receipts. It
also checks publications and Discuss
attachments in the current checkout. Publications and attachments on another
runner have their own local copies. If a reference source is unavailable,
Factory keeps the candidate artifacts. Deleting an unopened proposal during
another active claim keeps the proposal's S3 evidence. Files in stores outside
the checkout retain their existing policy.

For issues created with PostgreSQL as both the Issue and Coordination store
and S3 as the Artifact store, PostgreSQL indexes the issue's records and receipts
as they are written. It changes the stored asset counts in the same transaction.
Delete reads that issue's index and checks only its candidate counts. The
request uses stored reference metadata for packed issue records and receipts
when available. It still opens payloads with incomplete metadata and operation
records whose contents determine which issues they belong to. The issue
removal receipt confirms after queueing zero-count candidates. Shared content and
copies outside the indexed stores remain subject to the worker's ownership
check. Older issues and issues whose stores moved use the retained-history
path until a project requires the reference index. Run
`node scripts/factory-reference-backfill.mjs` with the project idle to rebuild
the PostgreSQL index from current records and receipts, and enable that
requirement. Later S3 deletions require a current index. If a store move changes
the index basis, rebuild it before deleting again.

Factory records an S3 object's bucket, key, and digest in a separate
Coordination namespace before uploading it. This entry survives a failed
metadata write and identifies the attempted upload. Reference-only inventory
uses bounded reference metadata saved with new overflow records and operation
receipts. The scan opens packed receipts whose metadata is missing or incomplete,
and decodes evidence manifests for owners with release markers. Other indexed
owners in the same receipt can still use their reference metadata. When omitting
Artifact inventory, the scan verifies potential self-inventory against its body.
The upload catalog records physical locations. Current records and retained
receipts supply recorded ownership.
Reference reconciliation stores one record per owner and S3 object identity.
Factory issue #651 tracks restoring automatic sweeps after reducing their
database cost. Until then, restarting Factory and deleting investigation
reports leave queued uploads for later cleanup. Unused S3 objects can accumulate.
Records and receipts keep their logical identities across storage moves. Move
receipts that record copies and routing aliases have no ownership of their own.
Deleting an individual issue artifact releases that evidence path and digest,
including its retained manifest copies. Other owners continue to protect the
object. S3 removal writes a durable deletion status. Factory's authenticated
`/api/project-asset-reference` read accepts an object's `sha256` and `bytes`.

Deleting a published report queues its matching S3 copies for cleanup. Factory
checks remaining reports, Discuss attachments, shared records, and retained
receipts before removing a copy. A new upload has a 30-minute
window to acquire an owner.
Expired uploads and objects whose last recorded reference has gone are checked
against the same sources. The cleanup uses the existing storage seal and
processes a bounded batch on each pass. An unavailable reference source pauses
cleanup for that pass. Retained receipts keep their references until retired.
When the project requires the reference index, the sweep reads queued
releases and checks PostgreSQL counts. It also checks references from other
stores and runner-local content that PostgreSQL does not own.
The sweep uses registered object keys and the keys derived from deleted reports.
Publishers' runner-local report and attachment references are recorded by
runner. A different runner preserves those ownership records.
It also reclaims their history in versioned buckets. The S3 role needs
`s3:GetBucketVersioning`, and versioned buckets also need
`s3:ListBucketVersions` and `s3:DeleteObjectVersion`.

### Retire a deletion cleanup receipt

Keep the final confirmed Permanent Delete operation, its completion receipt,
and its catalog tombstone. Retry and recovery use the intermediate cleanup
receipts until the final operation confirms success and the matching catalog
tombstone exists. After that point, `resumeDelete` returns the saved final
result without reading the cleanup state.

With the project idle, run
`node scripts/factory-retire-deletion-receipt.mjs --apply DELETION_ID CLEANUP_RECEIPT_ID`
for an explicitly selected cleanup plan, cleanup start, or cleanup error
receipt. The command checks confirmation and the tombstone, seals the store,
and retires only that receipt. Repeating the command after retirement leaves
the same state. New S3 coordination payloads released by retirement enter the
usual batch cleanup queue. Remaining owners protect shared payloads. The
command keeps legacy payload locations in place and does not run during
Permanent Delete or an artifact sweep. Apply it to deployed data only after
reviewing the exact target receipt against this trigger.

Run `node scripts/factory-s3-orphan-plan.mjs /absolute/path/to/new-manifest.json`
from the project root to preview a bulk S3 cleanup. It lists the project's S3
keys (including versions and delete markers in versioned buckets) and reads
retained references once. The manifest distinguishes unreferenced candidates
from keys referenced only by archived issues. For archive-only keys, retire the
archived records before removing their objects. Existing references with
unclear ownership protect their keys. The command makes no remote writes.
Revalidate the manifest under the storage seal before applying any deletion.

For an approved archive purge on an indexed PostgreSQL project, run
`node scripts/factory-reference-backfill.mjs --purge-archive` to permanently
delete the archived issue records and retain their S3 candidate identities.
Then run `node scripts/factory-archive-s3-cleanup.mjs` to recheck surviving
references and remove eligible S3 versions under the storage seal.

1. Finish running project work before deleting an issue. Deletion holds shared
   changes while Factory checks retained references and removes unused evidence.
   Factory processes retained records and receipts in batches where the store
   supports it. Indexed PostgreSQL deletion reads up to four payloads at a time
   and processes them in index order. The cleanup plan saves record identities, revisions, and
   reference and file checks for the selected issue.
2. If a proposal deletion still holds shared changes before Factory saves its
   cleanup plan, choose **Pause deletion** in **Project settings → Issue Storage**.
   This keeps the proposal and evidence, releases shared changes, and stops the
   current selection before it starts another proposal. To continue later, retry
   Delete from the proposal.
3. If the issue is already absent, open **Project settings → Issue Storage** and
   click **Resume deletion**. The action resumes its original deletion command.
4. Restore an unavailable store, then retry the same action. Factory releases
   shared changes after authoritative cleanup confirmation.

Deletion leaves source worktrees to their existing cleanup controls. For
verified unreferenced S3 objects, cleanup removes the current object and its
versions. Shared objects and their versions stay available.

Run `node --test scripts/store-deletion.check.mjs` to exercise interrupted
deletion and retention with two disposable runner roots. Set
`TIMEY_DELETION_TEST_BUCKET` to a disposable, version-enabled
`timey-store-test-*` bucket in `eu-central-1` to check real S3 object versions.
The check writes to a unique prefix, reads back the exact versions from the
retaining runner, and removes only the versions under its test prefix.

## Rewind paused work

Choose **Rewind** beside **Resume** and confirm the paused run. Factory removes
the run's worktrees and local and remote branches before the issue returns to
**Start**. Retry on the original runner if cleanup is interrupted. See
[paused issue runs](../adr/0013-explicit-issue-flows.md) for the reset behavior.

When a stored run's evidence references are released, the background artifact
cleanup action removes queued S3 objects. The issue report, final discard
receipt, and artifacts referenced by other retained work remain available.
Investigation report entries that never retained an evidence copy do not block
cleanup. If a retained copy is missing or fails verification, cleanup stops
before deleting any objects that could still be referenced.

`node --test scripts/store-discard-work.check.mjs` checks the discard receipt,
reference release, and queue confirmation with a disposable storage fixture.

## Recover ownership

The ownership panel in Issue settings identifies a retained claim. When Factory
allows recovery, **Release claim** opens this panel from **Last blocking error**,
or from the issue header if there is no blocking error. Stop and reconcile the
original runner, enter a reason, confirm the statement, and select **Recover ownership**. Recovery checks
the exact issue, attempt, runner and owner token. It retains the attempt history
and fences a late result from the original process. A merged issue stays read-only.

For an interrupted Boss batch Merge, Factory checks the exact finish receipt
first. Without a receipt, confirm that the original command and its suite have
stopped and that outstanding Git and API operations were reconciled. Factory
checks the saved batch and its GitHub PR before releasing the claim. An
unresolved PR outcome or an operator hold keeps the claim in place. Recovery
does not start Merge. Retry uses the saved block and its existing approvals.

Boss pauses a disconnected contribution or final batch Merge if the exact issue
claim belongs to this runner, the attempt is no longer active, and Boss has no
saved GitHub write for it. Another Merge can take the delivery slot. The paused
entry keeps its queue position for Retry, and the issue claim still requires
explicit ownership recovery.

Local Stop remains available during a storage outage. Remote Stop stays requested
until the owning runner confirms cancellation. Neither an elapsed timeout nor a
Stop request releases ownership by itself.
