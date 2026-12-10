function matchesBlock(block, saved) {
  return block.id === saved.id && block.kind === saved.kind;
}

function confirmedCreation({ value: operation = {} } = {}, issueId) {
  const { id, kind, status, input } = operation;
  if ([id === 'create-' + issueId, kind === 'create-issue', status === 'confirmed'].every(Boolean)) return input?.flow;
}

function matchesBatchRoute({ issueId, bossBatch, blocks = [] } = {}, flow, merge) {
  const [, savedMerge] = blocks;
  return [
    issueId === flow.issueId,
    bossBatch === flow.bossBatch,
    blocks.map(({ kind }) => kind).join('/') === 'request/merge/close',
    savedMerge?.id === merge.id,
  ].every(Boolean);
}

function originalFinish(receipt, attempt) {
  const result = receipt.input.result;
  return [
    receipt.id === 'finish-' + attempt.id,
    attempt.endedAt,
    result?.status === attempt.status,
    [undefined, attempt.id].includes(result?.id),
  ].every(Boolean);
}

function restoredRequest(saved, retained = {}) {
  return {
    ...saved,
    ...retained,
    after: saved.after,
    data: { ...saved.data, runRetro: retained.data?.runRetro ?? saved.data.runRetro },
  };
}

function restoredBlocks(flow, [request, mergeNode, close], merge, attempt) {
  const current = [...flow.blocks, ...(flow.retiredBlocks ?? [])];
  const find = (saved) => current.find((block) => matchesBlock(block, saved));
  const retainedRequest = find(request);
  const retainedClose = find(close);
  const retro = flow.blocks.find(({ id, kind }) => id === 'closure-retro' && kind === 'retro');
  const retained = [retainedRequest, merge, retainedClose, retro];
  const blocks = [
    restoredRequest(request, retainedRequest),
    { ...merge, after: mergeNode.after, attempts: merge.attempts.map((entry) => restoreAttempt(entry, attempt)) },
    { ...close, ...retainedClose, after: close.after },
    ...(retro ? [{ ...retro, after: [close.id] }] : []),
  ];
  const retiredBlocks = [...(flow.retiredBlocks ?? []), ...flow.blocks].filter((block) => !retained.includes(block));
  return { blocks, retiredBlocks };
}

function restoreAttempt(entry, original) {
  if (entry !== original) return entry;
  const { invalidatedAt, ...attempt } = entry;
  return attempt;
}

function diversionInvalidatedMerge(request, merge) {
  return request?.attempts.some((attempt) =>
    [
      attempt.status === 'completed',
      attempt.artifacts?.values?.type === 'investigation',
      merge.endedAt <= attempt.startedAt,
      attempt.startedAt <= merge.invalidatedAt,
      merge.invalidatedAt <= attempt.endedAt,
    ].every(Boolean)
  );
}

function needsRouteRestoration(flow, merge, attempt) {
  return [attempt.invalidatedAt, !flow.blocks.includes(merge)].some(Boolean);
}

function mergeReplaced(flow, merge, attempt, diversion) {
  return [attempt.cancelledByEdit, [needsRouteRestoration(flow, merge, attempt), !diversion].every(Boolean)].some(
    Boolean
  );
}

export async function restoredBossMergeRoute(stores, flow, merge, attempt, receipt) {
  if (!originalFinish(receipt, attempt))
    return { reason: 'The saved finish receipt does not match the retained Boss Merge attempt.' };
  const request = flow.blocks.find(({ kind }) => kind === 'request');
  if (!request) return { reason: 'The saved Boss batch Request could not be found.' };
  const diversion = diversionInvalidatedMerge(request, attempt);
  if (mergeReplaced(flow, merge, attempt, diversion))
    return { reason: 'The original Boss Merge attempt is no longer current.' };
  return restoreBatchFlow(stores, flow, merge, attempt, request, diversion);
}

async function restoreBatchFlow(stores, flow, merge, attempt, request, diversion) {
  if ([!diversion, request.data.fields].every(Boolean)) return {};
  const creation = await stores.coordination.get('operations/create-' + flow.issueId);
  const saved = confirmedCreation(creation, flow.issueId);
  if (!matchesBatchRoute(saved, flow, merge))
    return { reason: 'The original Boss batch route could not be verified against its creation receipt.' };
  if (!diversion) return { flow: restoreBatchRequestFields(flow, request, saved.blocks[0]) };
  const { routeType, definition } = saved;
  return { flow: { ...flow, ...restoredBlocks(flow, saved.blocks, merge, attempt), routeType, definition } };
}

function restoreBatchRequestFields(flow, request, original) {
  const blocks = flow.blocks.map((block) =>
    block === request ? { ...block, data: { ...block.data, fields: original.data.fields } } : block
  );
  return { ...flow, blocks };
}
