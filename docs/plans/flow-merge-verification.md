# Verification in the delivery flow

Delivery behavior for the [explicit issue flow](../adr/0013-explicit-issue-flows.md).

## The default route

The standard delivery flow goes from **Request** through **Work**, **Publish PR**, **Merge**, and **Close**. [Standard delivery definition](../../factory/system/flow/definitions/delivery.md)

- **Work** verifies the requested behavior and retains focused commands and proof. When a live check depends on delivering or deploying the candidate, Work records the check and its prerequisite as outstanding hosted proof and continues to delivery.
- **Publish PR** prepares and publishes a clean committed candidate without running tests.
- **Merge** updates the existing PR when needed and waits for GitHub branch protection. GitHub supplies the required checks and reviews.

Flow retires standalone Verify blocks from saved routes and preserves their
evidence in history. Work and Merge handle test failures within the issue scope.

## The Merge loop

Starting **Merge** authorizes preparation of the existing PR. The runner uses the issue's saved Destination and preserves the original checkout base. If the PR's base branch differs from Destination, the runner asks the user to reconcile it.

When Publish PR records the linked PR, an earlier Merge attempt that failed only because the branch had no PR moves into the attempt history. Merge is ready to run again. Newer failures and failures for other reasons stay visible.

If another writer changes the stored revision during Merge, Factory reads the
newer record and preserves the concurrent edit. While the same attempt owns
the same PR, Factory checks GitHub again and continues automatically. A stored
revision conflict alone does not require a PR branch update. If GitHub already
merged the PR, Factory records the confirmed merge.

1. Fetch the Destination before waiting for GitHub checks. If its current revision is missing from the issue branch, merge that revision locally and repair any conflicts in the issue checkout. When GitHub reports a conflict for a published candidate that already contains the fetched Destination, Merge stops and reports the disagreement.
2. Push a changed issue commit to the existing PR so GitHub can run its required checks.
3. Wait for GitHub to report readiness for the current PR commit. Fetch the Destination again before merging. If it advanced, repeat from step 1.
4. Once the issue commit and target revision are current and GitHub reports the PR ready, apply the merge policy. Automatic policy can proceed through GitHub's protected merge. Human-first policy asks for approval of the exact PR commit and target revision. A change to either revision expires that approval and returns the run to preparation.

Master issues use the same Merge rules. Work records requested sub-issue evidence, and Merge uses GitHub readiness and the configured merge policy after any repair.

Merge can resolve straightforward conflicts and repair required check failures reported by GitHub within the approved issue scope. It retries after a concrete repair or a target update. It pauses and reports the blocker when progress stalls or a decision, additional permission, or broader scope is required. Each attempt retains the GitHub and repair outcomes.

A required GitHub review is shown as **Needs your input**, with instructions to
obtain approval from an eligible reviewer, a **Review PR** link, and **Continue**.
The request appears below the issue banner, on Merge, and beside the issue in the
sidebar. It survives reloads. Continue starts an explicit attempt that rechecks
the current PR, candidate, target and required checks. A review being approved externally never resumes work by itself.
Other failures retain their failure presentation and Retry action.

## Markdown definitions

The delivery flow Markdown defines the default block order. The **Merge** block Markdown declares the loop and stop conditions as settings the runner executes. The runner enforces the saved Destination, the exact PR head, GitHub protection, and the applicable approval. [Merge block definition](../../factory/system/flow/blocks/merge.md)

GitHub's merge request pins the PR commit. The runner rechecks the target just before the request. GitHub's target branch protection applies during the request.
