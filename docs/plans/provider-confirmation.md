# Protect recovery between inspection and confirmation

## Implemented for Create Issues

For every requested capture, compare the selected proposal with the authoritative
open report. Include its catalog and report revisions in both the inspection
fingerprint and the parent finish transaction. A child move, edit or edit followed
by restoration invalidates that inspection. A fresh inspection must still match
the request, wording, investigation source and pending approval. If the child's
store cannot join the transaction, keep the claim and report the missing proof.
Never recapture the proposal to discover whether it already exists.

## Proposed for remote operations

Keep the decision in `inspectEffect`. The existing `attempt-effects` record binds
the operation to the original claim and block. Require the evidence below before
returning a completed result. Without it, leave the attempt running and the claim
held, with no finish receipt. Make the missing proof visible to Fixer and retry
only read operations. Do this before `finishRecoveredAttempt` because Merge
completion itself counts as delivery and a completed Retro can start Cleanup
immediately. A guard only in route playback misses both paths.

| Block   | Minimum proof to admit recovery                                                                                                                                                                                                                                  | If proof is unavailable                                                                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Publish | Bind repository, PR number, source branch and head, base, title and App author to the original dispatch. For a current open PR, require a provider reservation that keeps this version valid through commit.                                                     | Hold. A creation receipt proves a past write only. Recheck the exact candidate and existing approvals at any later Merge.  |
| Merge   | Require an immutable merge receipt binding the repository, PR, reviewed head, target and merge revision to the original operation. Use it only for historical delivery. If current branch state is required, reserve that state through confirmation too.        | Hold. A closed PR or a movable branch alone cannot establish which candidate merged. Never submit another merge.           |
| Retro   | Prefer the already retained, validated completed review bound to this attempt. For a lost reply, require an immutable terminal turn with the original thread, turn, output digest and stable recommendation IDs. Pin the retained record revision in the finish. | Hold if the ephemeral turn is missing, mutable or ambiguous. Never rerun the review or file recommendations while waiting. |
| Cleanup | Require proof for every selected resource under the original execution and closure. A reversible thread archive needs an archive generation protected against unarchive or replacement through confirmation.                                                     | Hold the closure if any resource lacks proof. Never resume, rename, archive or delete a resource during inspection.        |

These are requirements on provider behavior. The simulated reads do not establish
that a live provider offers them. A final GET, a local copy of a remote version,
or an expiring lease that can lapse during commit leaves a race. For mutable
facts, require a provider guarantee that covers the commit, or keep the claim.
For historical facts, verify the immutable receipt against the saved operation
before pinning it. A local hash of a mutable response cannot supply immutability.

Keep the existing ownership, flow, Stop, Pause, playback and approval checks.
After a conflict, discard the observation and inspect again. Release any provider
reservation only after the transaction outcome is known. Test loss of the
reservation and restart before release as well as changed evidence. The matching
controls must still progress once with valid proof. A blanket hold fails them.
