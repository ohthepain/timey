import { isDeepStrictEqual } from 'node:util';
import { deliveryConnection } from './delivery-connection.mjs';
import { blockDefinitionId, latestCurrentAttempt } from './flow-block-data.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { observeUpdate } from './flow-merge.mjs';
import { mergedIdentity } from './flow-merge-identity.mjs';
import { recoverDisconnectedMerge } from './flow-merge-recovery.mjs';
import { recoveryHeld } from './shared-delivery-recovery.mjs';
import { sameOwner, inputDigest } from './stores/coordination.mjs';
import { requireThat } from './common.mjs';

async function permitted(flows, boss, owner, write) {
  const stores = flows.service.projectStores;
  const { issueId, attemptId } = owner;
  const claim = await stores.coordination.get('claims/' + issueId);
  if (!sameOwner(claim?.value, owner)) return false;
  const { value } = await boss.store.get(boss.key);
  if (!value.owner) return false;
  return [
    !recoveryHeld(flows, issueId),
    owner.runnerId === stores.runnerId,
    !claim.value.stopRequested,
    !(await stores.commands(owner)).length,
    value.owner.attempt === attemptId,
    value.owner.runner === stores.runnerId,
    value.owner.claim === inputDigest(owner.token),
    isDeepStrictEqual(value.writes[attemptId], write),
  ].every(Boolean);
}

async function observeLanding(provider, flow, write) {
  const pr = await lookupFlowPR(provider, flow.workspace.branch, write.pr);
  if (!pr?.merged_at)
    throw Object.assign(
      Error(
        'GitHub has not confirmed the interrupted merge of PR #' +
          write.pr +
          '. Inspect the original PR before continuing.'
      ),
      { transient: true }
    );
  const { merge_commit_sha: revision, html_url: url, number, merged_at: mergedAt } = pr;
  const { head, branch, target } = write;
  requireThat(
    [pr.merged, pr.state === 'closed', url === write.url, pr.head.sha === head, pr.base.ref === branch, revision].every(
      Boolean
    ),
    'The interrupted PR changed. Inspect the original merge.'
  );
  const merge = await mergedIdentity(provider, revision);
  requireThat(
    isDeepStrictEqual(merge.parents, [target, head]),
    'The interrupted merge has different parents. Check the approved target and head.'
  );
  return { pr: { number, head, branch, url, revision, mergedAt } };
}

async function continueUpdate(flows, boss, owner, provider, write, block) {
  const { issueId, attemptId } = owner;
  const stores = flows.service.projectStores;
  const confirmed = await boss.recover(attemptId, async (pending) => {
    requireThat(isDeepStrictEqual(write, pending), 'The interrupted update changed.');
    const result = await observeUpdate(provider, write);
    requireThat(await permitted(flows, boss, owner, write), 'The interrupted update lost ownership or was stopped.');
    return result;
  });
  if (!confirmed || recoveryHeld(flows, issueId)) return;
  await stores.recoverAttempt({
    issueId,
    attemptId,
    runnerId: owner.runnerId,
    ownerToken: owner.token,
    operationId: 'merge-update-' + attemptId,
    confirmed: true,
    reason: 'GitHub confirmed the interrupted ' + write.operation + '. Recheck Merge from the saved candidate.',
  });
  await stores.refresh({ issueIds: [issueId] });
  await continueAutomaticMerge(flows, issueId, block, attemptId);
}
function automaticPolicy(definition) {
  return definition?.mergeWorkflow?.policy;
}

function currentAttemptId(block) {
  return block && latestCurrentAttempt(block)?.id;
}

async function continueAutomaticMerge(flows, issueId, block, attemptId) {
  const issue = flows.selected(issueId);
  const { entries: catalog } = flows.catalog.read();
  const flow = flows.read(issue, catalog);
  const current = flow.blocks.find((b) => b.id === block.id);
  if (currentAttemptId(current) !== attemptId) return;
  const definition = catalog.find((d) => d.id === blockDefinitionId(current));
  if ([automaticPolicy(definition) !== 'automatic', recoveryHeld(flows, issueId)].some(Boolean)) return;
  await flows.startSharedRecovery(issue, flow, catalog, {
    action: 'continue',
    issueId,
    blockId: block.id,
    revision: flow.revision,
  });
}

async function queueOwner(stores, issue) {
  return (await stores.coordination.get('claims/' + issue))?.value;
}

export async function recoverQueueWrite(flows, boss, entry, write, provider) {
  const stores = flows.service.projectStores;
  const owner = await queueOwner(stores, entry.issue);
  if (owner?.attemptId !== entry.attempt) return false;
  if (!(await permitted(flows, boss, owner, write))) return true;
  await recoverOwnedWrite(flows, boss, entry, write, provider, owner);
  return true;
}
async function recoverOwnedWrite(flows, boss, entry, write, provider, owner) {
  const { flow, location } = await flows.service.projectStores.readIssue(entry.issue);
  const block = interruptedBlock(flow, location, entry);
  if (!block) return;
  flows.service.ownServer();
  if (write.operation) await continueUpdate(flows, boss, owner, provider, write, block);
  else {
    const environment = await deliveryConnection({}).read('Confirm interrupted Merge', () =>
      observeLanding(provider, flow, write)
    );
    if (await permitted(flows, boss, owner, write)) await recoverDisconnectedMerge(flows, flow, owner, environment);
  }
}

function interruptedBlock(flow, location, entry) {
  const block = flow.blocks.find((b) => b.kind === 'merge' && latestCurrentAttempt(b)?.id === entry.attempt);
  const attempt = block?.attempts.at(-1);
  if ([location !== 'open', !['running', 'uncertain'].includes(attempt?.status), attempt?.stopRequested].some(Boolean))
    return;
  return block;
}
