import { setTimeout as delay } from 'node:timers/promises';
import { BossDelivery } from './boss-delivery.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { flowDeliveryProvider } from './flow-delivery.mjs';
import { stackedMaster } from './stacked-master.mjs';

function ordinaryDelivery({ flow, issue, input }) {
  return ![
    flow.bossBatch,
    flow.bossContribution,
    flow.bossRepair,
    flow.reopen?.deferredBatch,
    stackedMaster(issue),
    input?.stacked,
  ].some(Boolean);
}

async function acquire(boss, ctx, request, notify) {
  const { signal, waitAtCheckpoint, onPhase = () => {} } = ctx;
  const ready = () => {
    signal.throwIfAborted();
    return boss.requestDelivery(request);
  };
  if (await ready()) return;
  const reason = 'Waiting for a Boss merge slot before ' + (ctx.block.kind === 'publish' ? 'Publish PR.' : 'Merge.');
  onPhase('merge-capacity');
  ctx.onProgress(reason + '\n', true);
  notify();
  const wait = async () => {
    do {
      await delay(1000, undefined, { signal });
    } while (!(await ready()));
  };
  if (waitAtCheckpoint) await waitAtCheckpoint(reason, wait);
  else await wait();
}

export async function withDeliverySlot(service, ctx, workspace, options, execute) {
  if (!ordinaryDelivery(ctx)) return execute(options);
  const { config } = flowDeliveryProvider(service, ctx, workspace, options);
  const boss = new BossDelivery(
    service.projectStores?.coordination,
    config.repository,
    deliveryTarget(ctx.flow).branch
  );
  const request = {
    issueId: ctx.issue.id,
    title: ctx.issue.title,
    attempt: ctx.attempt.id,
    blockId: ctx.block.id,
    claim: ctx.deliveryClaim,
    merging: ctx.block.kind === 'merge',
  };
  const notify = () => service.flowChanges?.notify('inbox');
  let retain = false;
  try {
    await acquire(boss, ctx, request, notify);
    ctx.signal.throwIfAborted();
    notify();
    const outcome = await execute({ ...options, deliverySlot: () => boss.assertDelivery(request) });
    retain = keepPublishedSlot(ctx, outcome);
    return outcome;
  } finally {
    if (!retain) await boss.releaseDelivery(request.attempt);
    notify();
  }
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
