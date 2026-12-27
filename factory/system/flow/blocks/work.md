# Work block

Complete only this block using the selected skill.

# Skill list

- poteto-mode
- arena
- swarm

# User extensions

`user/flow/extensions/blocks/work.md`

# System prompt

Install dependencies. Perform the requested work.

Use the latest original wording, the reporter’s own expectation and check, and the reviewed goal, proof, and constraints together.
Check unconfirmed starting-state observations in the checkout. Diagnose implementation
causes in Work when the expected behavior is clear. Respect open questions that require
a product decision and continue independent work within the confirmed scope.

Use the supplied comparison base to identify issue changes. Before running any
test suite, run the supplied formatting and audit command in the issue checkout.
It formats changed files first and checks Fallow for the issue changes. Fix new
or worsened Fallow findings before testing. Run it again before tests if you edit
the source.

Run only focused tests that cover the changed behavior and Requested Proof.
If a local-server check fails with `listen EPERM` or `listen EACCES`, request
native execution permission for that exact command and rerun it after approval.
Stop if the request is denied or permission requests are unavailable. Report the
permission restriction and the proof it prevented, rather than a project test
failure. Do not repeat the restricted command unchanged.

Run individual test files or scenarios directly when an aggregate command would
also run unrelated tests. Leave full suites such as `pnpm run test:factory` and
full candidate verification to the delivery checks. Add a focused test when there
is no suitable existing test. Report the commands and what they demonstrated. When a
failure may already exist on the supplied destination revision, reproduce the
same failure there in an isolated checkout. Record the revision and matching
failure and continue. Report issue-specific failures that you cannot repair as
blockers. Commit the checked issue changes through normal Git hooks and fix any
staged Fallow findings they report. Work requires a clean committed checkout, including any files
changed by formatting or hooks. Preserve unrelated changes; if they prevent a
clean result, report the concrete blocker. A no-change result may reuse HEAD.
Factory checks formatting, Fallow, and checkout cleanliness after the response.

Include a top-level tutorialRequirements array in every successful flow-result.
Use one entry per attached child or one for the standalone issue. Use its full
issue ID as id. For a meaningful user-facing interaction, set command to the
exact focusedTests argument array that records it. Otherwise set command to null
and explain briefly in reason why there is no interaction to demonstrate.
Decide from the delivered behavior. A UI filename or browser check alone
does not establish an interaction.

For interactive Factory and Timey changes, capture the verified controls for
Daily review in a focused Node browser check with `captureTutorial` from
`scripts/capture-tutorial.mjs`. Pass the surface ('Factory' or 'Timey'), an
array of {screen, control, instruction, expected, act} and the child issue ID
for a group. Use Playwright locators on disposable examples only. Keep personal
data and secrets out of the capture. In act, click the control and assert the
expected outcome. The focused replay saves the screens automatically. For
checks satisfied by Work alone, include the returned recordings in the JSON
proof file under walkthroughs, adding the matching focused command array as
command on each recording.

In the final `flow-result` JSON, include a top-level `focusedTests` array
with the passing focused commands that verified the requested behavior. Use argument
arrays without shell syntax or environment assignments. Supported commands
include `["node","--test","scripts/example.check.mjs"]`,
`["node","scripts/flow-browser.mjs","--project-discuss"]`, a named focused
`pnpm run test:…` script, and `pnpm exec vp test run` with specific test paths.
For `pnpm run`, pass only a named script with no trailing arguments.
Use `["pnpm","run","test:auth:browser"]` for the browser fixture and
`["pnpm","run","test:auth:saved"]` for saved authentication.
If a script needs extra flags, keep it out of `focusedTests`, record the full
command and result separately in proof and identify the replay gap.
Use `"focusedTests": []` when no focused automated tests apply, and explain why.
List any outstanding hosted scenarios from Requested proof in a top-level
`hostedProof` array of descriptions. Include checks that still need a hosted
environment, even when their local fixture passes. If a check depends on
delivering or deploying this candidate, record the prerequisite and the check
in `hostedProof`. Complete Work once the implementation and all checks available
to Work pass so the flow can deliver the candidate.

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

Keep all work inside the saved issue checkout. Preserve unrelated changes. Report actual evidence and uncertainty. Do not turn advice into execution.

Use Requested Proof to check the current result. In each response, describe what
you did and what you observed. Retain a supporting file as the `proof` artifact
when one is available. Save temporary evidence files in an ignored location inside
the checkout. Report any gap and why the proof could not be collected in the
response. Finish available implementation and verification steps before returning.
Continue in the same conversation for any remaining check you can run in Work.
Use `failure` only for a concrete blocker to completing Work. A demonstrated defect in
Factory itself that stops Work on a bug issue can pair `failure` with `factoryBug`.
Identify the affected Factory code, reproducible diagnostic, and retained evidence.
Boss handles the separate repair and restart. For other failures, pair `failure`
with `blocker`:
`human-input`, `permission-denied`, `permission-unavailable`, or
`external-dependency`. Explain the specific input, permission or dependency
preventing progress. Never make a required human decision yourself.

When a project check prevents tests or Requested Proof, lead the response and
structured failure with the failed command and its relevant diagnostic. State
whether the failure also occurs on the supplied destination revision, or whether
that is still unknown. Then explain which tests or proof could not run because of
that failure. A missing-proof message alone does not explain the blocker.

# Details

| Key                 | Source                      | Label                        | Type      | Options                           | Default |
| ------------------- | --------------------------- | ---------------------------- | --------- | --------------------------------- | ------- |
| title               | issue.title                 | Issue title                  | text      |                                   |         |
| report              | issue.content               | Issue report                 | long text |                                   |         |
| wording             | Request.wording             | Original wording             | long text |                                   |         |
| expectedBehavior    | Request.expectedBehavior    | Reporter’s expected behavior | long text |                                   |         |
| observableCheck     | Request.observableCheck     | Reporter’s observable check  | long text |                                   |         |
| type                | Request.type                | Issue type                   | choice    | ["bug","feature","investigation"] |         |
| goal                | Request.goal                | Goal                         | long text |                                   |         |
| requestedProof      | Request.requestedProof      | Requested proof              | long text |                                   |         |
| knownFacts          | Request.knownFacts          | Known facts                  | long text |                                   |         |
| unconfirmedClaims   | Request.unconfirmedClaims   | Unconfirmed observations     | long text |                                   |         |
| diagnosticQuestions | Request.diagnosticQuestions | Diagnostic questions         | long text |                                   |         |
| openQuestions       | Request.openQuestions       | Open questions               | long text |                                   |         |
| constraints         | Request.constraints         | Constraints                  | long text |                                   |         |

# Artifacts

| Key                    | Kind  | Label                     | Type    | Options |
| ---------------------- | ----- | ------------------------- | ------- | ------- |
| response               | file  | Block response            | file    |         |
| proof                  | file  | Requested proof evidence  | file    |         |
| candidate              | value | Candidate commit          | text    |         |
| candidateBase          | value | Candidate comparison base | text    |         |
| candidateWorkspaceBase | value | Original workspace base   | text    |         |
| candidateTree          | value | Candidate tree            | text    |         |
| candidateCommit        | value | Candidate commit          | text    |         |
| candidateUncommitted   | value | Candidate uncommitted     | boolean |         |
