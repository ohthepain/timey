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

function reusable({ environment = {}, ...result }, id) {
  if (result.issue?.id !== id) return false;
  return ![
    environment.checkoutPending,
    result.issue.localOwner,
    result.issue.status === 'running',
    result.masterRun?.status === 'running',
    result.runRequest,
    result.closureBusy,
    result.sharedQueueWarning,
    result.annotationsWarning,
  ].some(Boolean);
}

function remember(entries, key, before, result) {
  const id = result.issue.id;
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > 2 * 1024 * 1024) return;
  if (entries.size >= 8) entries.delete(entries.keys().next().value);
  entries.set(key, { ...before, id, json, expires: performance.now() + 10000 });
}

function selectionKey(id) {
  const operator = openAiOperator.getStore();
  return JSON.stringify([operator?.operatorId, operator?.browserId, id]);
}

function current(hit, before) {
  return hit && hit.expires > performance.now() && unchanged(hit, before);
}

function indexRead(id, options) {
  return !id && !options.refresh && !options.requestOnly && !options.sidebarOnly;
}

function eligible(id, options) {
  return options.selectedOnly && !options.refresh && /^[\w-]{1,200}$/.test(id ?? '');
}

async function selected(service, entries, id, before, load) {
  const key = selectionKey(id);
  const hit = entries.get(key);
  if (current(hit, before)) return JSON.parse(hit.json);
  entries.delete(key);
  const result = await load();
  if (reusable(result, id) && unchanged(before, generation(service, id))) {
    remember(entries, key, before, result);
  }
  return result;
}

// Only the hosted HTTP display uses these snapshots. Actions always build their own view.
export function selectedFlowViews(service) {
  let entries = new Map();
  let project;
  let listed;

  function listedIssue(id, snapshot) {
    const index = listed?.inputs.index;
    return index?.snapshot === snapshot && index.ids.has(id);
  }
  function selectionInputs(id, snapshot) {
    // An open list can outlive the current project settings. Its projection
    // is safe only while the inspector is waiting for its live checkout.
    return listedIssue(id, snapshot) && useListedInputs(id) ? listed.inputs : inputs();
  }
  function useListedInputs(id) {
    return (
      listed.key === selectionKey(null) &&
      listed.until > performance.now() &&
      service.flows.observer.needsCheckout?.(id)
    );
  }
  async function readIndex(id, options) {
    const displayInputs = inputs();
    const result = await service.flows.view(id, { ...options, displayInputs });
    if (project?.inputs === displayInputs) listed = { ...project, until: performance.now() + 60000 };
    return result;
  }

  function inputs() {
    const key = selectionKey(null);
    if (!project || project.key !== key || project.expires <= performance.now())
      project = { key, expires: performance.now() + 10000, inputs: {} };
    return project.inputs;
  }

  function invalidate(id) {
    if (!id) {
      listed = undefined;
      project = undefined;
      service.flows?.observer?.invalidateDisplay?.();
    }
    // A read started before the change must not refill the new cache.
    entries = id ? new Map([...entries].filter(([, entry]) => entry.id !== id)) : new Map();
  }

  function read(id, options, response) {
    if (options.refresh) invalidate();
    const load = () => service.flows.view(id, options);
    if (indexRead(id, options)) return readIndex(id, options);
    if (!eligible(id, options)) return load();
    return readSelection(id, options, response);
  }
  async function readSelection(id, options, response) {
    const before = generation(service, id);
    if (!before) {
      invalidate(id);
      return service.flows.view(id, options);
    }
    const result = await selected(service, entries, id, before, () =>
      service.flows.view(id, { ...options, displayInputs: selectionInputs(id, before.snapshot) })
    );
    // Installing recursive checkout watchers can block the first response on network storage.
    if (result.flow) {
      const checkout = flowWorkspace(service, result.flow)?.checkout;
      response.once('finish', () => service.flowChanges.checkout(id, checkout, result.masterRun?.masterId));
    }
    return result;
  }
  return { read, invalidate };
}
