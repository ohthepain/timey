# Choose where Factory runs Codex

Use Codex CLI app-server for ChatGPT and API-key execution. A connection identifies the operator, project, runner, authentication method and credential version. A header selection applies at admission. Keep that connection on the attempt and native conversation throughout queueing, retries and interruption.

1. Resolve credentials on the executing machine. Keep account metadata and Codex processes scoped to the connection. Require the selected account type before starting a turn. Give each method its own explicit paid connection check.
2. Pair the operator's computer with a single-use code and confirm the device fingerprint on both ends. Bind the identity to the operator, project and repository. Use signed outbound requests and revoke the device through the hosted browser.
3. Keep the queue on the server. Dispatch the approved revision to the paired runner, journal ordered events and reconcile the original lease after disconnection. Verify the contribution and retained evidence before accepting delivery.
4. Save each operator's Local or Remote selection per project and browser. Keep connection health visible independently of selection. Preserve the selected connection on failure and the previous selection when setup is cancelled.

Staging acceptance requires two operators, a real laptop and an isolated hosted environment for ChatGPT. Record trunk traces before the candidate. Compare warm metadata process counts, idle unpaired-browser requests, synchronous device trips before hosted dispatch and provider requests that block header rendering. Review pairing and header interactions with the operator before merge. See the [operator guide](../agents/factory-ui.md#choose-where-codex-runs) and [hosted runner setup](../deployment.md#pair-a-codex-runner).

## Design and rollout

Decision. Use Codex CLI for all Factory OpenAI execution on both machines. The following UI and rollout are proposed. Each operator can start OpenAI work on the server or a paired computer. Each machine supports ChatGPT sign-in and an OpenAI API key. The choice covers the Codex process, its tools and the working checkout. Both machines still send model requests to OpenAI.

Build the connection selector (PR A) and device pairing (PR B) independently from trunk. Local execution (PR C) needs both. The header (PR D) follows C. These letters identify proposed changes.

Use Codex CLI app-server for ChatGPT and API-key execution. A connection identifies the operator, project, runner, authentication method and credential version. A header selection applies at admission. Keep that connection on the attempt and native conversation throughout queueing, retries and interruption.

## Switch machines in the header

Place a horizontal **Local | Remote** toggle beside **OpenAI settings ▾**. Fill the selected segment green and expose its pressed state to keyboard and screen reader users. Green means selected. Show connection status separately. Keep the saved method visible beside the settings label.

- **Local** runs Codex, tools and the checkout on the operator's paired computer.
- **Remote** runs them on the hosted Factory server.

Switching applies immediately to new tasks using that machine's last saved method. Open setup first if the machine has no usable connection. Cancelling setup preserves the previous choice. Keep the choice per operator, project and device. Start hosted users on Remote using the [project preference](../agents/factory-ui.md#factory-credentials). Require setup for a login with no verified owner. Leave standalone Factory on its current host.

For an unpaired computer, open **Connect this machine**. Confirm the operator, project, device and checkout. Explain that Factory can run approved tasks there and return logs and changes to the server. A new browser must identify its device before offering a previous machine as local. If an active connection fails, keep it selected, explain the problem and block affected starts. Never switch machines or billing automatically.

## Manage access in OpenAI settings

Name the target machine in the panel. Offer **ChatGPT** and **API key** as radio choices. **Save settings** sets the method for new work on that machine. **Cancel** discards the draft method. Signing in or testing does not change the saved method. Keep project defaults for unattended work under **AI providers → OpenAI**.

### ChatGPT

No API key is required for ChatGPT sign-in. Signing into Factory identifies the operator. Connecting Codex separately determines which OpenAI account pays for work.

| Where Codex runs | How the operator connects without a key                                                                                                                                                                                     | API key alternative         |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Paired computer  | Pair once, then choose **Local → OpenAI settings → ChatGPT → Sign in with ChatGPT**. Complete sign-in in the paired computer’s browser.                                                                                     | Project key on the computer |
| Hosted server    | Choose **Remote → OpenAI settings → ChatGPT → Sign in with ChatGPT**. Choose **Sign in on OpenAI’s device page** and enter the one-time code on OpenAI’s page. Requires operator isolation and permission for device login. | Project key on the server   |

After either flow, verify the masked account and choose **Save settings** for new work. If the shared server cannot isolate logins, explain how to use a paired computer or a server key. For standalone Factory, run `codex login` as the user running Factory, choose ChatGPT, and turn off **Use project API key when available** if a configured key would take precedence. See the [standalone setup](../agents/factory-ui.md#factory-credentials).

Read the selected runner's Codex account first. Show **Signed in** and a masked identity for the current operator, or **Sign in with ChatGPT** if needed. Offer **Sign in again** for an expired session. Do not overwrite an unrelated local login.

Local sign-in opens the Codex browser flow on the paired computer. For Remote, start [Codex device sign-in](https://developers.openai.com/codex/app-server) with `chatgptDeviceCode`. Show the verification link and one-time code only to the requesting operator. Allow cancellation and retry on expiry. Match the completion event to the pending login and verify the resulting account. Keep tokens on the runner. If policy disables device login, explain why and leave the method unavailable. Never collect a password.

### API key

Show `FACTORY_OPENAI_API_KEY` and **Found** or **Missing** from the selected runner's effective project environment. Treat blank and placeholder values as missing. Report **Unknown** if the runner is offline. Presence does not prove validity.

Keep [server key management](../deployment.md#hosted-factory) in AWS Systems Manager Parameter Store as a SecureString. The UI cannot reveal, paste, replace or rotate keys. Show where to configure a missing key. Locally use the project's ignored `.env`. After a remote key rotation, [replace the ECS task](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/secrets-envvar-ssm-paramstore.html) to load the new value. The indicator describes the running task.

### Test each method independently

Provide **Test ChatGPT** and **Test API key**. Disable each until its credential is available. Each button tests its own method even when the other radio is selected. Explain before the click that a short request consumes ChatGPT allowance or API credits. Never test automatically.

Reuse the existing key check's read-only approach. Run an isolated Codex turn with a fixed prompt, no project data, no tools and no issue conversation. Require a successful response through the requested account type. Show progress, then a timestamped result or a sanitized error next to that button. Scope results to the runner, method and credential version. Discard stale results after switching, reconnecting or rotating credentials.

## Use one Codex app-server integration for both sign-in methods

Factory already starts the Codex CLI in app-server mode. Its [authentication adapter](../../scripts/factory-ui/codex-authentication.mjs) can use a saved login or inject a project key into an ephemeral session. Keep that path for tools, approvals, interruption and native threads. Use the same adapter on both machines. Factory selects the runner and authorizes work. The runner starts Codex locally and passes it the selected authentication method. Codex manages model calls and tool execution. A direct Responses API integration would need separate agent behavior.

This choice requires a compatible Codex installation even for API keys. Check the installed version and required protocol capabilities before enabling a runner. Test upgrades against both sign-in methods. If a check fails, show the required upgrade on the affected machine.

- For ChatGPT, verify the account type with `account/read`. A CLI login can itself use a key. Reject a mismatch. On a headless server, offer [device sign-in](https://developers.openai.com/codex/auth) where workspace policy permits. Run it in an isolated operator and project environment with a private Codex home. Keep hosted ChatGPT disabled until filesystem and process isolation prevent other operators' tools from reading that login. Never share a personal server session.
- For API billing, resolve `FACTORY_OPENAI_API_KEY` on the selected runner using the [project credential rules](../adr/0026-scope-factory-credentials-to-the-project.md). Use [app-server key login](https://developers.openai.com/codex/app-server) over private stdio. Keep keys out of browser fields, pairing messages, tool environments, logs and issue records. A missing key blocks this choice.
- Discover models and quota on the selected connection. Apply project policy to every launch. Share pauses across users of the same allowance. Show ChatGPT allowance as unavailable for keys. Label a paid test turn separately from a metadata check.

Keep the existing project setting as a default for unattended work. The header never writes it. Separate processes and account caches by project, runner, credential identity and method. Recheck identity before each turn. Drain stale sessions after rotation. Switching a preference requires no Factory restart.

## Run local work without moving the queue

The hosted Factory keeps issue state, claims, approvals and delivery authority. The local Factory runner needs an installed Codex CLI and access to the matching repository. It opens an outbound authenticated HTTPS connection. Keep Codex stdio private.

1. The signed-in operator requests a short-lived, single-use pairing code. The local runner generates a device key and redeems the code. Confirm the matching device fingerprint on both ends. Bind the public key to the operator, project and approved repository. Provide **Disconnect** to revoke access.
2. Give the runner a dedicated authenticated endpoint through the hosted listener. Verify device proof, expiry, replay protection and current operator access on every request. Keep browser OIDC checks intact. Limit device access to its assignments. Never accept arbitrary shell commands or server-supplied filesystem paths.
3. At launch, validate the requested connection against the operator and project. Save operator, runner, method, opaque credential reference, base commit and attempt ID with the claim. The runner checks out that commit in an isolated worktree. Refuse a missing revision, incompatible runner or unavailable required tool before starting Codex.
4. Stream ordered events, approvals and interruption acknowledgements through Factory. Return evidence and a commit through a dedicated contribution branch. Verify the commit and evidence before accepting delivery. Keep deployment credentials on the server.
5. On disconnect, mark the attempt unreachable. Stop admitting turns locally when its lease expires. Reconcile the original attempt and replay missed events by sequence on reconnect. Preserve partial output and confirmed terminal status. Block duplicate dispatch until the original outcome is known. Reject late writes from a superseded lease.

## Keep existing work attached to its owner

The header applies to new OpenAI chats and new runs without a saved connection. Show the actual connection beside each running or queued item. A queued attempt, retry or native conversation keeps its saved connection even after the operator flips the toggle. Another operator cannot spend the original operator's personal allowance.

For example, if an issue already has a server thread and the header says **Local**, show **Continue on Remote · API key** before sending. If the owner cannot reconnect, leave the issue paused. Moving a thread to a different machine would require an explicit handoff decision under [ADR 0007](../adr/0007-codex-owns-issue-conversations.md) and [ADR 0025](../adr/0025-integrate-native-coding-agents.md). Exclude migration from this release. Keep the shared queue coordinator on the server.

## Show plan allowance, credits and API spending separately

The same allowance controls apply on either machine. New configurations warn at 10% and pause at 5%. Existing thresholds are preserved. The authentication method determines billing.

- **ChatGPT** shows remaining percentage and reset time for each reported allowance window, including five-hour and weekly limits where available. Show optional extra usage credits separately if reported. Distinguish zero from unknown and link to ChatGPT usage settings. Keep paid resets separate.
- **API key** shows connection status, estimated API spending and a link to [API billing](https://platform.openai.com/settings/organization/billing/overview). API spending counts toward the API organization’s monthly limit. Keep temporary request and token rate limits separate from spending. Never infer remaining dollars from rate limits or local estimates.
- **When included usage runs low** defaults to pausing at a configurable 5% remaining in any applicable window. Resume only after checking the relevant windows again. Offer an explicit **Continue with available credits** choice for eligible accounts. Explain that this lets Factory keep running and OpenAI may use existing credits automatically. Never buy credits, change automatic reload, consume a saved reset on the user's behalf or silently switch to an API key.
- Recheck before dispatch and during concurrent work. Share pauses across the same account. Show stale or unavailable readings explicitly. A polling interval and in-flight requests mean the pause threshold cannot guarantee zero credit consumption. See [OpenAI’s credit rules](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-plus-and-pro-plans).

## Track tokens and cost per issue

The local **Pulse → Codex by issue** implementation counts turns, input, cached input, output and reasoning output. It estimates supported API-key turns and retains issue totals beyond the 120-turn history until diagnostics reset. Older retained turns can supply tokens even when their billing method is unknown.

Pulse shows two USD estimates per group with the number of priced turns out of eligible turns for each. Group by issue, project or night run.

| Column              | Meaning                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Estimated API spend | Sum the estimated charges for identified API-key turns only. A confirmed ChatGPT-only issue incurs no API spend. Flag missing billing data or prices.                         |
| API-equivalent cost | Apply the same rates to all supported turns, including ChatGPT. This comparison is independent of the subscription fee and any extra credits used. Never add it to API spend. |

Use the model and [API prices](https://developers.openai.com/api/docs/pricing) applicable at execution time. Record the rate version, tier and assumptions. Multiply uncached input, cached input and output by their respective rates and divide by one million for per-million prices. Subtract cached input from total input first. Reasoning is already included in output. Flag incomplete estimates and exclude unknown prices from subtotals. Keep historic estimates stable when rates change.

Roll up the same turn records by project and night run. Preserve issue, attempt, model, runner and billing method without recording credentials. Count actual retries and interrupted turns with reported usage. Deduplicate replayed events from paired machines and keep unattributed work separate. Indicate local-only coverage until shared reporting is available.

## Delivery checks

Paths below are relative to `scripts/factory-ui/` unless stated otherwise. Each change includes its corresponding checks under `scripts/`. The performance limits below are proposed budgets. Record the trunk baseline first on the same staging fixture. Require operator review before merging changes to setup or interaction in B and D.

Use two operators, a real laptop and an isolated hosted environment for ChatGPT during staging acceptance. See the [operator guide](../agents/factory-ui.md#choose-where-codex-runs) and [hosted runner setup](../deployment.md#pair-a-codex-runner).

### PR A. Select a credential for each session

- [ ] Start from trunk. Update `codex-authentication.mjs`, `codex-account.mjs`, `codex.mjs`, `discussion-codex.mjs` and `provider-runtime.mjs`.
- [ ] Test simultaneous profiles, missing keys, mismatched logins, credential isolation and independent quota pauses.
- [ ] On staging, check both account types and run an authorized read-only turn with each. Confirm no shared login changes.
- [ ] Trace warm metadata requests. Fail on any extra Codex process per unchanged connection.

### PR B. Pair and revoke a computer

- [ ] Start from trunk. Add device routes and runner client alongside `hosted-access.mjs`. Update the hosted listener, provider settings and [deployment guide](../deployment.md).
- [ ] Test expired codes, replay, wrong projects, removed operators and revocation.
- [ ] Pair a real laptop with staging. Revoke it and verify its next request fails. Obtain operator review.
- [ ] Inspect browser network traces. Fail on any additional idle polling request from an unpaired browser.

### PR C. Execute a claimed attempt locally

- [ ] After A and B, update `flow-executor.mjs`, `shared-issue-claims.mjs`, the device client and the Codex launch paths.
- [ ] Test duplicate delivery, stale leases, missing revisions, cancellation and terminal event replay.
- [ ] Run both local methods against a disposable issue. Disconnect mid-turn, reconnect and verify one attempt, one contribution and complete evidence.
- [ ] Compare server launch traces through first dispatch. Fail on any new synchronous device round trip for server work.

### PR D. Select the connection from the header

- [ ] After C, update `flow.html`, `factory-header.css`, `provider-settings-ui.js`, chat and run controls, and the [Factory guide](../agents/factory-ui.md).
- [ ] Test keyboard selection, narrow screens, offline starts and existing thread labels. Verify missing and invalid keys, expired login, device cancellation and separate tests without saving. Check that no secret appears in responses or logs.
- [ ] Exercise all four choices with two operators. Check the actual host and account type, then flip the toggle during a run. Verify the run and the other operator stay unchanged. Obtain operator review.
- [ ] Compare header network traces on load. Fail if rendering waits for any new provider request.

### Usage and cost acceptance checks

Automated coverage in `scripts/codex-usage.check.mjs` exercises both sign-in prompts with simulated accounts, standalone settings, a replayed paired terminal report, and all three views through the hosted HTTP handler. Live staging acceptance remains separate.

- [ ] Exercise both methods on both machines, including denied device login, shared-host restrictions, cancellation and expired credentials. Verify no implicit change of payer.
- [ ] Test the proposed pause threshold, concurrent turns, unknown credit balance, credit opt-in and reset recovery. Confirm that Factory initiates no purchase.
- [ ] Compare the same token report under both methods. The API-equivalent cost must match. Only the key contributes to API spend. Verify mixed issues, partial coverage, cached input, reasoning, missing prices and rate changes.
- [ ] Reconcile issue, project and night-run totals through retries, restart, history pruning, runner reconnection and duplicate delivery. Verify the scope of reset and the local-only label.
