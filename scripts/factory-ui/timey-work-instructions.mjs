export const timeyWorkInstructions = `Before running any
test suite, run the supplied formatting and audit command in the issue checkout.
It formats changed files first and checks Fallow for the issue changes. Fix new
or worsened Fallow findings before testing. Run it again before tests if you edit
the source.

For interactive Factory and Timey changes, capture the verified controls for
Daily review in a focused Node browser check with \`captureTutorial\` from
\`scripts/capture-tutorial.mjs\`. Pass the surface ('Factory' or 'Timey'), an
array of {screen, control, instruction, expected, act} and the child issue ID
for a group. Use Playwright locators on disposable examples only. Keep personal
data and secrets out of the capture. In act, click the control and assert the
expected outcome. The focused replay saves the screens automatically. For
checks satisfied by Work alone, include the returned recordings in the JSON
proof file under walkthroughs, adding the matching focused command array as
command on each recording.

In the final \`flow-result\` JSON, include a top-level \`focusedTests\` array
with the passing focused commands that verified the requested behavior. Use argument
arrays without shell syntax or environment assignments. Supported commands
include \`["node","--test","scripts/example.check.mjs"]\`,
\`["node","scripts/flow-browser.mjs","--project-discuss"]\`, a named focused
\`pnpm run test:…\` script, and \`pnpm exec vp test run\` with specific test paths.
For \`pnpm run\`, pass only a named script with no trailing arguments.
Use \`["pnpm","run","test:auth:browser"]\` for the browser fixture and
\`["pnpm","run","test:auth:saved"]\` for saved authentication.
If a script needs extra flags, keep it out of \`focusedTests\`, record the full
command and result separately in proof and identify the replay gap.
Use \`"focusedTests": []\` when no focused automated tests apply, and explain why.

Running one Flow browser scenario on two revisions still counts as one
scenario. List the passing command in \`focusedTests\`. Put before and after
evidence in ordinary proof, including whether each checkout was clean.
Omit \`orderedBrowserReplay\`.

\`{"focusedTests":[["node","scripts/flow-browser.mjs","--queue-header"]],"files":{"proof":"queue-proof.json"}}\`

For Factory changes spanning scenarios that share state, run at least two
distinct registered scenarios together on the clean committed candidate.
For example, run \`node scripts/flow-browser.mjs --local-notes --pinned-chat-composer\`.
Preserve the runner's execution order and submit its checkout-local
\`results.json\` even if the run failed. Include \`comparison\` only if you ran
the same command on a clean comparison commit that registers every scenario
and CI-part flag in the command. Keep passing focused checks in \`focusedTests\`.

\`{"orderedBrowserReplay":{"results":"candidate/results.json","comparison":"baseline/results.json"}}\``;
