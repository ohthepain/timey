import { join } from 'node:path';
import { fileGeneration } from './file-read-cache.mjs';
import { flowWorkspace } from './flow-observer.mjs';
import { openAiOperator } from './openai-operator.mjs';
import { captureFlowGenerations, readSnapshot } from './stores/snapshots.mjs';

function busy(service, id) {
  return [
    service.storeStatus?.unavailable,
    service.pendingIssueDeletions?.size,
    service.flows.active.has(id),
    service.issueChats?.active?.has(id),
    fileGeneration(join(service.root, '.issues/store-runtime/pending-flows', id + '.json')),
  ].some(Boolean);
}

function generation(service, id) {
  if (busy(service, id)) return null;
  const snapshot = readSnapshot(service.root);
  if (!snapshot || snapshot.claims?.some((claim) => claim.issueId === id)) return null;
  return { snapshot, flow: captureFlowGenerations(service.root, [id]).get(id) };
}

function unchanged(before, after) {
  return after && before.snapshot === after.snapshot && before.flow === after.flow;
}

function reusable(result, id) {
  if (result.issue?.id !== id) return false;
  return ![
    result.issue.localOwner,
    result.issue.status === 'running',
    result.masterRun?.status === 'running',
    result.runRequest,
    result.closureBusy,
    result.sharedQueueWarning,
    result.annotationsWarning,
  ].some(Boolean);
}

function remember(entries, key, service, before, result) {
  const id = result.issue.id;
  const checkout = flowWorkspace(service, result.flow)?.checkout;
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > 2 * 1024 * 1024) return;
  if (entries.size >= 8) entries.delete(entries.keys().next().value);
  entries.set(key, { ...before, id, checkout, json, expires: performance.now() + 10000 });
}

function selectionKey(id) {
  const operator = openAiOperator.getStore();
  return JSON.stringify([operator?.operatorId, operator?.browserId, id]);
}

function current(hit, before) {
  return hit && hit.expires > performance.now() && unchanged(hit, before);
}

function replay(service, id, hit) {
  const result = JSON.parse(hit.json);
  service.flowChanges.checkout(id, hit.checkout, result.masterRun?.masterId);
  return result;
}

function eligible(id, options) {
  return options.selectedOnly && !options.refresh && /^[\w-]{1,200}$/.test(id ?? '');
}

async function selected(service, entries, id, before, load) {
  const key = selectionKey(id);
  const hit = entries.get(key);
  if (current(hit, before)) return replay(service, id, hit);
  entries.delete(key);
  const result = await load();
  if (reusable(result, id) && unchanged(before, generation(service, id))) {
    remember(entries, key, service, before, result);
  }
  return result;
}

// Only the hosted HTTP display uses these snapshots. Actions always build their own view.
export function selectedFlowViews(service) {
  let entries = new Map();

  function invalidate(id) {
    // A read started before the change must not refill the new cache.
    entries = id ? new Map([...entries].filter(([, entry]) => entry.id !== id)) : new Map();
  }

  function read(id, options) {
    const load = () => service.flows.view(id, options);
    if (options.refresh) invalidate();
    if (!eligible(id, options)) return load();
    const before = generation(service, id);
    if (!before) {
      invalidate(id);
      return load();
    }
    return selected(service, entries, id, before, load);
  }
  return { read, invalidate };
}
