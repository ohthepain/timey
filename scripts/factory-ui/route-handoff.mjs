import { randomUUID } from 'node:crypto';
import { inputDigest } from './stores/coordination.mjs';

export function routeDecision(flows, issueId, block, result) {
  const playback = flows.autoplay.get(issueId);
  if (!canContinue(result, block, playback)) return;
  if (block.kind === 'merge') return closeDecision(result, flows.read(flows.selected(issueId)), block.id);
  return { blockId: block.id, mode: 'playing', runId: playback.runId, retry: playback.retry };
}
function canContinue(result, block, playback = {}) {
  if (result?.status !== 'completed') return false;
  return ![
    ['close', 'cleanup', 'retro'].includes(block.kind),
    result.invalidatedAt,
    result.pauseRequestedAt,
    result.stopRequested,
    result.verificationOrigin,
    result.nightRunId,
    playback.userPaused,
    block.kind !== 'merge' && playback.mode !== 'playing',
  ].some(Boolean);
}
function closeDecision({ result = {} }, flow, blockId) {
  const { batch, batchDelivery, mergeOrigin } = result;
  if (!flow.autoClose) return;
  if ([batchDelivery, !batch && mergeOrigin === 'factory-confirmed'].some(Boolean)) return { blockId, mode: 'close' };
}

function candidate(flow) {
  return inputDigest(
    flow.blocks
      .filter((block) => block.kind === 'work' && block.attempts.length)
      .map((block) => {
        const attempt = block.attempts.at(-1);
        return [attempt.id, attempt.result, attempt.artifacts?.values];
      })
  );
}

export async function appendRouteHandoff(project, op, flow, writes, expected) {
  const { route, owner } = op.value.input;
  if (!route) return;
  const key = 'route-handoffs/' + owner.issueId;
  const claim = await project.coordination.owned(owner);
  expected.push({ key: claim.key, revision: claim.revision });
  if (claim.value.stopRequested) return;
  const previous = await project.coordination.get(key);
  expected.push({ key, revision: previous ? previous.revision : null });
  writes.push({
    key,
    value: {
      ...route,
      issueId: owner.issueId,
      runnerId: owner.runnerId,
      projectId: project.projectId,
      attemptId: owner.attemptId,
      receipt: op.value.inputHash,
      revision: flow.revision,
      candidate: candidate(flow),
    },
  });
}

function sameHandoff(record, id, generation) {
  const value = record?.value;
  return value?.attemptId === id && value.playbackGeneration === generation;
}

export async function retireRoute(store, id, { attemptId, playbackGeneration }, decision) {
  if (!store) return;
  const key = 'route-handoffs/' + id;
  const current = await store.get(key);
  if (!sameHandoff(current, attemptId, playbackGeneration)) return;
  const receipt = await store.get('operations/finish-' + encodeURIComponent(attemptId));
  if (receipt?.value.inputHash !== current.value.receipt) return;
  const { mode, blockId, reason } = decision;
  const routeOutcome = { mode, blockId, reason, at: store.now() };
  await store
    .commit(
      'end-route/' + randomUUID(),
      [
        { key, revision: current.revision },
        { key: receipt.key, revision: receipt.revision },
      ],
      [
        { key, value: null },
        { key: receipt.key, value: { ...receipt.value, routeOutcome } },
      ]
    )
    .catch((error) => {
      if (error.code !== 'STORE_CONFLICT') throw error;
    });
}

export async function savedRoutes(store) {
  const records = await store.list('route-handoffs/');
  return records.map((record) => record.value).filter((route) => route.runnerId === store.runnerId);
}

export async function savedRoute(store, id) {
  const record = await store.get('route-handoffs/' + id);
  if (record?.value.runnerId === store.runnerId) return record.value;
}

export async function restoreRoutes(flows, routes, entries) {
  const stores = flows.service.projectStores;
  for (const { issueId } of routes) {
    const route = await savedRoute(stores.coordination, issueId);
    if (!route) continue;
    const { issueId: id, projectId, mode, runId, retry } = route;
    if (
      [
        projectId !== stores.projectId,
        flows.pendingRoutes.has(id),
        flows.active.has(id),
        held(flows, id),
        flows.admittingRoute(id),
        entries.some((entry) => entry.issueId === id),
      ].some(Boolean)
    )
      continue;

    const state = { mode: 'playing', runId, retry };
    flows.autoplay.set(id, state);
    flows.pendingRoutes.set(id, { ...route, playback: state, close: mode === 'close' });
  }
}

function held(flows, id) {
  const { mode = 'playing', userPaused } = flows.autoplay.get(id) ?? {};
  return [
    mode !== 'playing',
    userPaused,
    flows.service.fixer?.isIssueHeld?.(id),
    flows.databaseWait(id),
    flows.overnight.owns(id),
  ].some(Boolean);
}
export function matchesRoute(flow, handoff) {
  const rebuilt = flow.routeRebuild;
  if (handoff.revision === flow.revision) return true;
  return rebuilt?.attemptId === handoff.attemptId && rebuilt.revision === flow.revision;
}
export async function currentRoute(store, flow, handoff) {
  const { attemptId } = handoff;
  const issueId = flow.issueId;
  const [current, receipt] = await store.getMany([
    'route-handoffs/' + issueId,
    'operations/finish-' + encodeURIComponent(attemptId),
  ]);
  if (current?.value.attemptId !== attemptId) return false;
  const route = current.value;
  return [
    route.runnerId === store.runnerId,
    route.issueId === issueId,
    receipt?.value.status === 'confirmed',
    receipt?.value.inputHash === route.receipt,
    matchesRoute(flow, route),
    candidate(flow) === route.candidate,
  ].every(Boolean);
}
