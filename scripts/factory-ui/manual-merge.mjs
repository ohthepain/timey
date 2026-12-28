import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { listStoredIssues } from './issue-report-storage.mjs';
import { flowPullRequestNumber, deliveryTarget } from './flow-block-data.mjs';
import { flowWorkspace, publishedCandidate, flowTarget } from './flow-observer.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { batchBranchPrefix } from './boss-batches.mjs';
import { redactValue } from './activity.mjs';

const pageSize = 32;

function eligible(flows, flow) {
  if (!flow) return false;
  const number = flowPullRequestNumber(flow, flowWorkspace(flows.service, flow));
  if (!publishedCandidate(flow, number)) return false;
  return !String(deliveryTarget(flow).branch).startsWith(batchBranchPrefix);
}

function nextPage(root, after) {
  const ids = listStoredIssues(root).map((path) => basename(path, '.md'));
  const start = ids.findIndex((id) => id > after);
  const offset = Math.max(0, start);
  return ids.slice(offset, offset + pageSize);
}

function readCandidate(flows, id, target) {
  try {
    const row = flows.store.readForIssueList({ id }, target);
    if (row && !mergedDelivery(row)) return flows.store.readExisting({ id }, target);
  } catch (error) {
    warn(flows, id, error.message);
  }
}

function nextCandidate(flows, ids, recent) {
  const target = flowTarget(flows.service.root);
  for (const id of ids) {
    if (recent.includes(id)) continue;
    const flow = readCandidate(flows, id, target);
    if (eligible(flows, flow)) return flow;
  }
}

function pageCursor(ids, flow) {
  if (flow) return flow.issueId;
  return ids.length === pageSize ? ids.at(-1) : '';
}

function selectPage(flows, { after = '', recent = [] }, now) {
  const ids = nextPage(flows.service.root, after);
  const waiting = recent.filter((row) => row.at + 60_000 > now);
  const flow = nextCandidate(
    flows,
    ids,
    waiting.map((row) => row.id)
  );
  const cursor = { after: pageCursor(ids, flow), next: now + 15_000, recent: waiting };
  if (flow) waiting.push({ id: flow.issueId, at: now });
  return { flow, cursor };
}

async function reserve(flows, store, key, now) {
  const { revision, value } = (await store.get(key)) ?? { revision: null, value: {} };
  if (value.next > now) return;
  const { flow, cursor } = selectPage(flows, value, now);
  if (![cursor.after, value.after].some(Boolean)) return;
  await store.commit(randomUUID(), [{ key, revision }], [{ key, value: cursor }]);
  return flow;
}

async function available(flows, flow) {
  const id = flow.issueId;
  const stores = flows.service.projectStores;
  const [record, claim] = await stores.coordination.getMany(['flows/' + id, 'claims/' + id]);
  if ([claim, flows.active.has(id), !record].some(Boolean)) return false;
  if (record.value.revision !== flow.revision) {
    await stores.refresh({ issueIds: [id] });
    return false;
  }
  return flows.issues(id)[0]?.closed === false;
}

async function retryAfter(store, key, retryAt) {
  const { revision, value } = await store.get(key);
  if (value.next >= retryAt) return;
  await store.commit(randomUUID(), [{ key, revision }], [{ key, value: { ...value, next: retryAt, recent: [] } }]);
}

function warn(flows, id, message) {
  const observation = flows.deliveryObservations.get(id) ?? {};
  if (![message, observation.warning].some(Boolean)) return;
  observation.warning = message ? redactValue(message) + ' Factory will retry discovery automatically.' : undefined;
  flows.deliveryObservations.set(id, observation);
}

async function saveVerified(flows, flow, { pr, remoteError }, signal) {
  if ([signal.aborted, remoteError, !pr?.mergedAt].some(Boolean)) return;
  if (await available(flows, flow)) await flows.retainMerge(flows.selected(flow.issueId), flow, pr);
}

async function reconcile(flows, flow, key, signal) {
  const { issueId: id } = flow;
  flows.service.ownServer();
  if (!(await available(flows, flow))) return;
  const result = await flows.observer.discover(flow);
  if (result.remoteRetryAt) await retryAfter(flows.service.projectStores.coordination, key, result.remoteRetryAt);
  warn(flows, id, result.remoteError);
  await saveVerified(flows, flow, result, signal);
}

function stopped(flows, signal) {
  return [signal.aborted, flows.service.storeStatus?.unavailable, !flows.observer?.discover].some(Boolean);
}

export async function discoverManualMerge(flows, repository, signal) {
  if (stopped(flows, signal)) return;
  const store = flows.service.projectStores.coordination;
  const key = 'merge-discovery/' + repository.toLowerCase();
  const flow = await reserve(flows, store, key, Date.parse(store.now())).catch((error) => {
    if (error.code !== 'STORE_CONFLICT') throw error;
  });
  if (!flow) return;
  try {
    await reconcile(flows, flow, key, signal);
  } catch (error) {
    warn(flows, flow.issueId, error.message);
    throw error;
  }
}
