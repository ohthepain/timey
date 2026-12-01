import { usesBossBatches } from './boss-batches.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BossDelivery } from './boss-delivery.mjs';
import { atMorningCutoff } from './boss-handoff.mjs';
import { deliveryTarget } from './flow-block-data.mjs';

export function bossDeliveryConfig(root) {
  const path = join(root, '.issues/issue-delivery-config.json');
  if (!existsSync(path)) return null;
  const config = JSON.parse(readFileSync(path, 'utf8'));
  if (config.provider !== 'github') return null;
  return /^[\w.-]+\/[\w.-]+$/.test(config.repository) ? config : null;
}

export async function requireBossCheckpoint(service, flow, block) {
  const boss = projectDelivery(service, flow);
  if (!boss) return;
  const paused = await boss.update((target) => {
    if (block?.kind === 'merge' && usesBossBatches(target)) return false;
    return pauseAtCutoff(target, flow.issueId, boss.store.now());
  });
  if (paused) throw Error('Morning cutoff saved this issue at its current checkpoint.');
}

function pauseAtCutoff(target, issue, now) {
  if (!target.cutoff && !atMorningCutoff(target, now)) return false;
  recordUnfinished(target, issue);
  return true;
}

function recordUnfinished(target, issue) {
  const goal = target.handoff;
  if (!goal) return;
  const unfinished = unfinishedAtCutoff(goal);
  if (unfinished.some((entry) => entry.issue === issue)) return;
  unfinished.push({ issue, state: 'checkpoint' });
}

function unfinishedAtCutoff(goal) {
  if (goal.outcome) return goal.outcome.unfinished;
  return (goal.unfinished ??= []);
}

function projectDelivery(service, flow) {
  const store = service.projectStores?.coordination;
  if (!store) return;
  const config = bossDeliveryConfig(service.root);
  if (config) return new BossDelivery(store, config.repository, deliveryTarget(flow).branch);
}
