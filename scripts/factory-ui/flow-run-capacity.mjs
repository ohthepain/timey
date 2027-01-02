import { savedRoute, savedRoutes, restoreRoutes, currentRoute, retireRoute } from './route-handoff.mjs';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { issueDependencyWait } from './flow-issue-dependencies.mjs';
import { requiresIssueDependencies } from './flow-store.mjs';
import { bossRunQueue, transferableRoute } from './boss-run-queue.mjs';
import { storeUnavailable } from './stores/availability.mjs';
import { assertStoreState } from './stores/coordination.mjs';
import { redactValue } from './activity.mjs';

export class FlowRunCapacity {
  constructor(flows) {
    this.flows = flows;
    this.session = randomUUID();
    this.internalWaiters = new Set();
    this.pendingApprovals = new Set();
    this.slots = new Map();
    this.handoffs = new Map();
    this.closed = false;
  }

  queue() {
    const store = this.flows.service.projectStores?.coordination;
    return store && bossRunQueue(store);
  }

  async submit(intent, work, { wait = false, detached = false } = {}) {
    const queue = this.queue();
    if (!queue) return work();
    if (intent.kind === 'internal') return this.submitInternal(queue, intent, work);
    const ticket = await this.request(queue, intent);
    if (wait) return this.runWhenGranted(queue, ticket, work);
    return this.accept(queue, ticket, work, detached);
  }

  async submitInternal(queue, intent, work) {
    const id = randomUUID();
    this.internalWaiters.add(id);
    try {
      const ticket = await this.request(queue, { ...intent, id, createdBy: this.session });
      return await this.runWhenGranted(queue, ticket, work);
    } finally {
      this.internalWaiters.delete(id);
    }
  }

  async request(queue, intent) {
    const previous = this.handoffs.get(intent.issueId);
    const ticket = await queue.request(intent, previous);
    if (previous) {
      this.handoffs.delete(intent.issueId);
      if (this.slots.get(intent.issueId) === previous) this.slots.delete(intent.issueId);
    }
    return ticket;
  }

  async accept(queue, ticket, work, detached) {
    const slot = await this.grant(queue, ticket);
    if ([slot, !detached].every(Boolean)) return this.run(slot, work);
    if (slot) this.runInBackground(slot, work);
    this.notify();
    return { accepted: true, queued: !slot, issueId: ticket.issueId, blockId: ticket.blockId };
  }

  runInBackground(slot, work) {
    void this.run(slot, work).catch((error) => {
      if (error.code !== 'FACTORY_ADMISSION_PAUSED') this.flows.pause(slot.issueId, redactValue(error.message));
    });
  }

  async runWhenGranted(queue, ticket, work) {
    this.notify();
    while (!this.closed) {
      if (!(await this.keepWaiting(queue, ticket))) return;
      const slot = await this.grant(queue, ticket);
      const result = await this.tryGranted(slot, work);
      if (result) return result.value;
      await delay(2000, undefined, { ref: false });
    }
  }

  async keepWaiting(queue, ticket) {
    if (!(await queue.has(ticket))) return false;
    if ([ticket.kind === 'internal', this.paused()].every(Boolean)) {
      await queue.cancel(ticket.issueId, ticket.id);
      return false;
    }
    return true;
  }

  tryGranted(slot, work) {
    if (slot)
      return this.run(slot, work).then(
        (value) => ({ value }),
        (error) => this.deferredRun(error)
      );
  }

  deferredRun(error) {
    if (error.code !== 'FACTORY_ADMISSION_PAUSED') throw error;
  }

  async grant(queue, ticket) {
    const wait = await this.dependencyWait(ticket);
    if ([this.closed, this.paused() && !wait].some(Boolean)) return;
    const result = await queue.grant(ticket, this.session, wait);
    if (result === 'waiting') this.notify();
    else return result;
  }

  async dependencyWait(ticket) {
    const { dependencies = [] } = ticket;
    if (!['route', 'action', 'night'].includes(ticket.kind)) return;
    try {
      const issue = this.flows.selected(ticket.issueId);
      const flow = this.flows.read(issue);
      if (flow.merged) {
        await this.queue().retireDelivered(ticket.issueId);
        return { reason: 'This issue has merged.', dependencies };
      }
      return await this.prerequisites(ticket, issue, flow);
    } catch (error) {
      return {
        reason: 'Cannot check prerequisites. ' + redactValue(error.message),
        dependencies: null,
      };
    }
  }

  prerequisites(ticket, issue, flow) {
    if (checksDependencies(ticket, flow)) return issueDependencyWait(this.flows, issue, flow, { refresh: true });
  }
  async run(slot, work) {
    this.slots.set(slot.issueId, slot);
    this.notify();
    try {
      this.requireAdmission();
      return await work();
    } catch (error) {
      if ([error.dependencyWait, [slot.playbackGeneration, storeUnavailable(error)].every(Boolean)].some(Boolean)) {
        await this.requeue(slot, error.dependencyWait);
        return { accepted: true, queued: true, issueId: slot.issueId, blockId: slot.blockId };
      }
      if (error.code === 'FACTORY_ADMISSION_PAUSED') {
        await this.requeue(slot);
      }
      throw error;
    } finally {
      await this.releaseUnstarted(slot);
    }
  }

  async releaseUnstarted(slot) {
    if (!this.flows.active.get(slot.issueId)?.task && this.handoffs.get(slot.issueId) !== slot)
      await this.release(slot);
  }

  requireAdmission() {
    this.flows.service.serverControl?.allowNewBlock?.();
  }

  async requeue(slot, wait) {
    const queue = this.queue();
    await queue.requeue(slot, wait);
    this.slots.delete(slot.issueId);
    this.notify();
  }

  async release(slot) {
    if (!slot || this.slots.get(slot.issueId) !== slot) return;
    this.slots.delete(slot.issueId);
    try {
      await this.queue()?.transition(slot);
    } finally {
      this.notify();
    }
  }

  async retainHandoff(slot) {
    this.handoffs.set(slot.issueId, slot);
    await this.moveSlot(this.queue(), slot, 'handoff');
  }

  async releaseHandoff(issueId) {
    const slot = this.handoffs.get(issueId);
    if (!slot) return;
    this.handoffs.delete(issueId);
    await this.release(slot);
  }

  waitForInput(slot) {
    if (!slot?.batchTarget) return;
    return (slot.inputWait ??= this.moveSlot(this.queue(), slot, 'waiting', 'Waiting for issue input.'));
  }

  resumeInput(slot, signal) {
    if (!slot?.inputWait) return;
    return (slot.inputResume ??= this.resumeInputSlot(slot, signal).finally(() => delete slot.inputResume));
  }

  async resumeInputSlot(slot, signal) {
    await slot.inputWait;
    await this.resumeCheckpoint(this.queue(), slot, signal, 'Issue input answered.');
    delete slot.inputWait;
  }

  paused() {
    const control = this.flows.service.serverControl;
    return (control?.phase?.() ?? 'idle') !== 'idle';
  }

  notify() {
    this.flows.service.flowChanges?.notify('inbox');
  }

  async noteWorkBatch(slot, branch) {
    if (!slot || !branch) return;
    try {
      await this.queue()?.noteWorkBatch(slot, branch);
    } catch (error) {
      console.warn('Could not record the Boss batch in Run chat: ' + redactValue(error.message));
    }
  }

  async cancel(issueId) {
    const queue = this.queue();
    if (!queue) return false;
    if (!(await queue.cancel(issueId))) return false;
    this.notify();
    return true;
  }

  async checkpoint(slot, signal, reason, wait) {
    if (!slot) return wait();
    const queue = this.queue();
    const { storeOwner: owner, timing } = this.flows.active.get(slot.issueId) ?? {};
    await this.flows.service.projectStores.flushProgress(owner);
    await this.flows.store.flush(slot.issueId);
    await this.moveSlot(queue, slot, 'waiting', reason);
    await wait();
    signal.throwIfAborted();
    await this.resumeCheckpoint(queue, slot, signal, reason, timing);
  }

  async resumeCheckpoint(queue, slot, signal, reason, timing) {
    const finish = timing?.begin('run-resume-wait', { reason, runRequestId: slot.id });
    await this.moveSlot(queue, slot, 'queued', 'Ready to continue. Waiting for Run capacity.');
    while (!(await queue.grant(slot, this.session))) {
      await delay(2000, undefined, { signal, ref: false });
    }
    finish?.({ status: 'granted' });
    this.notify();
  }
  async moveSlot(queue, slot, state, reason) {
    assertStoreState(await queue.transition(slot, state, reason), 'BOSS_RUN_LOST', 'The active Run slot was lost.');
    this.notify();
  }
}

function checksDependencies(ticket, flow) {
  if (ticket.kind === 'night') return false;
  const block = flow.blocks.find(({ id }) => id === ticket.blockId);
  return ticket.kind === 'route' || (block && requiresIssueDependencies(block));
}

export function runnableTicket(capacity, entry, runner) {
  const { state, issueId, owner, createdBy, runnerId } = entry;
  return [
    state === 'queued',
    !owner,
    !createdBy,
    !capacity.pendingApprovals.has(entry.reviewedReportDigest),
    runnerId === runner || transferableRoute(entry),
    !capacity.slots.has(issueId),
    !capacity.flows.overnight.owns(issueId),
  ].every(Boolean);
}

export function pendingPublications(queue) {
  return queue.store.list('route-playback/', ({ value }) =>
    value.action === 'play' && value.pendingPublish === true ? value : undefined
  );
}

export async function pumpRunCapacity(capacity, startingSnapshot, routes, decisions) {
  const queue = capacity.queue();
  if ([!queue, capacity.closed].some(Boolean)) return;
  const { entries } = await queue.reconcile(
    capacity.session,
    (entry) =>
      entry.owner ? capacity.slots.get(entry.issueId)?.id === entry.id : capacity.internalWaiters.has(entry.id),
    startingSnapshot
  );
  for (const ticket of entries.filter((entry) => runnableTicket(capacity, entry, queue.store.runnerId))) {
    await dispatchTicket(queue, capacity, ticket);
  }
  await restoreRoutes(capacity.flows, routes ?? (await savedRoutes(queue.store)), entries);
  await recoverPending(capacity, queue, entries);
  await recoverPublications(capacity.flows, queue, entries, decisions);
  await reconcilePlayback(capacity.flows, queue, capacity.flows.autoplay);
}

function orphaned(flows, id, state) {
  return ![
    state.mode !== 'playing',
    flows.autoplay.get(id) !== state,
    flows.active.has(id),
    flows.pendingRoutes.has(id),
    flows.runCapacity.slots.has(id),
    flows.admittingRoute(id),
    flows.overnight.owns(id),
  ].some(Boolean);
}

async function hasContinuation(queue, id) {
  return (await savedRoute(queue.store, id)) || queue.find(id);
}

async function reconcilePlayback(flows, queue, autoplay = []) {
  const candidates = [...autoplay].filter(([id, state]) => orphaned(flows, id, state));
  for (const [id, state] of candidates) {
    const reserved = await hasContinuation(queue, id);
    if ([reserved, !orphaned(flows, id, state)].some(Boolean)) continue;
    flows.pause(id, 'No Run is reserved. Review the current route and choose Resume.');
    flows.runCapacity.notify();
  }
}

async function recoverPublications(flows, queue, entries, decisions) {
  const queued = new Set(entries.map((entry) => entry.issueId));
  for (const decision of decisions ?? (await pendingPublications(queue))) {
    if (queued.has(decision.issueId)) continue;
    await restoreSavedRoute(flows, queue, decision).catch((error) =>
      console.warn('Could not restore Publish playback: ' + redactValue(error.message))
    );
  }
}

async function restoreSavedRoute(flows, queue, decision) {
  const { issueId } = decision;
  if (
    [
      flows.active.has(issueId),
      flows.pendingRoutes?.has(issueId),
      flows.runCapacity.slots.has(issueId),
      flows.runCapacity.paused(),
      flows.runCapacity.closed,
    ].some(Boolean)
  )
    return;
  if (await queue.store.get('claims/' + issueId)) return;
  await flows.restoreRoute(decision);
}

async function recoverPending(capacity, queue, entries) {
  for (const [id, handoff] of [...(capacity.flows.pendingRoutes ?? [])]) {
    if (
      [
        handoff.starting,
        capacity.flows.admittingRoute(id),
        capacity.paused(),
        capacity.slots.has(id),
        capacity.flows.overnight.owns(id),
        entries.some((entry) => entry.issueId === id),
      ].some(Boolean)
    )
      continue;
    await recoverRoute(capacity, queue, id, handoff).catch((error) => {
      if (capacity.flows.pendingRoutes.get(id) === handoff)
        capacity.flows.deferRouteHandoff(id, 'Cannot check admission. ' + error.message);
    });
  }
}
async function recoverRoute(capacity, queue, id, handoff) {
  const { flows } = capacity;
  await flows.service.projectStores.refresh({ issueIds: [id] });
  const claim = await queue.store.get('claims/' + id);
  if (
    [
      flows.pendingRoutes.get(id) !== handoff,
      handoff.starting,
      flows.active.has(id),
      flows.admittingRoute(id),
      capacity.closed,
    ].some(Boolean)
  )
    return;
  if (claim) return flows.pause(id, 'Review the existing issue claim before resuming the route.');
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const valid = await currentRoute(queue.store, flow, handoff);
  if (
    [flows.pendingRoutes.get(id) !== handoff, handoff.starting, flows.admittingRoute(id), capacity.closed].some(Boolean)
  )
    return;
  return resumeConfirmedRoute(flows, id, handoff, flow, [valid, !issue.closed].every(Boolean));
}
function resumeConfirmedRoute(flows, id, handoff, flow, valid) {
  const source = flow.blocks.find((block) => block.id === handoff.blockId);
  const attempt = source?.attempts.at(-1) ?? {};
  if ([!valid, attempt.id !== handoff.attemptId, attempt.invalidatedAt, attempt.status !== 'completed'].some(Boolean)) {
    flows.pause(id, 'Work changed. Review the saved attempt before resuming the route.');
    return retireRoute(flows.runCapacity.queue().store, id, handoff, flows.autoplay.get(id));
  }
  return flows.continueRoute(id, handoff);
}

async function dispatchTicket(queue, capacity, ticket) {
  if ([capacity.closed, capacity.paused()].some(Boolean)) return;
  let slot;
  try {
    await capacity.flows.service.projectStores.refresh({ issueIds: [ticket.issueId] });
    slot = await capacity.grant(queue, ticket);
  } catch (error) {
    console.warn('Could not dispatch queued issue ' + ticket.issueId + ': ' + redactValue(error.message));
    return;
  }
  if (!slot) return;
  capacity.runInBackground(slot, () => capacity.flows.resumeRunRequest(slot));
}
