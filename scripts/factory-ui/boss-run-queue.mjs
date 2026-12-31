import { currentTicketChecks } from './route-playback.mjs';
import { matchesRoute } from './route-handoff.mjs';
import { isDeepStrictEqual } from 'node:util';
import { deliveryGrantChecks, portablePublication } from './boss-ready-delivery.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { randomUUID } from 'node:crypto';
import { runRequestKey, runRequestMessage } from './boss-chat.mjs';
import { assertStoreState, sameOwner, validIdentity } from './stores/coordination.mjs';

export const bossRunKey = 'boss/run';
const key = bossRunKey;
const initial = () => ({ limit: null, entries: [] });
const isRetro = ({ kind, blockId }) => kind === 'internal' && blockId === 'closure-retro';
const waitingRetro = (row) => row.state === 'queued' && isRetro(row) && !row.dependencies;
const matchesClaim = (claim, owner) => (claim ? sameOwner(claim, owner) : !owner);

export function transferableRoute(entry) {
  return [
    entry.kind === 'route',
    entry.playbackGeneration,
    !entry.owner,
    !entry.session,
    entry.state === 'queued',
  ].every(Boolean);
}

export function implicitRunRequest({ kind, state, owner }) {
  return kind === 'factory' && state === 'queued' && !owner;
}

function sameSubmission(entry, intent, runnerId) {
  if (intent.handoffAttemptId && entry.handoffAttemptId !== intent.handoffAttemptId) return false;
  return [
    !intent.resumeGuard,
    entry.runnerId === runnerId,
    entry.state === 'queued',
    !entry.owner,
    ['action', 'route'].includes(intent.kind),
    entry.kind === intent.kind,
    entry.playbackGeneration === intent.playbackGeneration,
    entry.blockId === intent.blockId,
    entry.revision === intent.revision,
    isDeepStrictEqual(entry.input, intent.input),
    isDeepStrictEqual(entry.executionConnection, intent.executionConnection),
  ].every(Boolean);
}

function replacesHandoff(entry, previous) {
  return entry.id === previous?.id && entry.reservation === previous.reservation;
}

function clearHandoff({ key, revision }) {
  return { expected: [{ key, revision }], writes: [{ key, value: null }] };
}

export function bossRunQueue(store) {
  async function read(source = store) {
    return (await source.get(key))?.value ?? initial();
  }

  async function find(issueId) {
    return (await read()).entries.find((entry) => entry.issueId === issueId);
  }

  async function has(ticket) {
    const entry = await find(ticket.issueId);
    return entry?.id === ticket.id;
  }

  async function snapshot() {
    return (await store.get(key)) ?? { revision: null, value: initial() };
  }

  async function update(change) {
    for (;;) {
      const current = await snapshot();
      const effect = await change(current.value);
      if (!effect) return;
      if (await save(current, effect)) return effect.result;
    }
  }

  async function save({ revision, value }, { unchanged, expected = [], writes = [] } = {}) {
    if (unchanged) return true;
    try {
      await store.commit('boss-run/' + randomUUID(), [{ key, revision }, ...expected], [{ key, value }, ...writes]);
      return true;
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      return false;
    }
  }

  function configure(limit) {
    assertStoreState(
      limit === null || (Number.isSafeInteger(limit) && limit >= 1),
      'BOSS_RUN_LIMIT',
      'Enter a positive whole number or leave the Run limit blank.'
    );
    return update((state) => {
      state.limit = limit;
      return { result: { limit } };
    });
  }

  function matchesPlayback(entry, value) {
    const route = entry.kind === 'route';
    return [
      value.issueId === entry.issueId,
      value.generation === entry.playbackGeneration,
      value.action === (route ? 'play' : 'manual'),
      !route || value.runId === entry.runId,
    ].every(Boolean);
  }

  function playbackChecks(entry, decision) {
    if (!matchesPlayback(entry, decision.value)) return;
    if (entry.playbackChecks) return currentTicketChecks(store, entry.playbackChecks);
    return [{ key: decision.key, revision: decision.revision }];
  }

  async function checkPlayback(entry) {
    if ([!['route', 'action'].includes(entry.kind), entry.owner].some(Boolean)) return [];
    const key = 'route-playback/' + entry.issueId;
    const decision = await store.get(key);
    if (!decision) return entry.playbackGeneration ? undefined : [{ key, revision: null }];
    return playbackChecks(entry, decision);
  }

  async function sharedChecks({ resumeGuard, issueId, revision }) {
    if (!resumeGuard) return [];
    const record = await store.get(resumeGuard.key);
    const claim = await claimFor(issueId);
    const flow = await store.get('flows/' + issueId);
    assertStoreState(
      [record?.revision === resumeGuard.revision, !claim.value, flow?.value.revision === revision].every(Boolean),
      'SHARED_RESUME_CHANGED',
      'Shared delivery changed. Refresh Queue.'
    );
    return [resumeGuard, { key: claim.key, revision: claim.revision }, { key: flow.key, revision: flow.revision }];
  }

  async function consumeHandoff(intent) {
    if (!['route', 'action'].includes(intent.kind)) return { expected: [], writes: [] };
    const record = await store.get('route-handoffs/' + intent.issueId);
    if (!intent.handoffAttemptId) return directRequest(intent, record);
    return consumeRoute(record, intent);
  }
  async function directRequest(intent, record) {
    const effect = record ? clearHandoff(record) : { expected: [], writes: [] };
    if (!intent.playbackGeneration || intent.resumeGuard) return effect;
    const key = 'flows/' + intent.issueId;
    const flow = await store.get(key);
    assertStoreState(
      flow?.value.revision === intent.revision,
      'BOSS_RUN_CANCELLED',
      'The route changed. Review it and choose Resume.'
    );
    effect.expected.push({ key, revision: flow.revision });
    return effect;
  }
  async function consumeRoute(record, intent) {
    const [flow, claim] = await Promise.all([store.get('flows/' + intent.issueId), claimFor(intent.issueId)]);
    assertStoreState(
      [
        record?.value.attemptId === intent.handoffAttemptId,
        record?.value.runnerId === store.runnerId,
        record?.value.playbackGeneration === intent.playbackGeneration,
        !claim.value,
        flow?.value.revision === intent.revision,
      ].every(Boolean) && matchesRoute(flow.value, record.value),
      'BOSS_RUN_CANCELLED',
      'This route changed or was already resumed.'
    );
    const effect = clearHandoff(record);
    effect.expected.push({ key: flow.key, revision: flow.revision }, { key: claim.key, revision: null });
    return effect;
  }

  function request(intent, previous) {
    validIdentity(intent.issueId);
    const id = intent.kind === 'internal' && intent.id ? intent.id : randomUUID();
    return update(async (state) => {
      const playback = await checkPlayback(intent);
      assertStoreState(playback, 'BOSS_RUN_CANCELLED', 'Playback changed before the Run request.');
      const checks = await sharedChecks(intent);
      state.entries = state.entries.filter(
        (entry) => entry.issueId !== intent.issueId || (!implicitRunRequest(entry) && !replacesHandoff(entry, previous))
      );
      const existing = state.entries.find(({ issueId }) => issueId === intent.issueId);
      if (existing && sameSubmission(existing, intent, store.runnerId)) return { unchanged: true, result: existing };
      assertStoreState(!existing, 'BOSS_RUN_REQUESTED', 'This issue already has a Boss Run request.');
      const { expected, writes } = await consumeHandoff(intent);
      const requestedAt = store.now();
      const ticket = {
        ...intent,
        requestedAt,
        ...(freeSlots(state) > 0 ? {} : { waitStartedAt: requestedAt }),
        id,
        runnerId: store.runnerId,
        state: 'queued',
        reason: 'Waiting for Run capacity.',
      };
      state.entries.push(ticket);
      const message = runRequestMessage(ticket, requestedAt);
      return {
        result: ticket,
        expected: [...playback, ...checks, { key: message.key, revision: null }, ...expected],
        writes: [message, ...writes],
      };
    });
  }

  function freeSlots({ entries, limit }) {
    return (limit ?? Infinity) - entries.filter(({ state }) => state === 'granted').length;
  }

  function canGrant(entry, session) {
    return [
      entry.state === 'queued',
      entry.runnerId === store.runnerId || transferableRoute(entry),
      !entry.owner || entry.session === session,
    ].every(Boolean);
  }

  function reserve(entry, session) {
    Object.assign(entry, { state: 'granted', session });
    if (!entry.owner) {
      entry.dispatchedAt = store.now();
      entry.reservedUntil = Date.now() + 60_000;
      entry.reservation = randomUUID();
    }
    delete entry.reason;
    delete entry.dependencies;
  }

  async function claimFor(issueId) {
    const claimKey = 'claims/' + issueId;
    return (await store.get(claimKey)) ?? { key: claimKey, revision: null, value: null };
  }

  function grant(ticket, session, wait) {
    return update(async (state) => {
      const entry = state.entries.find((row) => row.id === ticket.id && canGrant(row, session));
      if (!entry) return;
      const playback = await checkPlayback(entry);
      if (!playback) {
        state.entries = state.entries.filter((row) => row !== entry);
        return {};
      }
      if (wait) return observeDependencyWait(entry, wait);
      return grantDelivery(state, entry, session, playback);
    });
  }

  async function grantDelivery(state, entry, session, playback) {
    const skipped = await admissionConditions(state, entry);
    if (!skipped) return observeDispatchWait(entry);
    const checks = entry.delivery ? await deliveryGrantChecks(store, entry) : [];
    if (!checks) return observeDispatchWait(entry);
    return reserveWithClaim(entry, session, [...skipped, ...playback, ...checks]);
  }

  function admissionConditions(state, entry) {
    const free = freeSlots(state);
    if (free <= 0) return;
    if (isRetro(entry)) return [];
    const waiting = state.entries.filter(waitingRetro);
    if (waiting.length < free) return [];
    return skippedRetroClaims(waiting, free);
  }

  async function skippedRetroClaims(waiting, free) {
    const skipped = [];
    let eligible = 0;
    for (const retro of waiting) {
      const { key, value, revision } = await claimFor(retro.issueId);
      if (!matchesClaim(value, retro.owner)) skipped.push({ key, revision });
      else if (++eligible === free) return;
    }
    return skipped;
  }

  function portableRequest(block, entry) {
    return [store.records.kind === 'postgres', !block.attempts.length, !entry.executionConnection, !entry.retry].every(
      Boolean
    );
  }
  function transferableBlock(flow, entry, block) {
    if (block.kind === 'merge') return true;
    if (!portableRequest(block, entry)) return false;
    if (block.kind === 'publish') return portablePublication(flow, entry.delivery);
    return [block.kind === 'work', !flow.workspace, !flow.sourceUnavailable, !flow.sourceCheckpoint].every(Boolean);
  }

  function currentTransfer(flow, entry) {
    if (flow?.revision !== entry.revision) return false;
    const block = flow.blocks.find((row) => row.id === entry.blockId);
    return block && transferableBlock(flow, entry, block);
  }

  async function reserveWithClaim(entry, session, skipped) {
    const { key: claimKey, value, revision } = await claimFor(entry.issueId);
    if (!matchesClaim(value, entry.owner)) return;
    const { expected, writes } = await grantReply(entry);
    if (!(await transfer(entry, skipped))) return;
    reserve(entry, session);
    return { result: entry, expected: [{ key: claimKey, revision }, ...skipped, ...expected], writes };
  }
  async function transfer(entry, skipped) {
    if (entry.runnerId !== store.runnerId) {
      const { value: flow, key, revision } = (await store.get('flows/' + entry.issueId)) ?? {};
      if (!currentTransfer(flow, entry)) return;
      skipped.push({ key, revision });
      entry.runnerId = store.runnerId;
    }
    return true;
  }

  function observeDependencyWait(entry, wait) {
    if (entry.reason === wait.reason && isDeepStrictEqual(entry.dependencies, wait.dependencies)) return;
    delete entry.waitStartedAt;
    Object.assign(entry, wait);
    return { result: 'waiting' };
  }

  function observeDispatchWait(entry) {
    if (entry.waitStartedAt) return;
    const changed = entry.dependencies !== undefined;
    delete entry.dependencies;
    entry.reason = 'Waiting for Run capacity.';
    entry.waitStartedAt = store.now();
    return { result: changed ? 'waiting' : undefined };
  }

  async function grantReply(entry) {
    const record = entry.owner ? undefined : await store.get(runRequestKey(entry));
    if (!record || record.value.outcome) return { expected: [], writes: [] };
    return {
      expected: [{ key: record.key, revision: record.revision }],
      writes: [
        {
          key: record.key,
          value: {
            ...record.value,
            completedAt: store.now(),
            outcome: { status: 'granted', summary: 'I granted you a Run slot.' },
          },
        },
      ],
    };
  }

  async function noteWorkBatch(ticket, batchBranch) {
    const record = await store.get(runRequestKey(ticket));
    const outcome = record?.value.outcome;
    if (!outcome || outcome.batchBranch === batchBranch) return;
    const value = { ...record.value, outcome: { ...outcome, batchBranch } };
    if (!(await saveBatchNote(record, value))) return noteWorkBatch(ticket, batchBranch);
  }

  async function saveBatchNote({ key, revision }, value) {
    try {
      await store.commit(key + '/batch', [{ key, revision }], [{ key, value }]);
      return true;
    } catch (error) {
      if (error.code !== 'STORE_CONFLICT') throw error;
      return false;
    }
  }

  // Include this condition and write in the same commit that saves the Flow attempt and claim.
  async function bind(ticket, owner) {
    const current = await store.get(key);
    const entry = current?.value.entries.find(({ id }) => id === ticket.id);
    assertStoreState(
      entry &&
        [
          entry.state === 'granted',
          entry.reservation === ticket.reservation,
          entry.reservedUntil > Date.now(),
          entry.runnerId === store.runnerId,
          entry.issueId === owner.issueId,
          owner.runnerId === store.runnerId,
        ].every(Boolean),
      'BOSS_RUN_CANCELLED',
      'The Boss Run reservation ended before the attempt could start.'
    );
    entry.owner = owner;
    delete entry.reservedUntil;
    return {
      expected: { key, revision: current.revision },
      write: { key, value: current.value },
    };
  }

  function transition(ticket, next, reason) {
    return update((state) => {
      const index = state.entries.findIndex(
        ({ id, reservation }) => id === ticket.id && reservation === ticket.reservation
      );
      if (index < 0) return;
      const entry = state.entries[index];
      state.entries.splice(index, 1);
      if (next) state.entries.push({ ...entry, state: next, reason });
      return { result: true };
    });
  }

  function requeue(ticket, wait) {
    return update((state) => {
      const entry = state.entries.find(({ id, reservation }) => id === ticket.id && reservation === ticket.reservation);
      if (!entry || entry.owner) return;
      preserveReservation(entry, true);
      if (wait) Object.assign(entry, wait);
      return { result: true };
    });
  }

  async function deliveryRecord(issueId) {
    const record = await store.get('flows/' + issueId);
    if (record && mergedDelivery(record.value)) return record;
  }

  function retireDelivered(issueId) {
    return update(async (state) => {
      const ticket = state.entries.find(
        (row) => cancellable(row, issueId) && ['action', 'route', 'night'].includes(row.kind)
      );
      if (!ticket) return;
      const record = await deliveryRecord(issueId);
      if (!record) return;
      const claim = await claimFor(issueId);
      if (claim.value) return;
      state.entries = state.entries.filter((row) => row !== ticket);
      return {
        expected: [
          { key: record.key, revision: record.revision },
          { key: claim.key, revision: null },
        ],
        result: true,
      };
    });
  }

  function cancel(issueId, ticketId, generation) {
    return update(async (state) => {
      const entry = state.entries.find((row) => cancellable(row, issueId, ticketId));
      const handoff = !ticketId && (await store.get('route-handoffs/' + issueId));
      if (![entry, handoff].some(Boolean)) return;
      state.entries = state.entries.filter((row) => row !== entry);
      const effect = handoff ? clearHandoff(handoff) : { expected: [], writes: [] };
      effect.expected.push(...(await holdConditions(issueId, generation)));
      return { result: true, ...effect };
    });
  }

  async function holdConditions(issueId, generation) {
    if (!generation) return [];
    const decision = await store.get('route-playback/' + issueId);
    assertStoreState(
      decision?.value.generation === generation,
      'BOSS_RUN_CANCELLED',
      'Playback changed before cancellation. Refresh the current route.'
    );
    return [{ key: decision.key, revision: decision.revision }];
  }

  function cancellable(row, issueId, ticketId) {
    return [row.issueId === issueId, !row.owner, !ticketId || row.id === ticketId].every(Boolean);
  }

  async function reconcile(session, isActive, startingSnapshot) {
    let current = startingSnapshot ?? (await snapshot());
    while (!(await reconcileSnapshot(current, session, isActive))) current = await snapshot();
    return current.value;
  }

  async function reconcileSnapshot(current, session, isActive) {
    const keep = [];
    const previous = JSON.stringify(current.value.entries);
    for (const entry of current.value.entries) {
      if (await retain(entry, session, isActive)) keep.push(entry);
    }
    const entries = keep.filter((entry) => !implicitRunRequest(entry));
    if (JSON.stringify(entries) === previous) return true;
    current.value.entries = entries;
    return save(current);
  }

  function retain(entry, session, isActive) {
    const localRunner = entry.runnerId === store.runnerId;
    if ([localRunner, entry.createdBy, entry.createdBy !== session].every(Boolean)) return false;
    if (!entry.session) return retainQueued(entry, session, isActive);
    if ([!localRunner, !entry.owner, entry.playbackGeneration, store.records.kind !== 'postgres'].every(Boolean))
      return true;
    return retainReservation(entry, [localRunner, entry.session !== session].every(Boolean), isActive);
  }

  function retainQueued(entry, session, isActive) {
    const local = entry.runnerId === store.runnerId && entry.createdBy === session;
    const waiting = [entry.kind === 'internal', entry.state === 'queued', !entry.owner].every(Boolean);
    return !local || !waiting || isActive(entry);
  }

  function retainReservation(entry, restarted, isActive) {
    if (!entry.owner) return preserveReservation(entry, restarted);
    if (entry.runnerId === store.runnerId) return !restarted && isActive(entry);
    return ownsRunClaim(entry);
  }

  function preserveReservation(entry, restarted) {
    if (!restarted && entry.reservedUntil > Date.now()) return true;
    delete entry.session;
    delete entry.reservedUntil;
    delete entry.reservation;
    delete entry.dispatchedAt;
    delete entry.waitStartedAt;
    entry.state = 'queued';
    entry.reason = 'Waiting for Run capacity.';
    return true;
  }

  async function ownsRunClaim(entry) {
    const { value } = await claimFor(entry.issueId);
    return sameOwner(value, entry.owner);
  }
  return {
    store,
    read,
    snapshot,
    find,
    has,
    configure,
    request,
    grant,
    noteWorkBatch,
    bind,
    transition,
    requeue,
    cancel,
    retireDelivered,
    reconcile,
  };
}
