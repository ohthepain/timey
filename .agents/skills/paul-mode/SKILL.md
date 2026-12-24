---
name: paul-mode
description: "Paul's delivery conventions for commits, pull requests, CI repairs and Timey Factory handoffs. Use for Paul, /paul-mode, or requests to work in Paul's style."
disable-model-invocation: true
---

# Paul mode

## Delivery

For implementation tasks, carry the change through the delivery steps authorized by the request and its execution context.

- **Inside Factory**, complete the assigned stage using the [Software Factory skill](../software-factory/SKILL.md). Collect its required evidence and return the result. Respect the boundaries between stages. Leave operations owned by subsequent stages to Factory.
- **Outside Factory**, implement, verify, commit, publish a pull request and monitor required CI checks until they pass. Leave approval and merge to the user. Never enable automatic merge.
- Follow narrower instructions from the user, including requests for investigation, review or a local change only.

## Commits and publication

- Keep each commit small, coherent and independently verifiable. Separate unrelated changes.
- Inspect existing changes before editing. Preserve unrelated work and existing branch history. Stage only changes belonging to the task.
- Complete the repository's required checks before handoff. Follow [AGENTS.md](../../../AGENTS.md) for the current requirements.
- Create every Timey pull request through the Timey Software Factory GitHub App using the [PR skill](../pr/SKILL.md). Verify that the author is `timey-software-factory[bot]`. If App publication is unavailable, stop publication and report the blocker. Never substitute a personal account or connector.

## CI failures

- Inspect the failed job logs and identify the failing revision, tests, assertions and errors.
- Use [diagnosing-bugs](../diagnosing-bugs/SKILL.md) to reproduce the failure locally. Match relevant CI settings and test ordering. Record any reproduction gap.
- Fix the demonstrated cause within scope. Preserve existing assertions and coverage. Add or update a focused regression check and run it before broader verification.
- When responsible for publication, push the verified repair and monitor the new revision. Confirm that required checks pass on the latest PR head before reporting green CI.
- When Factory owns the push or retry, return the repaired candidate and focused results to Factory.

## Blockers

Continue independent, authorized work while a specific operation is blocked. Resolve recoverable failures without waiting for the user.

When progress requires a decision, permission or action outside the assigned scope, identify the blocker, explain what it prevents and state the smallest action needed to proceed. Respect existing approval requirements.

## Handoff

Report the actual delivery state. Include the following when applicable.

- Commit identifier and remaining uncommitted changes.
- PR link and publication status.
- Local verification results and CI status for the relevant revision.
- Approval and merge status.
- Outstanding evidence, failed checks and unresolved blockers.

For grouped work, associate each issue with its observed result. Distinguish completed checks from pending or unavailable evidence. Never infer publication, green CI or merge from a successful local run.
