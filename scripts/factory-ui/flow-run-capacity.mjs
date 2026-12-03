import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bossRunQueue } from './boss-run-queue.mjs';
import { assertStoreState } from './stores/coordination.mjs';
import { redactValue } from './activity.mjs';

const runQueueMarker = (root) => join(root, '.issues/boss-run-started');

export function runQueueStarted(root) {
  return existsSync(runQueueMarker(root));
}

function markRunQueueStarted(root) {
  if (!runQueueStarted(root)) writeFileSync(runQueueMarker(root), '');
}

export class FlowRunCapacity {
  constructor(flows) {
    this.flows = flows;
    this.session = randomUUID();
    this.slots = new Map();
    this.closed = false;
  }

  queue() {
    const store = this.flows.service.projectStores?.coordination;
    return store && bossRunQueue(store);
  }

  async submit(intent, work, { wait = false, detached = false } = {}) {
    const queue = this.queue();
    if (!queue) return work();
    markRunQueueStarted(this.flows.service.root);
    const ticket = await queue.request({ ...intent, ...(intent.kind === 'internal' && { createdBy: this.session }) });
    if (wait) return this.runWhenGranted(queue, ticket, work);
    return this.accept(queue, ticket, work, detached);
  }

  async accept(queue, ticket, work, detached) {
    const slot = await queue.grant(ticket, this.session);
    if (slot && !detached) return this.run(slot, work);
    if (slot) this.runInBackground(slot, work);
    this.notify(ticket.issueId);
    return { accepted: true, queued: !slot, issueId: ticket.issueId, blockId: ticket.blockId };
  }

  runInBackground(slot, work) {
    void this.run(slot, work).catch((error) => this.flows.pause(slot.issueId, redactValue(error.message)));
  }

  async runWhenGranted(queue, ticket, work) {
    while (!this.closed) {
      if (!(await queue.has(ticket))) return;
      const slot = await queue.grant(ticket, this.session);
      if (slot) return this.run(slot, work);
      this.notify(ticket.issueId);
      await delay(2000, undefined, { ref: false });
    }
  }

  async run(slot, work) {
    this.slots.set(slot.issueId, slot);
    this.notify(slot.issueId);
    try {
      return await work();
    } finally {
      if (!this.flows.active.get(slot.issueId)?.task) await this.release(slot);
    }
  }

  async release(slot) {
    if (!slot || this.slots.get(slot.issueId) !== slot) return;
    this.slots.delete(slot.issueId);
    try {
      await this.queue()?.transition(slot);
    } finally {
      this.notify(slot.issueId);
    }
  }

  notify(issueId) {
    this.flows.service.flowChanges?.notify('flow', issueId);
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
    this.notify(issueId);
    return true;
  }

  async checkpoint(slot, signal, reason, wait) {
    if (!slot) return wait();
    const queue = this.queue();
    const owner = this.flows.active.get(slot.issueId)?.storeOwner;
    await this.flows.service.projectStores.flushProgress(owner);
    await this.flows.store.flush(slot.issueId);
    await this.moveSlot(queue, slot, 'waiting', reason);
    await wait();
    signal.throwIfAborted();
    await this.moveSlot(queue, slot, 'queued', 'Ready to continue. Waiting for Run capacity.');
    while (!(await queue.grant(slot, this.session))) {
      await delay(2000, undefined, { signal, ref: false });
    }
    this.notify(slot.issueId);
  }
  async moveSlot(queue, slot, state, reason) {
    assertStoreState(await queue.transition(slot, state, reason), 'BOSS_RUN_LOST', 'The active Run slot was lost.');
    this.notify(slot.issueId);
  }
}

function runnableTicket(capacity, { state, issueId, owner, createdBy, runnerId }, runner) {
  return [
    state === 'queued',
    !owner,
    !createdBy,
    runnerId === runner,
    !capacity.slots.has(issueId),
    !capacity.flows.overnight.owns(issueId),
  ].every(Boolean);
}

export async function pumpRunCapacity(capacity, startingSnapshot) {
  const queue = capacity.queue();
  if (!queue || capacity.closed) return;
  const { entries } = await queue.reconcile(
    capacity.session,
    (entry) => capacity.slots.get(entry.issueId)?.id === entry.id,
    startingSnapshot
  );
  for (const ticket of entries.filter((entry) => runnableTicket(capacity, entry, queue.store.runnerId))) {
    await dispatchTicket(queue, capacity, ticket);
  }
}

async function dispatchTicket(queue, capacity, ticket) {
  if (capacity.closed) return;
  const slot = await queue.grant(ticket, capacity.session);
  if (!slot) return;
  capacity.runInBackground(slot, async () => {
    await capacity.flows.service.projectStores.refresh({ issueIds: [ticket.issueId] });
    return capacity.flows.resumeRunRequest(ticket);
  });
}
