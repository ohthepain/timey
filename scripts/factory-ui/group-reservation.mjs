import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { requireThat } from './common.mjs';
import { createCoordination, sameOwner, validIdentity } from './stores/coordination.mjs';
import { openRecordStore } from './stores/providers.mjs';
import { readStoreConfig } from './stores/config.mjs';

const journalKey = (id) => 'grouping/' + validIdentity(id);
const claimKey = (id) => 'claims/' + validIdentity(id);
const manifestKey = (op) => 'group-contributions/' + op.children[0].id + '/' + op.operationId;
const condition = ({ key, revision }) => ({ key, revision });
const stale = 'Grouping ownership changed. Refresh and review the current operation.';
const localDirectory = '.issues/group-reservations';

async function coordinator({ root, projectStores }) {
  if (projectStores) return projectStores.coordination;
  const records = await openRecordStore(
    { id: 'grouping', kind: 'files', directory: localDirectory },
    { root, projectId: 'local', inlinePayloads: true }
  );
  return createCoordination(records, { runnerId: root });
}

export async function groupingClaim(service, id) {
  if (!service.projectStores && !existsSync(join(service.root, localDirectory))) return;
  const claim = await (await coordinator(service)).get(claimKey(id));
  return claim?.value?.groupingId;
}

function owner(op, issueId) {
  return {
    issueId,
    attemptId: 'group-' + op.operationId,
    groupingId: op.operationId,
    token: op.token,
    runnerId: op.runner,
    acquiredAt: op.at,
  };
}

function subjects(op) {
  return [...op.children.map((c) => c.id), op.receipt.id];
}

function reservations(op, release = false) {
  return subjects(op).map((id) => ({ key: claimKey(id), value: release ? null : owner(op, id) }));
}

async function checkedClaims(store, op) {
  const records = await store.getMany(subjects(op).map(claimKey));
  for (const [i, record] of records.entries()) requireThat(sameOwner(record?.value, owner(op, subjects(op)[i])), stale);
  return records.map(condition);
}

export async function beginGrouping(flows, operation) {
  const store = await coordinator(flows.service);
  const key = journalKey(operation.operationId);
  const runner = store.runnerId;
  const config = readStoreConfig(flows.service.root);
  const op = {
    ...operation,
    runner,
    origin: runner,
    project: config.projectId,
    shared: config.mode === 'remote',
    token: randomUUID(),
    at: store.now(),
    pendingCleanup: [],
  };
  const writes = [{ key, value: op }, ...reservations(op)];
  await store.commit(
    randomUUID(),
    writes.map(({ key }) => ({ key, revision: null })),
    writes
  );
  return openGrouping(flows, op.operationId, op.token);
}

export async function openGrouping(flows, id, token) {
  const store = await coordinator(flows.service);
  const key = journalKey(id);
  const record = await store.get(key);
  requireThat(record?.value?.children, 'This grouping operation has finished or is unavailable.');
  const op = record.value;
  requireThat(token === undefined || token === op.token, stale);
  return new GroupReservation(flows, store, record);
}

class GroupReservation {
  constructor(flows, store, record) {
    this.flows = flows;
    this.store = store;
    this.record = record;
    this.op = structuredClone(record.value);
  }
  owner(id) {
    return owner(this.op, id);
  }
  async guard() {
    const current = await this.store.get(this.record.key);
    requireThat(current?.revision === this.record.revision, stale);
    return checkedClaims(this.store, this.op);
  }
  async commit(value, writes = [], expected = []) {
    const { key, revision } = this.record;
    const result = await this.store.commit(randomUUID(), [{ key, revision }, ...expected], [{ key, value }, ...writes]);
    this.record = result.records.find((r) => r.key === key);
  }
  async take(token, recovery) {
    const { op, store } = this;
    requireThat(token === op.token, stale);
    const expected = await this.guard();
    requireThat(
      op.shared || store.runnerId === op.origin,
      'Return to the original runner to recover this local grouping.'
    );
    requireThat(readStoreConfig(this.flows.service.root).projectId === op.project, 'Reconnect the original project.');
    requireThat(['retry', 'restore'].includes(recovery), 'Choose Retry grouping or Restore original work.');
    requireThat(recovery === 'restore' || !op.restoring, 'Finish restoring this group.');
    requireThat(recovery === 'retry' || op.workMode === 'preserve', 'Discarded work cannot be restored.');
    op.token = randomUUID();
    op.runner = store.runnerId;
    op.restoring = recovery === 'restore';
    op.at = store.now();
    delete op.error;
    await this.commit(op, reservations(op), expected);
  }
  async progress(stage, id) {
    this.op.stage = stage;
    await this.commit(this.op);
    await this.flows.groupingBoundary?.(stage, id);
  }
  async retain(child, manifest) {
    const key = manifestKey(this.op);
    const prior = await this.store.get(key);
    const contributions = [...(prior ? prior.value.contributions : []), manifest];
    await this.guard();
    child.integrity = manifest.integrity;
    child.status = 'Preserved';
    await this.commit(this.op, [{ key, value: { contributions } }], [{ key, revision: prior ? prior.revision : null }]);
    await this.flows.groupingBoundary?.('preserved', child.id);
  }
  async manifests() {
    const entries = this.op.children.filter((child) => child.integrity);
    const record = await this.store.get(manifestKey(this.op));
    const contributions = record?.value.contributions ?? [];
    requireThat(
      entries.length === contributions.length,
      'Missing preserved contributions. Reconnect the original store.'
    );
    for (const [i, entry] of entries.entries())
      requireThat(entry.integrity === contributions[i].integrity, 'Changed manifest for ' + entry.title);
    return contributions;
  }
  async release(result) {
    const { op } = this;
    const expected = await this.guard();
    const manifest = await this.store.get(manifestKey(op));
    const retired = manifest ? [{ key: manifest.key, value: null }] : [];
    if (manifest) expected.push(condition(manifest));
    await this.commit(
      { identity: op.receipt.identity, masterId: op.receipt.id, result, pendingCleanup: op.pendingCleanup },
      [...reservations(op, true), ...retired],
      expected
    );
    await this.flows.service.projectStores?.refresh({ issueIds: subjects(op) });
  }
}

export async function groupingStatus(flows, id) {
  const operationId = await groupingClaim(flows.service, id);
  if (!operationId) return null;
  const { op } = await openGrouping(flows, operationId);
  const children = op.children.map(({ id, title, status }) => ({ id, title, status }));
  return {
    operationId,
    token: op.token,
    children,
    pendingCleanup: op.pendingCleanup,
    error: op.error || 'Last saved step: ' + op.stage,
    canRetry: !op.restoring,
    canRestore: op.workMode === 'preserve',
  };
}
