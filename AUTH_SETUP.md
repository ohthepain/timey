# Authentication foundation

This is a partial application cutover in the coordinated authentication/admin migration.
Private progress and recorded performances use validated Better Auth sessions.
Method/module creation and editing also use validated Better Auth sessions.
Beat creation and public-beat copying now also use validated Better Auth sessions.
Existing-beat editing and moves now use validated Better Auth sessions. Ordinary-author deletion now uses the same boundary. The app header uses the Better Auth client for sign-in and sign-out. The `/auth/login`, `/auth/signup`, `/auth/forgot-password`,
`/auth/reset-password` and `/auth/session` screens exercise Better Auth directly.
Use [the approved plan](docs/plans/auth-and-persistence-migration.md)
for the remaining coordinated permissions and retirement work.
Keep unrelated content callers on their existing authentication path until their coordinated authorization cutover.

## Install and configure

Use the Node version in `.nvmrc` and `pnpm install --frozen-lockfile`.
Application and auth now use Zod 4.6.7 under the explicit follow-up approval.
The auth workspace retains the server runtime boundary. Older framework packages
keep their own required Zod 3 dependencies; these are separate, unresolved audit findings.
The approved dependency pins are in the manifests/lock; do not use force, overrides,
or legacy peer resolution to substitute a different combination.

Supply server environment variables through the process environment or an untracked
local environment file. None are `VITE_` variables:

- `AUTH_DATABASE_URL`: PostgreSQL auth owner connection. Owns only `auth` and
  `auth_migrations`, including their tables and migration history.
- `DATABASE_URL`: Drizzle domain connection, explicitly selecting `?schema=domain`
  in a fresh setup. Its distinct owner owns only the domain schema and
  `domain_migrations` history.
  Preserve the existing schema selection on an existing installation; moving it
  is a separate operation, not part of this foundation.
- `BETTER_AUTH_URL`: public application origin, HTTPS except for loopback development.
- `BETTER_AUTH_SECRET`: a generated secret of at least 32 characters, stable across
  application instances/restarts. Do not use the disposable fixture value.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_FROM` (a sender email address), `SMTP_SECURE`
  (`true` for implicit TLS, `false` for STARTTLS or loopback capture): required
  server-only reset-mail transport settings. Non-loopback SMTP requires TLS.
- `SMTP_USER` and `SMTP_PASSWORD`: optional, supplied together for authenticated
  SMTP. Never prefix mail credentials with `VITE_` or commit them.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: optional, supplied together.
  Both missing, or the deployment placeholder `replace-me`, leaves Google
  sign-in off. A partial pair stops authentication from starting. Register
  `${BETTER_AUTH_URL}/api/auth/callback/google` as an authorized redirect URI.
  The sign-in screens read `/api/auth-providers` and show **Continue with Google**
  only when the pair is configured. The response contains no credentials.
  Google sign-in automatically links to an existing password account only when
  both Timey and Google have verified the same email address. Password signup
  leaves the address unverified. Users with an unverified address can still
  sign in with their password.

The retained mail investigation did not establish straightforward SES readiness.
Use the approved local SMTP-capture fallback for local/CI verification. The fixture
starts its own loopback capture server and never forwards messages. A deployment
can supply authenticated SMTP (including separately configured SES SMTP), but sender
verification, credentials and live delivery are separate deployment work. This
slice provisions no AWS resources and sends no external email. The hosted
settings for these variables are in [deployment](docs/deployment.md). Missing/invalid
SMTP configuration fails server initialization rather than silently dropping resets.

Deployers provision schema owners and credentials separately. On an already
verified target, connect as the auth migration owner and run:

```sh
psql "$AUTH_DATABASE_URL" -v ON_ERROR_STOP=1 -f auth/schemas.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f domain/schemas.sql
pnpm run auth:migrate
pnpm run domain:migrate
```

`auth/schemas.sql` creates only the two auth-owned schemas under the connected owner;
it grants no roles. The domain owner must have no rights to alter/drop auth objects,
and the auth owner must have no rights to alter/drop domain objects. The fixture
checks these denials. Use separately scoped runtime credentials when deploying;
this work provisions no real roles, databases, AWS resources or external mail.
Never run Drizzle push against an existing installation as setup.

To append an auth schema change, edit `auth/schema.ts`, run `pnpm run auth:generate`,
review the generated SQL/snapshot and check them in together. `auth/drizzle.config.ts`
limits generation to auth and stores history in `auth_migrations.__drizzle_migrations`.
Domain schema changes live in `domain/schema.ts`. Run `pnpm run domain:generate`,
review the SQL, and check it in with `pnpm run domain:migrate`. History is stored
in `domain_migrations.__drizzle_migrations`. Keep auth history continuous. Do not
copy the old disposable experiment's history or dependency-probe table into this foundation.

## Password reset links during rollout and rollback

Timey uses Better Auth's [`verification.storeIdentifier: "hashed"`](https://better-auth.com/docs/reference/options)
for new verification rows, including password resets and Google sign-in state.
The emailed link still carries the token. Keep mail and fixture logs private.
Better Auth 1.7.31 can look up older plaintext identifiers after rollout.
Enabling hashing does not invalidate those links or rewrite existing rows.

1. Before either switch, pause new reset requests and Google sign-in starts
   across all instances. Drain in-flight requests. Let users finish pending
   flows on the current version until the last verification expires.
   Allow at least one hour after the last reset was issued with the current
   defaults. Check for unexpired rows using expiry times only.
2. Switch all instances together. On rollback, the old version cannot look up
   hashed links and writes plaintext identifiers again. Keep reset issuance
   paused if that exposure is unacceptable.
3. Verify a fresh reset and Google sign-in with disposable accounts before
   reopening each flow. Ask anyone with an expired link to request a new one
   and restart interrupted Google sign-ins. Never resend an old link.

## Google token protection and recovery

With Google configured, Timey enables Better Auth's
[`encryptOAuthTokens`](https://better-auth.com/docs/reference/options).
In 1.7.31, Google sign-in, linking and refresh encrypt new `auth.account.access_token`
and `refresh_token` values. Google may omit a refresh token. Timey does not
request [offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)
or force a new consent prompt. The signed `id_token` remains readable and can
contain personal claims. Scope, expiry and account identifiers also remain
readable. Restrict database access and encrypt storage, exports and backups.
Never log tokens, callback URLs, cookies, key values or whole account records.

**Before rollout**, count existing Google rows with populated token fields
without returning their contents. Enabling encryption does not rewrite old rows.
If plaintext credentials exist, pause writes and take a protected backup.
With approval, revoke the old grants, clear the Google token and expiry fields
while preserving account links, and require fresh authorization. Verify new
writes before reopening traffic. A repeat login can leave an old refresh token
in place.

### Keep keys recoverable

[Terraform](terraform/parameters.tf) generates a stable 64-character
`BETTER_AUTH_SECRET` per environment. Every [ECS app task](terraform/ecs.tf)
must read the same SSM SecureString. Preserve the random resource across
deployments. Check plans for replacement or reversal of operator changes.
[Restart tasks](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-ssm-paramstore.html)
to pick up changed parameters.

Terraform state and saved plans can contain the secret. Encrypt them, restrict
and audit access, and protect version history and replicas equally. Keep a
separately controlled, encrypted recovery copy of the original key, each
versioned key and Google client configuration. Record key version references
with each database backup. Retain access to the backup encryption keys too.
Keep these privileges separate from routine database reads.

### Rotate and roll back

1. Rehearse on an isolated restore. The current ECS task supplies only
   `BETTER_AUTH_SECRET`. Before [versioned rotation](https://better-auth.com/docs/reference/security),
   provision a separate SSM SecureString for `BETTER_AUTH_SECRETS` and wire its
   ARN into ECS secrets with execution-role read access. Keep the original
   singular secret for unversioned ciphertext. Start with `1:<first>`.
2. Generate independent random keys of at least 32 bytes, encoded as base64url.
   Use a new version number for each key. Drain old tasks and pause sign-ins
   and refreshes during switches. Deploy `2:<new>,1:<first>` to every task.
   The first key signs cookies and encrypts new values. Earlier keys decrypt
   older values. A changed signing key rejects existing session cookies.
   Require sign-in again. Clear old session rows before restoring a previous
   signing key to prevent old cookies from working again.
3. Read a pre-rotation access token through Better Auth and refresh it against
   the provider. Check the new ciphertext version without printing the value.
   Retain old keys until all dependent fields have been rewritten or cleared
   and the last dependent backup has expired. Refresh may replace only the
   access token.
4. To roll back, deploy a compatible build with encryption still enabled and
   all required keys. To resume writes under version 1, use
   `1:<first>,2:<new>`. Repeat sign-in and refresh checks. Never disable
   encryption over ciphertext or restore a compromised key to service.

### Restore or respond to compromise

Restore the database on an isolated host with outbound access restricted.
Load the matching secrets and client configuration through the secret store.
Before returning to service, invalidate restored sessions and pending
verifications to avoid reviving revoked access. Reconcile grants revoked
since the snapshot. Use a disposable identity to check login, linking,
decryption and refresh. If a key is lost, require fresh Google authorization
for affected credentials.

For compromise, stop affected tasks and revoke affected grants at Google.
Rotate any exposed client credentials. Replace compromised signing and
encryption keys, including the legacy fallback, in SSM and Terraform's
managed configuration. With incident approval, invalidate sessions and
pending verifications, clear affected Google tokens and expiries, and keep
identity links. Restart with clean keys. Confirm old cookies fail, then
check fresh Google and password login. Changing a local key alone cannot
revoke a Google grant.

Run `pnpm exec vp test run src/server/auth-runtime/google-recovery.test.mjs`
for the local drill. It uses Timey's auth configuration, signed disposable
Google responses, Better Auth's memory adapter and an encrypted snapshot.
Repeat on staging with disposable Google accounts, a refresh grant and a
protected PostgreSQL restore before relying on hosted recovery.

## Factory link in Timey

Set `TIMEY_FACTORY_ADMIN_IDS` on the Timey server to a comma-separated list of stable Better Auth user IDs. Use the ID from `auth.user` after confirming the account. Remove an ID to revoke the link and restart the server after changing its environment. An empty list hides the link for everyone.

The same ID list controls visibility of Method details and New Beat through the uncached
`/api/session` response. Only a listed module owner sees New Beat. Changing the practice
Admin toggle has no effect on either section. All server writes retain their existing
ownership checks.

Project Chat uses the same discovery endpoint on sign-in and window focus.
No local Factory port or build-time origin is needed. In a combined Terraform
deployment, set `timey_factory_admin_ids` to the authorized Timey account IDs.
The deployment already supplies both service origins. Factory operator
authorization remains separate. An explicit `VITE_FACTORY_ORIGIN` overrides
discovery for Project Chat and exposes its connection button to that build’s users.

The signed-in account menu checks `/api/factory-status` while open. Local development requires a running Factory matching this checkout’s discovery file. Hosted Timey uses the configured HTTPS `FACTORY_PUBLIC_ORIGIN`. The link grants no Factory permissions or content editing rights. The practice Admin toggle has no effect on this check.

## Timey account in Factory

Run Timey on `127.0.0.1` with `BETTER_AUTH_URL` set to that origin. Set
`FACTORY_PROJECT_ACCOUNT_ORIGIN` to the same origin when starting Factory. For
example, use `http://127.0.0.1:3000` for both values when Timey uses port 3000.
Factory then embeds the Timey header account control. Login and Account open in
Timey tabs, and Sign out ends the Timey session from the header.

Use a trusted local Timey server. Both services use the same loopback host so
the embedded control can see Timey's existing same-site session. Browsers send
host cookies across ports, so the local Timey server also receives the Factory
cookie. Without this setting, Factory runs without the Timey account control.

## Request and session boundary

`/api/auth/$` forwards real Requests/Responses through the installed TanStack Start
1.114 API route integration. Returning the original Response preserves Set-Cookie.
Configuration loads lazily behind the installed framework's `serverOnly` boundary;
secrets and PostgreSQL drivers belong exclusively on the server. Database sessions
use Better Auth's default lifetimes, cookie caching disabled, email/password and
username login, Google sign-in when both client credentials are set, current-session
logout and reset-session revocation configuration.
The server-owned Nodemailer callback delivers library-generated reset links. The
browser client uses Better Auth's signup, username/email sign-in, Google sign-in,
remember-me, sign-out, reset-request and reset-password facilities. Password confirmation is
checked in the forms; username is the initial display name and email is never
shown on the account screen. Return destinations must be local application paths;
unsafe values fall back to `/auth/session`. Auth routes bypass saved-route
restoration and are not saved, so reset URLs/tokens are not retained there.

This is an explicit partial rollout: the header's Practice account/sign-in link opens
the Better Auth screens and supplies the validated session state for method/module
creation/edit and beat creation/copy controls; the legacy Login/menu remains for deferred content paths.
Private progress and performance server functions call `requireDomainUser` before
accessing records. Strict request schemas reject supplied ownership/token fields.
Browser state gates controls only; it never authorizes a server operation. No admin
authority is added. Public content and anonymous playback/recording remain available.

The practice session control observes Better Auth browser session changes and checks
`/api/session` every five seconds and on window focus outside the auth screens.
Auth screens retain lazy domain-profile provisioning until domain work is requested. Session changes, loss and
profile failures clear cached performances and selected private data. Each browser
private operation also validates identity before and after its request and discards
late results across session generations. Module progress is scoped to the current
identity and replaced when the account changes. A failed persistence operation
leaves local practice available and provides a sign-in/retry message.

Performance replacement retains one saved recording per beat/user, its index and
played-note values. Replacement and explicit recording deletion use one domain
transaction, serialized with a transaction advisory lock per beat/user. Cleanup
removes only performance-owned notes without a content beat link, retaining unrelated
recordings and content notes. There is no historical regrading or tempo snapshot.
Existing best-tempo read/compare/upsert concurrency and the two-write start-beat
operation remain separate integrity follow-up; this slice does not redesign them.

`GET /api/session` returns only the validated user's domain `userId`, with no-store
caching. `requireDomainUser` is also usable inside later server functions: its default
Request comes from the installed `getWebRequest` API. A missing, invalid, expired or
revoked session yields 401. Auth persistence is consulted on every request. Browser
IDs, bearer tokens and email matches cannot supply identity to this path.

Profile provisioning uses that trusted ID as the domain `User` primary key. Existing
domain state is retained on retry; transitional name/email copies are not identity
authority. The legacy nullable unique Keycloak mapping exists only for callers
awaiting cutover. Legacy email collisions fail closed rather than linking accounts;
resolve such disposable fixtures explicitly during the later coordinated cutover.

The auth and domain clients do not share a transaction. A signup may succeed while
profile creation fails. The domain boundary returns 503 and does not return an
identity to dependent domain work. Retry the boundary with the same live cookie
after correcting the domain failure. Concurrent empty-update upserts can race;
only a unique-constraint race with an already-existing identical trusted ID is
recovered. Other failures remain failures. Do not use `/api/auth/get-session` alone
as permission to run domain operations that require a provisioned profile.

## Repeatable verification

Install local PostgreSQL tools (`initdb`, `pg_ctl`, `psql`, `pg_dump`), then run:

```sh
pnpm run test:auth
# Same fixture plus actual rendered screen/cookie/mail checks:
pnpm run test:auth -- --browser
```

For a browser or compiled-server-function check against the same disposable data,
run `pnpm run test:auth -- --pause-for-browser`. After the HTTP/provisioning assertions,
the runner prints the loopback URL and waits for Enter before stopping its processes.
Use the printed target; do not point writes at an existing database.

The runner creates a unique `timey-auth-foundation-*` cluster under `.issues/evidence/`
for `--browser` or under `/private/tmp/` for the default check. It selects
free loopback ports. It creates fixture-only owners and three fresh databases;
it accepts no external database target and never resets a pre-existing database.
It starts the actual app, exercises HTTP cookies/sessions and database persistence,
and stops only its own process group/cluster in `finally`. Do not run concurrent
copies in the same checkout because Vinxi uses a shared build cache.

Evidence stays in the printed directory: command exits/logs, assertion results,
PostgreSQL dumps, migration histories, application log and disposable identity IDs.
Treat the directory as private fixture evidence. Delete it only after retaining
needed evidence; the runner deliberately preserves it. PostgreSQL shared-memory
creation may require command approval beyond file/network sandbox grants.

The proof covers fresh/repeated migration replay and owner isolation, domain shadow
replay preservation, real signup cookies and persisted sessions, invalid/expired/
revoked/logout and foreign-origin rejection, persistence across an app restart,
stable IDs, concurrent provisioning, injected database
failure, same-cookie recovery and legacy-email collision rejection.
Admin permissions, production deployment and live SES remain later checks; deletion has a separate proof below.
The optional `--browser` check requires the Playwright CLI skill wrapper (override
its path with `PWCLI` if needed), installed Chrome and local process/IPC permission.
It uses two isolated browser sessions and the actual forms, not mocked auth or
API-only login/reset. Evidence includes field validation, private account display,
username/email login, persistent/session cookie attributes and reload,
renewal of a near-expiry session in both Chrome and PostgreSQL, logout,
captured SMTP reset links, absence of their tokens from stored identifiers,
isolated expiry of one row, expired/reused link and submitted-token rejection,
old-password rejection, new-password login and all prior session revocation.
Database assertions and same-cookie profile failure/recovery supplement those
screen interactions. Console/network logs and desktop/mobile screenshots are
retained under `output/playwright/` in the fixture directory. Expected rejection
responses and unrelated MIDI diagnostics must be reported separately from
new-screen failures. Capture is not live SES evidence.

The approved prerelease conversion limitation remains: historical v0 journals keep
millisecond timestamps when upgraded; fresh v1 replay derives second precision from
directory names. This fresh checked-in v1 history needs no conversion. Preserve
existing rows if converting historical evidence later; do not assert byte equality
of fresh/upgraded timestamps. The inherited full dependency audit remains failed;
this candidate's prerelease approval does not waive those advisories.

## Private practice verification

Run `pnpm run test:auth -- --practice` for this slice. It reuses fixture setup,
creates one uniquely isolated PostgreSQL database and runs `scripts/practice-browser.py`
through the actual application's browser modules and compiled server functions.
It skips the completed foundation/migration and auth-screen investigations.
Evidence includes two-user reads/writes, strict forged-field rejection, all private
endpoints without valid sessions, provisioning failure/retry, note preservation,
replacement rollback and concurrent replacement, real rendered transport/save controls,
account switching/cache clearing and anonymous local playback/recording.
The fixture uses browser API signup to prepare accounts; the existing `--browser`
evidence owns the signup/login/reset screen matrix. Browser evidence does not
establish hardware MIDI timing, content/admin permissions, integration or acceptance.
The retained dependency audit has 44 vulnerabilities, including five critical;
this slice changes no dependency pins and grants no risk acceptance.

## Method/module write verification

Run `pnpm run test:auth -- --content` for the bounded method/module slice. This
creates one unique PostgreSQL database, runs the actual app and drives
`scripts/content-browser.py` through the Playwright CLI. It skips completed
foundation/screens investigations. Run `--practice` separately for the private
practice regression. The browser imports `scripts/content-browser-client.mjs`
through Vite to exercise actual compiled server functions, including the module
update operation without adding a module-edit UI.

The write inventory is `createMethodServerFn`, `updateMethodServerFn`,
`createModuleServerFn`, `updateModuleServerFn`, and `POST`/`PUT /api/modules`.
There is no method API write route; `/api/modules/$id` is read-only. All these
writes validate strict field lists, require `requireDomainUser`, derive creation
authors from its stable ID and preserve authors on update. Repository writes
explicitly select editable fields. Module updates receive the selected ID and
persist the explicit destination `methodId`. Original authors alone edit methods
and modules; creating/moving a module also requires destination-method ownership.
An Admin toggle, role field, bearer token or claimed author cannot override this.

Method updates lock the selected row before checking its author. Module updates
lock their selected row; module creation and explicit moves lock the destination
method. Each permission check and dependent write shares one domain transaction,
so concurrent moves/ownership changes cannot pass a stale authorization check.
Profile provisioning remains a separate recoverable boundary before that transaction.
The existing session observer validates `/api/session`; identity changes remount
method/module forms, clear drafts/errors and refresh public state. Module creation
refreshes its method's list. Server rejection remains authoritative when UI state
is stale, with a visible sign-in/permission retry explanation.

Evidence is retained in `content-assertions.json`, `content-commands.json`,
`application.log`, SQL assertion logs and `output/playwright/` under the printed
fixture directory. It covers two authors, owner edits/moves, destination ownership,
forged ownership/token/role fields, missing/expired/revoked/forged cookies, failed
profile provisioning and retry, concurrent ownership changes, public reads,
rendered create/edit controls, permission errors and account switching.

Method/module deletion is covered by the separate deletion slice below. Legacy user APIs may
still need coordinated cutover; server helpers use `requireDomainUser` through `withAuth`.
Beat creation/copy and existing-beat edits/moves are covered by the separate slices below.
The browser Admin toggle still grants no trusted method/module authority; admin
write exceptions remain unimplemented. Public browsing and
anonymous local practice stay available. Remaining ORM replacement, exact-candidate integration approval,
combined verification, human UX judgment and acceptance are separate obligations.
Dependency pins, 44 reported vulnerabilities, build warnings and the migration
precision limitation above are unchanged.

## Beat creation and copy verification

Run `pnpm run test:auth -- --beats` for actual server-function and `/api/beats` PUT
creation requests, rendered creation/copy controls and disposable two-user PostgreSQL.
Inspect the printed absolute directory's `beat-assertions.json`, `beat-commands.json`,
SQL logs, application log and `output/playwright/` browser console/network results.
Run `--content` and `--practice` separately for the integrated slices' regressions.

Creation inventory: `ModuleViewer` mounts the admin-owner-only, account-keyed new
`BeatEditor`, which calls `createBeatServerFn`; `/api/beats` PUT without an existing
ID is the equivalent API entry. `saveBeatServerFn` and PUT with an existing ID
use the ordinary-author editing boundary described below. `BeatViewer` exposes `CopyBeat` independently of the persisted
Admin toggle; `copyBeatServerFn` requires an explicit owned destination module.
No other application creation/copy callers were found in the source inventory.

Both new operations use `requireDomainUser`. Strict schemas reject author, role,
token and relational note claims. The repository locks the destination module row
before checking its author, and holds that lock through nested beat/note insertion.
Copy reads only public source content and projects musical fields into fresh IDs;
it preserves the description and existing increment-or-prefix naming convention.
It never reads/copies private progress or performances. Source content and history
remain intact. Auth profile provisioning retains its separate retry boundary.

The picker lists the signed-in user's modules, offers existing method/module
creation controls when none exist, and can refresh destinations after returning.
Account changes unmount creation drafts and copy selections through the existing
validated session observer. Anonymous public reading and local practice remain.
Ordinary-author deletion has a separate proof below. Designated Admin enforcement and
remaining coordinated migration work is deferred; this is not complete beat mutation
authorization. No existing database or volume is reset by these checks.

## Existing-beat editing verification

Run `pnpm run test:auth -- --edit-beats`, then the separate `--beats`, `--content`
and `--practice` regressions. The editing proof uses actual compiled
`saveBeatServerFn` requests, the existing-ID `/api/beats` PUT branch and rendered
`BeatViewer`/`BeatEditor` controls with two users in a uniquely disposable
PostgreSQL cluster. Retain the printed directory's `beat-edit-commands.json`,
`beat-edit-assertions.json`, SQL before/after logs, application logs and
`output/playwright/` screenshots, console and network output. Browser/import
failures fail the check; real request statuses establish denials.

The complete existing-edit inventory is `saveBeatServerFn`, the existing-ID PUT
branch, `BeatRepository.updateBeat` and `BeatEditor` called from `BeatViewer`.
`ModuleViewer` also calls `BeatEditor` for integrated creation. Shared strict
schemas accept only explicit content fields and reject browser author/user/role,
token and note-identity claims. `requireDomainUser` validates the live session
and provisions its profile before domain work. A domain transaction locks the
selected beat, requires its author and, on a move, locks and requires ownership
of the destination module. These locks, checks, content-note replacement and
beat update share one transaction. Same-module edits need the beat author;
they do not acquire new parent ownership. Authorship is never written on edits.
Saved progress/best tempo, performances and performance-owned notes are preserved,
including notes with both beat/performance relations. Public beat/module content
reads, copy sources and edit responses exclude performance-owned notes so they
cannot enter editable musical content or public responses. No historical regrading
or versioning is added.

The existing editor uses the validated browser session/profile observer already
used by creation/copy. Owners can edit with Admin mode off. Account changes reset
editing state and drafts; successful edits refresh the module through its existing
creation refresh callback, and anonymous controls link to the existing sign-in route.
The editor reports a failed save with sign-in/author/destination recovery guidance.
Move inputs remain available through the server function and API; the existing
rendered editor continues to edit within its current module.

This is ordinary-author enforcement only. The agreed designated-admin exception
is **not implemented**: non-owner admins cannot edit through these paths yet.
Trusted roles and restricted toggle visibility remain coordinated follow-ups. This slice does not complete beat
authorization, the approved plan, integration, human UX judgment or acceptance.
Dependency audit failures, build warnings and migration limitations documented
above remain unresolved and are not waived by this proof.

## Ordinary-author deletion verification

Run `pnpm run test:auth -- --delete-content`, then `--edit-beats`, `--beats`,
`--content` and `--practice` separately. Each uses uniquely disposable PostgreSQL,
two browser accounts and actual compiled server functions/API requests. Retain
`deletion-assertions.json`, `deletion-commands.json`, SQL logs, application logs and
`output/playwright/` under the printed absolute directory. Browser/import failures
fail the proof; only actual request statuses establish denials.

The three deletion server functions and DELETE `/api/modules` and `/api/beats/$id`
share `contentDeletion.ts` and strict ID-only contracts. They call `requireDomainUser`;
only the selected item's author may delete. No client role, token, ownership claim
or persisted Admin toggle grants permission. The Methods page, ModuleList and
BeatViewer use one native confirmation explaining descendants and all users'
associated history loss; cancellation sends no mutation. Identity-keyed method
selection and a generation check discard stale confirmation state. Success clears
practice/navigation caches and refreshes the content route.

The domain transaction takes SHARE ROW EXCLUSIVE locks on the content, history
and User tables before selecting descendants and checking ownership. This bounded,
coarse approach serializes deletion with all domain writers, including inserts and
moves; it can briefly block unrelated writes. Lock contention/deadlocks fail the
whole transaction for retry. Auth tables and migration history are never locked or
written. It removes descendant content, every user's associated progress and
performances, and notes owned by removed performances. A dual-linked note belonging
to surviving history is detached from deleted content and retained. User.currentModuleId
is cleared for removed modules; ModuleProgress.currentMethodId stores a Method ID,
so surviving rows pointing at a removed method are cleared. Parent/sibling progress
survives deletion of a child. Responses contain only success, never private history.

Designated-admin authorization, combined verification, integration, human UX
judgment and acceptance remain separate.

## Verify a saved Factory checkout

From a writable Factory runner, run
`pnpm run factory -- verify-auth /path/to/saved/checkout FULL_COMMIT`
with the full Git hash of a trusted, clean checkout. The runner needs Python 3,
PostgreSQL tools on PATH, Node, pnpm and a writable TMPDIR outside that checkout.
Keep the checkout read-only. Run this command on the runner that has permission
to install packages and start loopback servers.

Factory exports the commit, installs its frozen workspace, and uses the Chromium
build selected by its Playwright dependency. It downloads a missing browser into
the temporary directory. The runner supplies the test harness. The application
and migrations come from the saved commit. The command prints JSON with the
revision, package versions, profile identity, cookie and database expiry changes,
session count after sign-out and stale cookie response. Save stdout for proof.
The fixture uses its own loopback PostgreSQL cluster and removes the workspace
after success or failure.
