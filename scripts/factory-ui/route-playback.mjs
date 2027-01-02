import { currentRoute } from './route-handoff.mjs';
import { holdMember } from './delivery-playback.mjs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { assertStoreState, inputDigest } from './stores/coordination.mjs';

const keyFor = (id) => 'route-playback/' + id;
const condition = (key, record) => ({ key, revision: record?.revision ?? null });
const enabled = (value) => !value || ['play', 'manual'].includes(value.action);
const requireCurrent = (valid) =>
  assertStoreState(valid, 'BOSS_RUN_CANCELLED', 'Playback changed. Resume the current route.');
export const playbackBasis = Symbol('playbackBasis');
export const admittedGeneration = Symbol('admittedGeneration');

function route(flow) {
  const { branch, remote } = deliveryTarget(flow);
  return inputDigest({ branch, remote, blocks: flow.blocks.map(({ id, kind, after }) => ({ id, kind, after })) });
}

export async function readPlayback(stores, id) {
  return stores?.coordination.get(keyFor(id));
}

export async function decidePlayback(stores, flow, action, previous, runId, targetKey) {
  if (!stores) return;
  const { issueId } = flow;
  const key = keyFor(issueId);
  const generation = randomUUID();
  const value = { issueId, action, generation, runId, runnerId: stores.runnerId, route: route(flow) };
  if (action === 'play') resumePublication(value, flow);
  await saveDecision(stores.coordination, key, previous, value, targetKey, flow);
  return generation;
}

async function fenceDecision(store, flow, value, expected, writes) {
  if (!enabled(value)) return;
  const saved = await store.get('flows/' + flow.issueId);
  requireCurrent((saved?.value.revision ?? 0) === flow.revision);
  expected.push(condition('flows/' + flow.issueId, saved));
  if (value.action !== 'play') return;
  await rebindHandoff(store, flow, value, expected, writes);
}
async function rebindHandoff(store, flow, value, expected, writes) {
  const key = 'route-handoffs/' + flow.issueId;
  const pending = await store.get(key);
  expected.push(condition(key, pending));
  if (pending?.value.mode !== 'playing') return;
  if (!(await currentRoute(store, flow, pending.value))) return;
  writes.push({ key, value: { ...pending.value, playbackGeneration: value.generation, runId: value.runId } });
}
async function saveDecision(store, key, previous, value, targetKey, flow) {
  const expected = [condition(key, previous)];
  const writes = [{ key, value }];
  await fenceDecision(store, flow, value, expected, writes);
  await regroup(store, targetKey, value.issueId, expected, writes);
  try {
    await store.commit(value.generation, expected, writes);
  } catch (error) {
    if ([enabled(value), error.code !== 'STORE_CONFLICT'].some(Boolean)) throw error;
    return retryHold(store, key, previous, value, targetKey, error);
  }
}
async function regroup(store, targetKey, issueId, expected, writes) {
  if (!targetKey) return;
  const target = await store.get(targetKey);
  expected.push(condition(targetKey, target));
  if (target) {
    holdMember(target.value, issueId);
    writes.push({ key: targetKey, value: target.value });
  }
}

async function retryHold(store, key, previous, value, targetKey, error) {
  const current = await store.get(key);
  if (current?.value.generation !== previous?.value.generation && !enabled(current?.value)) throw error;
  return saveDecision(store, key, current, value, targetKey);
}

function resumePublication(value, flow) {
  const publish = publishedAttempt(flow);
  if (publish?.status !== 'completed' || !publicationGroup(flow)) return;
  value.pendingPublish = true;
  value.publishAttempt = publish.id;
  value.publishGeneration = publish.playbackGeneration;
}

export function publishedAttempt(flow) {
  const block = flow.blocks.findLast((b) => b.kind === 'publish');
  return block && latestCurrentAttempt(block);
}

export function ownsPublishedPlayback(flow, value, runId, generation) {
  const publish = publishedAttempt(flow);
  if (!publish || !value) return false;
  return [
    generation,
    runId,
    value.action === 'play',
    value.issueId === flow.issueId,
    value.route === route(flow),
    value.runId === runId,
    value.generation === generation,
    value.pendingPublish === true,
    value.publishAttempt === publish.id,
    value.publishGeneration === generation,
    publish.status === 'completed',
    publish.playbackGeneration === generation,
    !publish.fixerRunId || publish.fixerRunId === runId,
  ].every(Boolean);
}

export async function playbackCurrent(stores, flow, generation, checks = []) {
  const decision = await readPlayback(stores, flow.issueId);
  checks.push(condition(keyFor(flow.issueId), decision));
  const value = decision?.value;
  if (!value) return !generation;
  return [
    enabled(value),
    value.issueId === flow.issueId,
    value.generation === generation,
    value.route === route(flow),
  ].every(Boolean);
}

function currentDeliveryWait(stores, flow, playback) {
  const block = flow.blocks.find(({ id }) => id === playback.retry.blockId);
  if (!block) return false;
  const attempt = latestCurrentAttempt(block);
  if (!attempt) return false;
  if (
    ![
      attempt.restartWait,
      attempt.status === 'stopped',
      attempt.id === playback.retry.attemptId,
      attempt.playbackGeneration === playback.playbackGeneration,
    ].every(Boolean)
  )
    return false;
  return completionCurrent(stores, flow, attempt);
}

async function pausedPlaybackCurrent(stores, flow) {
  const saved = await readPlayback(stores, flow.issueId);
  return !saved || !enabled(saved.value);
}

export async function restartCurrent(stores, flow, playback) {
  if (playback.userPaused) return pausedPlaybackCurrent(stores, flow);
  if (playback.retry?.restartWait) return currentDeliveryWait(stores, flow, playback);
  return playbackCurrent(stores, flow, playback.playbackGeneration);
}

export async function completionCurrent(stores, flow, attempt) {
  if (!(await playbackCurrent(stores, flow, attempt.playbackGeneration))) return false;
  if (!attempt.playbackChecks) return true;
  const rows = await stores.coordination.getMany(attempt.playbackChecks.map((c) => c.key));
  return matchingDecisions(attempt.playbackChecks, rows);
}

function matchingDecisions(checks, rows) {
  return checks.every((c, i) => c.generation === (rows[i]?.value.generation ?? null));
}

async function memberDecisions(store, members) {
  const keys = members.map(keyFor);
  const rows = await store.getMany(keys);
  return rows.map((row, i) => {
    if (!row) return { key: keys[i], generation: null };
    const { value } = row;
    requireCurrent(enabled(value) && value.issueId === members[i]);
    return { key: keys[i], generation: value.generation };
  });
}

function publicationGroup(flow) {
  return publishedAttempt(flow)?.result?.sharedDelivery;
}

export async function ticketDecisions(stores, flow, blockId) {
  if (flow.blocks.find((b) => b.id === blockId)?.kind !== 'merge') return;
  const group = publicationGroup(flow);
  if (group) return memberDecisions(stores.coordination, group.members);
}

function requireTicketGroup(slot, group) {
  if (slot?.playbackChecks) requireCurrent(isDeepStrictEqual(slot.playbackChecks, group));
}

export async function bindPlayback(stores, flow, block, attempt, generation, slot) {
  if (!stores) return;
  requireCurrent(await playbackCurrent(stores, flow, generation));
  attempt.playbackGeneration = generation;
  const group = await ticketDecisions(stores, flow, block.id);
  requireTicketGroup(slot, group);
  attempt.playbackChecks = group ?? (await memberDecisions(stores.coordination, [flow.issueId]));
  requireCurrent(attempt.playbackChecks.some((c) => c.key === keyFor(flow.issueId)));
}

export async function fenceAdmission(store, { attempt, issueId, blockId }, flow, expected, writes) {
  if (!attempt.playbackChecks) return;
  const checks = attempt.playbackChecks;
  const rows = await expectDecisions(store, checks, expected);
  const row = rows.find((r) => r?.value.issueId === issueId);
  if (!row) return;
  requireCurrent(row.value.generation === attempt.playbackGeneration);
  if (row.value.action !== 'play') return;
  writes.push(publicationIntent(flow, blockId, row, attempt));
}
function publicationIntent(flow, blockId, row, attempt) {
  const pendingPublish = flow.blocks.find((b) => b.id === blockId).kind === 'publish';
  return {
    key: row.key,
    value: {
      ...row.value,
      pendingPublish,
      publishAttempt: pendingPublish ? attempt.id : undefined,
      publishGeneration: attempt.playbackGeneration,
    },
  };
}

export async function currentTicketChecks(store, checks) {
  const rows = await store.getMany(checks.map((c) => c.key));
  if (matchingDecisions(checks, rows)) return checks.map((c, i) => condition(c.key, rows[i]));
}

async function expectDecisions(store, checks, expected) {
  const rows = await store.getMany(checks.map((c) => c.key));
  requireCurrent(matchingDecisions(checks, rows));
  expected.push(...checks.map((c, i) => condition(c.key, rows[i])));
  return rows;
}

function requireMergeOwner(target, request) {
  if (!request.merging || !target.owner) return;
  requireCurrent(
    [
      target.owner.issue === request.issueId,
      target.owner.attempt === request.attempt,
      target.owner.claim === (request.claim ?? null),
    ].every(Boolean)
  );
}

function requireGroup(target, group, request) {
  requireCurrent(target);
  const current = target.deliveryGroups[group.id];
  requireMergeOwner(target, request);
  const owner = target.deliveries.find((entry) => entry.issue === request.issueId);
  requireCurrent(current && owner);
  requireCurrent(
    [
      !current.receipt,
      current.leader === request.issueId,
      owner.attempt === request.attempt,
      owner.groupId === group.id,
      owner.state === 'held',
      isDeepStrictEqual(current.members, group.members),
      isDeepStrictEqual(current.selected, group.selected),
      isDeepStrictEqual(current.pr, group.pr),
      isDeepStrictEqual(current.assembly, group.assembly),
      !target.hold,
      !target.incident,
    ].every(Boolean)
  );
  return current;
}

async function fenceMembers(boss, target, group, checks, expected) {
  await expectDecisions(boss.store, checks, expected);
  if (group.pr) return;
  const entries = target.deliveries.filter((e) => e.groupId === group.id && group.members.includes(e.issue));
  for (const entry of entries) {
    const check = checks.find((c) => c.key === keyFor(entry.issue));
    requireCurrent(check.generation === (entry.playbackGeneration ?? null));
  }
  const others = entries.filter((e) => e.issue !== group.leader && e.claim);
  requireCurrent(!(await boss.staleDeliveryClaims(others, expected)).length);
}

function requirePublication(ctx, group) {
  const publication = publishedAttempt(ctx.flow)?.result;
  if (!publication?.sharedDelivery) return;
  requireCurrent(group.pr);
  requireCurrent(
    [
      publication.sharedDelivery.id === group.id,
      publication.pr === group.pr.pr,
      isDeepStrictEqual(publication.sharedDelivery, group.pr.sharedDelivery),
    ].every(Boolean)
  );
}

function creationBasis(target, current, expected) {
  const { selection, ...publication } = current;
  const entries = current.members.map((issue) =>
    target.deliveries.find((entry) => entry.groupId === current.id && entry.issue === issue)
  );
  requireCurrent(entries.every(Boolean));
  const decisions = expected.filter(({ key }) => key.startsWith('route-playback/'));
  const { repository, branch, owner } = target;
  return inputDigest({ repository, branch, owner, publication, entries, decisions });
}

function requireRetryableConflict(error, basis, remaining) {
  if (!basis || error.code !== 'STORE_CONFLICT') throw error;
  if (!remaining) {
    error.message = 'The delivery queue kept changing. Review the selected group and retry Publish.';
    throw error;
  }
}

async function commitDispatch(store, prepare, revalidate, original, remaining = 2) {
  const { id, expected, writes, basis } = await prepare();
  if (original) {
    requireCurrent(basis === original);
    await revalidate();
  }
  try {
    return await store.commit(id, expected, writes);
  } catch (error) {
    requireRetryableConflict(error, basis, remaining);
    return commitDispatch(store, prepare, revalidate, basis, remaining - 1);
  }
}

export async function deliveryDispatch(ctx, group, request, boss, revalidate = () => {}) {
  if (request.merging) requirePublication(ctx, group);
  const store = boss.store;
  const checks = await memberDecisions(store, group.members);
  const admitted = ctx.attempt.playbackChecks;
  requireCurrent(
    checks.find((c) => c.key === keyFor(request.issueId)).generation === (request.playbackGeneration ?? null)
  );
  if ([request.merging, admitted].every(Boolean)) requireCurrent(isDeepStrictEqual(admitted, checks));
  const keys = [boss.key, 'claims/' + request.issueId];
  async function prepare(operation) {
    const [target, claim] = await store.getMany(keys);
    const current = requireGroup(target?.value, group, request);
    boss.checkDeliveryClaim(claim, request);
    const writer = target.value.deliveries.find((row) => row.issue === request.issueId);
    requireCurrent(writer.runner === boss.store.runnerId);
    assertStoreState(
      !current.publicationPending,
      'BOSS_UNCERTAIN_PUBLICATION',
      'Confirm the original PR on GitHub before attempting another write.'
    );
    if (target.value.owner) requireCurrent(target.value.owner.runner === boss.store.runnerId);
    const expected = [condition(boss.key, target), condition(keys[1], claim)];
    await fenceMembers(boss, target.value, group, checks, expected);
    const id = randomUUID();
    const receipt = { id, operation, groupId: group.id, attempt: request.attempt, claim: request.claim, checks };
    const writes = [{ key: 'delivery-dispatch/' + id, value: receipt }];
    expected.push({ key: writes[0].key, revision: null });
    let basis;
    if (operation === 'GitHub PR creation') {
      basis = creationBasis(target.value, current, expected);
      current.publicationPending = true;
      writes.push({ key: boss.key, value: target.value });
    }
    ctx.signal.throwIfAborted();
    return { id, expected, writes, basis };
  }
  return async (write, operation) => {
    await commitDispatch(
      store,
      () => prepare(operation),
      async () => {
        await revalidate();
        ctx.signal.throwIfAborted();
      }
    );
    return write();
  };
}
