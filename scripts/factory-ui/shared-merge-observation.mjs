import { deliveryConnection } from './delivery-connection.mjs';
import { isDeepStrictEqual } from 'node:util';
import { saveSharedObservation } from './boss-delivery.mjs';
import { lookupFlowPR } from './flow-delivery.mjs';
import { deliveryManifest, sharedReceipt } from './shared-delivery.mjs';
import { redactValue } from './activity.mjs';
import { requireThat } from './common.mjs';

function verifyIntent(group, scope, provider) {
  const { mergeIntent: intent, pr, repository, branch } = group;
  requireThat(
    intent.sharedDelivery && intent.tree,
    'The original write lacks a verified selection and tree. Inspect the shared PR before proceeding.'
  );
  requireThat(
    [
      repository === scope.repository,
      repository === provider.config.repository.toLowerCase(),
      branch === scope.branch,
      branch === intent.branch,
      pr.pr === intent.pr,
      pr.url === intent.url,
      pr.head === intent.head,
      intent.url.toLowerCase() === 'https://github.com/' + repository + '/pull/' + intent.pr,
      intent.target,
      isDeepStrictEqual(intent.sharedDelivery, deliveryManifest(group)),
    ].every(Boolean),
    'Check the original shared PR, destination and selected commits.'
  );
}

async function observeReceipt(group, scope, provider, workspace) {
  verifyIntent(group, scope, provider);
  const intent = group.mergeIntent;
  const branch = group.selected.find((row) => row.issue === group.leader).candidate.branch;
  const pr = await lookupFlowPR(provider, branch, intent.pr);
  requireThat(pr?.merged === true, 'GitHub has not confirmed this merge. Inspect the original PR.');
  requireThat(
    [
      pr.state === 'closed',
      Number.isFinite(Date.parse(pr.merged_at)),
      /^[a-f0-9]{40}$/.test(pr.merge_commit_sha),
    ].every(Boolean),
    'Check the merge time and commit on the original PR.'
  );
  requireThat(
    [pr.base.ref === group.branch, pr.head.sha === intent.head, pr.html_url === intent.url].every(Boolean),
    'Check the merged PR head and destination.'
  );
  const receipt = await sharedReceipt(provider, workspace, group, {
    ...intent,
    revision: pr.merge_commit_sha,
    mergedAt: pr.merged_at,
  });
  requireThat(receipt.tree === intent.tree, 'The merged tree differs from the approved candidate.');
  return { receipt };
}

async function observe(group, scope, source, workspace, write = {}) {
  let unavailable = false;
  const provider = Object.create(source);
  for (const method of ['inspect', 'gh'])
    provider[method] = async (...args) => {
      try {
        return await source[method](...args);
      } catch (error) {
        unavailable = true;
        throw error;
      }
    };
  try {
    requireThat(
      Object.entries(write).every(([key, value]) => isDeepStrictEqual(value, group.mergeIntent[key])),
      'Boss recorded a different merge request. Inspect the original write.'
    );
    return await deliveryConnection({}).read('Shared Merge observation', () =>
      observeReceipt(group, scope, provider, workspace)
    );
  } catch (error) {
    const recovery = unavailable
      ? { status: 'unreachable', reason: 'Could not read GitHub merge evidence. Check access and connectivity.' }
      : { status: 'mismatch', reason: redactValue(error.message).slice(0, 240) };
    return { recovery };
  }
}

async function inactiveClaim(boss, group, active) {
  const claim = await boss.store.get('claims/' + group.leader);
  const attempt = group.mergeIntent.attempt;
  if (!active) return claim ? undefined : null;
  const running = active({ issue: group.leader, attempt });
  return idleOwner(claim, running, boss.store.runnerId, attempt);
}

function idleOwner(claim, running, runner, attempt) {
  if (running) return;
  if (!claim) return null;
  if ([claim.value.runnerId === runner, claim.value.attemptId === attempt].every(Boolean)) return claim;
}

export function legacyIntent(target, group) {
  const entry = target.queue.find((row) => row.issue === group.leader);
  const write = target.writes[entry?.attempt];
  if ([write, !write?.operation, group.members.length > 1].every(Boolean)) return { attempt: entry.attempt, ...write };
}

function outstandingGroup(read, id) {
  const { deliveryGroups = {} } = read.value;
  const group = deliveryGroups[id];
  if (!group) return;
  group.mergeIntent ??= legacyIntent(read.value, group);
  return group.mergeIntent && group;
}

export async function reconcileSharedMerge(boss, id, stores, provider, active, recovering = new Set()) {
  const read = await boss.store.get(boss.key);
  if (!read) return;
  const group = outstandingGroup(read, id);
  if (!group) return;
  const claim = await inactiveClaim(boss, group, active);
  if (claim === undefined) return;
  const { flow = {} } = await stores.readIssue(group.leader);
  recovering.add(id);
  try {
    const observation = await observe(
      group,
      boss.scope,
      provider,
      flow.workspace,
      read.value.writes[group.mergeIntent.attempt]
    );
    await saveSharedObservation(boss, read, group, claim, observation);
  } finally {
    recovering.delete(id);
  }
}
