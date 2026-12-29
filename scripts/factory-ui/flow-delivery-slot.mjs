import { completedCandidates } from './delivery-observations.mjs';
import { beforePublish } from './delivery-explanation.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { flowDeliveryProvider, recordSharedMember } from './flow-delivery.mjs';
import { reconcileDeliveryRetry } from './flow-merge.mjs';
import { requireThat } from './common.mjs';
import {
  restoreAssembly,
  protectMember,
  checkDeliveryMembers,
  deliverySelection,
  deliveryManifest,
  sharedReceipt,
} from './shared-delivery.mjs';
import { setDeliveryDraft } from './delivery-draft.mjs';

function notifyInbox(service) {
  service.flowChanges?.notify('inbox');
}

function ordinaryDelivery({ flow, input }) {
  return ![flow.bossBatch, flow.bossContribution, flow.bossRepair, flow.reopen?.deferredBatch, input?.stacked].some(
    Boolean
  );
}

async function acquire(boss, ctx, request, notify) {
  const { signal, waitAtCheckpoint, onPhase = () => {} } = ctx;
  const ready = () => {
    signal.throwIfAborted();
    return boss.pollDelivery(request);
  };
  let poll = await ready();
  if (poll.admitted) return;
  const reason = 'Waiting for a Boss merge slot before ' + (ctx.block.kind === 'publish' ? 'Publish PR.' : 'Merge.');
  onPhase('merge-capacity');
  ctx.onProgress(reason + '\n', true);
  notify();
  const wait = async () => {
    while (!poll.admitted) {
      await delay(poll.retryMs, undefined, { signal });
      poll = await ready();
    }
  };
  if (waitAtCheckpoint) await waitAtCheckpoint(reason, wait);
  else await wait();
}

export async function withDeliverySlot(service, ctx, workspace, options, execute) {
  if (!ordinaryDelivery(ctx)) return execute(options);
  const provider = flowDeliveryProvider(service, ctx, workspace, options);
  let publication;
  const run = async (admitted) => {
    const outcome = await execute(admitted);
    if ([ctx.block.kind === 'publish', outcome.result?.pr, outcome.status !== 'blocked'].every(Boolean))
      publication = outcome;
    return outcome;
  };
  try {
    return await runDeliverySlot(service, ctx, workspace, options, run, provider);
  } catch (error) {
    if (publication) retainPublication(error, publication, workspace, provider);
    throw error;
  }
}

function retainPublication(error, publication, workspace, provider) {
  const { pr, head, title, target } = publication.result;
  error.publicationReceipt = {
    pr,
    head,
    title,
    target,
    branch: workspace.branch,
    repository: provider.config.repository,
  };
  error.evidence = [...(publication.evidence ?? []), ...(error.evidence ?? [])];
}

async function runDeliverySlot(service, ctx, workspace, options, execute, provider) {
  const boss = coordinator(service, provider, ctx.flow);
  const request = {
    issueId: ctx.issue.id,
    title: ctx.issue.title,
    ...deliverySelection(ctx, workspace),
    attempt: ctx.attempt.id,
    blockId: ctx.block.id,
    claim: ctx.deliveryClaim,
    merging: ctx.block.kind === 'merge',
  };
  await protectMember(service, ctx.issue, request.candidate);
  await reconcileDeliveryRetry(boss, ctx, provider, workspace, options.mergeDelay);
  const notify = () => notifyInbox(service);
  let retain = false;
  try {
    await acquire(boss, ctx, request, notify);
    ctx.signal.throwIfAborted();
    notify();
    const group = await awaitGroup(boss, request, ctx);
    const execution = {
      ...options,
      provider,
      deliverySlot: () => boss.assertDelivery(request),
      authorizeMembers: () => checkDeliveryMembers(service, group),
      restoreAssembly: () => restoreAssembly(service.projectStores, workspace, group),
    };
    const outcome = [group.receipt, group.leader !== request.issueId].some(Boolean)
      ? await memberResult(service, ctx, workspace, group, execution)
      : await leadDelivery(ctx, workspace, execution, execute, boss, request, group);
    retain = keepPublishedSlot(ctx, outcome);
    return outcome;
  } finally {
    if (!retain) await boss.releaseDelivery(request.attempt);
    notify();
  }
}

function coordinator(service, provider, flow) {
  return new BossDelivery(
    service.projectStores?.coordination,
    provider.config.repository,
    deliveryTarget(flow).branch,
    (scope) => completedCandidates(service, scope)
  );
}

function keepPublishedSlot({ block, flow, signal }, outcome) {
  return [
    block.kind === 'publish',
    !signal.aborted,
    outcome.status !== 'blocked',
    outcome.result?.pr,
    flow.blocks.some((item) => item.kind === 'merge'),
  ].every(Boolean);
}

function readyGroup(group, request) {
  if (!group) return false;
  const reason = group.conflicts?.[request.issueId];
  requireThat(!reason, reason);
  requireThat(group.state !== 'paused', 'The shared PR paused. Resume the lead issue before continuing.');
  return [group.leader === request.issueId, request.merging ? group.receipt : group.pr].some(Boolean);
}

async function awaitGroup(boss, request, ctx) {
  let group = await boss.deliveryGroup(request);
  if (readyGroup(group, request)) return group;
  const wait = async () => {
    do {
      await delay(500, undefined, { signal: ctx.signal });
      if (!group) await boss.requestDelivery(request);
      group = await boss.deliveryGroup(request);
    } while (!readyGroup(group, request));
  };
  if (ctx.waitAtCheckpoint) await ctx.waitAtCheckpoint('Waiting for the shared pull request.', wait);
  else await wait();
  return group;
}

function memberResult(service, ctx, workspace, group, options) {
  if (ctx.block.kind === 'merge') return recordSharedMember(service, ctx, workspace, group.receipt, options);
  return {
    summary: 'Shared PR #' + group.pr.pr + '.',
    result: group.pr,
    workspace: { ...workspace, pr: group.pr.pr },
    evidence: [],
  };
}

async function leadDelivery(ctx, workspace, options, execute, boss, request, group) {
  const update = async (patch) => {
    await boss.updateDelivery(request, patch);
    Object.assign(group, patch);
  };
  let visible;
  const shared = {
    group,
    update,
    observe: async () => {
      visible = await beforePublish(boss, group);
    },
  };
  await options.restoreAssembly();
  const outcome = await runWithDraftGuard(options, workspace, execute, shared).finally(() =>
    recordVerification(ctx, shared)
  );
  if (outcome.status === 'blocked') return outcome;
  const { result } = outcome;
  result.sharedDelivery = deliveryManifest(group);
  if ([request.merging, result.revision].every(Boolean)) {
    const receipt = await sharedReceipt(options.provider, workspace, group, result);
    await update({ receipt, activity: 'Delivered', failingChecks: [] });
  } else if ([result.pr, !request.merging].every(Boolean))
    await boss.updateDelivery(request, { pr: result, activity: 'Checking PR', beforePublish: visible });
  return outcome;
}

async function changeDraft({ group, update }, options, workspace, draft) {
  if (draft) await update({ draft: 'pending', activity: 'Pausing for repair' });
  await setDeliveryDraft(
    options.provider,
    { ...workspace, deliveryHead: group.pr.head },
    group.pr.pr,
    draft,
    options.deliverySlot
  );
  await update({ draft, activity: draft ? 'Repair paused' : 'Resuming checks' });
}

async function runWithDraftGuard(options, workspace, execute, shared) {
  const { group } = shared;
  await reconcileDraft(shared, options, workspace);
  let outcome;
  try {
    outcome = await execute({ ...options, shared });
  } catch (error) {
    if (group.pr && exhausted(error)) await changeDraft(shared, options, workspace, true);
    throw error;
  }
  return outcome;
}

function exhausted(error) {
  return error.code === 'MERGE_REPAIR_STOPPED' || error.message.includes('Repair stopped:');
}

async function reconcileDraft(shared, options, workspace) {
  if (shared.group.draft === 'pending') await changeDraft(shared, options, workspace, true);
  if (shared.group.draft) await changeDraft(shared, options, workspace, false);
}

const verificationPhases = new Set([
  'local-preflight',
  'local-suite',
  'focused-replay',
  'focused-command',
  'readiness-poll',
  'readiness-wait',
  'compatibility',
]);
async function recordVerification(ctx, { group, update }) {
  if (!ctx.mergeTiming) return;
  const elapsed = ctx.mergeTiming
    .outcomeIntervals()
    .filter((item) => verificationPhases.has(item.phase) && item.finishedAt)
    .reduce((ms, item) => ms + Date.parse(item.finishedAt) - Date.parse(item.startedAt), 0);
  if (elapsed) await saveVerification(update, (group.verificationMs ?? 0) + elapsed);
}

async function saveVerification(update, verificationMs) {
  try {
    await update({ verificationMs });
  } catch (error) {
    // A fenced write must preserve the original failure and its command log.
    if (error.code !== 'BOSS_NOT_OWNER') throw error;
  }
}
