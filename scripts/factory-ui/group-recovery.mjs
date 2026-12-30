import { transitionGroupEvidence } from './stores/flow-evidence.mjs';
import { invalidateBlocks } from './flow-block-data.mjs';
import { existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { digest, requireThat, writeJson } from './common.mjs';
import {
  inspectContribution,
  preserveContribution,
  verifyContribution,
  restoreContribution,
  readContributionFile,
} from './group-contribution.mjs';
import { beginGrouping, openGrouping } from './group-reservation.mjs';
import { changedMetadata, updateStoredIssueMetadata, storedIssuePath } from './issue-report-storage.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { resetDiscardedWork } from './stores/discard-work.mjs';
import { groupChildren } from './issue-group.mjs';
import { mergedDelivery } from './merged-issue.mjs';

export async function reviewPreservation(flows, candidates, grouping) {
  if (grouping.sequential || !candidates.some((c) => c.rewind === 'confirm')) return;
  const inspections = [];
  const children = [];
  for (const candidate of candidates) {
    const { id, title, previousState: state } = candidate;
    const info = await reviewChild(flows, candidate);
    inspections.push(info);
    children.push({ title, state, ...info });
  }
  grouping.inspections = inspections;
  return { children, baseline: candidates[0].targetBranch };
}

function receiptPath({ flows, op }) {
  return join(flows.store.directory, 'captures', op.operationId + '.json');
}

function storeOwner(session, id) {
  if (session.flows.service.projectStores) return session.owner(id);
}

function current(session, child) {
  const { flows, op } = session;
  const issue = flows.selected(child.id);
  const flow = flows.read(issue);
  requireThat(
    [child.reportHash, child.attaching].includes(digest(issue.content)),
    'Reconcile changes to ' + child.title + ' before continuing.'
  );
  const master = flows.groups.masterId(child.id);
  requireThat(!master || master === op.receipt.id, 'A different master now owns ' + child.title);
  requireThat(!mergedDelivery(flow) && !issue.closed, 'Reconcile merged or closed work for ' + child.title);
  flows.groups.requireCandidateIdle(issue, flow, []);
  return { issue, flow };
}

function checkOriginal(child, issue, flow) {
  requireThat(
    flow.revision === child.flowRevision && [child.reportHash, child.attaching].includes(digest(issue.content)),
    child.title + ' changed. Review grouping again.'
  );
}

async function inspectAgain(session, child, issue, flow) {
  const info = await inspectContribution(session.flows, issue, flow, storeOwner(session, issue.id));
  requireThat(!info.blockers.length, info.blockers.join(' '));
  requireThat(
    inputDigest(child.inspection) === inputDigest(info),
    child.title + ' changed. Restore the originals and review grouping again.'
  );
}

async function preserveAll(session) {
  const { flows, op } = session;
  for (const child of op.children) {
    if (child.integrity) continue;
    const { issue, flow } = current(session, child);
    checkOriginal(child, issue, flow);
    if (child.rewind !== 'confirm') continue;
    requireThat(op.runner === op.origin, 'Finish preserving ' + child.title + ' on its original runner.');
    await inspectAgain(session, child, issue, flow);
    await session.guard();
    const manifest = await preserveContribution(flows, issue, flow, child.inspection, op.operationId);
    await session.retain(child, manifest);
  }
}

async function verifyAll(session) {
  const manifests = await session.manifests();
  for (const manifest of manifests) {
    try {
      await verifyContribution(session.flows, manifest);
    } catch (error) {
      throw Error(manifest.id + ' could not be reconstructed: ' + error.message, { cause: error });
    }
  }
  return manifests;
}

function resetBy(flow, op) {
  return flow.discarded?.id === op.operationId || flow.discardedWork?.id === inputDigest(op.operationId).slice(0, 12);
}

async function validateChild(session, child) {
  const { op } = session;
  const { issue, flow } = current(session, child);
  if (resetBy(flow, op)) {
    checkResetRevision(child, flow);
    return;
  }
  if (flow.discarding?.id === op.operationId) {
    requireThat(flow.revision === child.flowRevision + 1, 'The pending rewind changed.');
    return;
  }
  checkOriginal(child, issue, flow);
  await inspectLocal(session, child, issue, flow);
}

async function inspectLocal(session, child, issue, flow) {
  if (child.integrity && session.op.runner === session.op.origin) await inspectAgain(session, child, issue, flow);
}
function confirmedBasis(input, id) {
  return input.confirmedRewinds?.find((item) => item.issueId === id)?.basis;
}
async function rewind(session, child) {
  const { flows, op } = session;
  await validateChild(session, child);
  const { issue, flow } = current(session, child);
  if (resetBy(flow, op)) return flow;
  const owner = storeOwner(session, child.id);
  await session.guard();
  if (child.rewind === 'request')
    return flows.store.save(resetDiscardedWork(flow, op.operationId), flow.revision, { owner });
  const foreign = op.origin !== op.runner;
  requireThat(!foreign || child.integrity, 'Resume destructive discard on its original runner.');
  const guard = async () => {
    await session.guard();
    if (!child.integrity || foreign || !existsSync(child.inspection.worktree)) return;
    const original = { ...flow, revision: child.flowRevision };
    delete original.discarding;
    await inspectAgain(session, child, issue, original);
    await session.guard();
  };
  return flows.rewindIssueRun(issue, flow, {
    grouping: true,
    basis: confirmedBasis(op.input, issue.id),
    reservation: { owner, foreign, operationId: op.operationId, preserve: Boolean(child.integrity), guard },
  });
}

export async function prepareReserved(session) {
  const { op } = session;
  if (op.workMode === 'preserve' && !op.verified) await preserveAll(session);
  const manifests = await verifyAll(session);
  for (const child of op.children) await validateChild(session, child);
  op.verified = true;
  await session.progress('verified');
  await resetChildren(session, manifests);
  return manifests;
}
async function resetChildren(session, manifests) {
  for (const child of session.op.children.filter((item) => item.rewind && !item.resetRevision)) {
    const reset = await rewind(session, child);

    await session.flows.groupingBoundary?.('after-reset', child.id);
    await transferFiles(
      session,
      manifests.find((m) => m.id === child.id),
      false
    );

    child.resetRevision = reset.revision;
    child.status = child.integrity ? 'Preserved and rewound' : 'Rewound';
    await session.progress('rewound', child.id);
  }
}

async function saveReport(session, issue, changes) {
  const { service } = session.flows;
  await session.guard();
  const stores = service.projectStores;
  if (!stores) return updateStoredIssueMetadata(service.root, issue, changes);
  const current = await stores.readIssue(issue.id);
  requireThat(current.report === issue.content, 'Issue report changed. Reconcile before continuing.');
  const owner = session.owner(issue.id);
  await stores.saveIssue({
    issueId: issue.id,
    expectedRevision: current.revision,
    report: changedMetadata(issue, changes),
    owner,
    operationId: inputDigest([owner, changes]),
  });
  await stores.refresh({ issueIds: [issue.id] });
}

async function createMaster(session, manifests) {
  const { flows, op } = session;
  const { receipt, input } = op;
  const id = receipt.id;
  await session.progress('before-master');
  await session.guard();
  const flow = { ...receipt.flow, groupingOperation: op.operationId, pendingGroupingCleanup: op.pendingCleanup };
  if (manifests.length) flow.preservedContributions = manifests;
  const prepared = { ...receipt, flow };
  const path = receiptPath(session);
  const stores = flows.service.projectStores;
  if (stores) await flows.captureStoredIssue(input, path, prepared, receipt, session.owner(id));
  else await flows.resumeCapture({ input, receiptPath: path, identity: receipt.identity, prepared, publish: () => {} });
  await flows.groupingBoundary?.('created', id);
  await verifyMaster(session, manifests);
  return finishAttachments(session);
}
async function verifyMaster(session, manifests) {
  const { flows, op } = session;
  const id = op.receipt.id;

  const master = flows.selected(id);
  const saved = flows.read(master);
  requireThat(saved.groupingOperation === op.operationId, 'Another operation owns this master.');
  requireThat(
    inputDigest(groupChildren(master).map((c) => c.id)) === inputDigest(op.children.map((c) => c.id)),
    'The master membership changed.'
  );
  requireThat(
    inputDigest(saved.preservedContributions ?? []) === inputDigest(manifests),
    'The master contribution manifest changed.'
  );
  for (const manifest of saved.preservedContributions ?? []) await verifyContribution(flows, manifest);
  await session.progress('transferred');
}
async function finishAttachments(session) {
  const { flows, op } = session;
  const id = op.receipt.id;

  for (const child of op.children) {
    const { issue } = current(session, child);
    if (issue.state !== 'backlog') {
      const changes = { state: 'backlog', updated: op.receipt.metadata.created };
      child.attaching = digest(changedMetadata(issue, changes));
      await session.progress('attaching', child.id);
      await saveReport(session, issue, changes);
    }
    child.status = 'Attached';
    await session.progress('attached', child.id);
  }
  await session.release('created');
  flows.service.sharedIssues?.capture(id, 'Issue created');
  return { issueId: id };
}

async function detachMaster(session) {
  const { flows, op } = session;
  const id = op.receipt.id;
  if (!(await masterPresent(session))) return;
  const master = flows.selected(id);
  const flow = flows.read(master);
  requireThat(
    [flow.groupingOperation === op.operationId, !flows.groups.hasStarted(flow)].every(Boolean),
    'The master changed. Reconcile it before restoring.'
  );
  if (master.issue_group)
    await saveReport(session, master, { issue_group: null, human_checks: [], state: 'needs-approval' });
  if (flow.preservedContributions) {
    delete flow.preservedContributions;
    await flows.store.save(flow, flow.revision, { owner: storeOwner(session, id) });
  }
}

async function restoreChild(session, child, manifest) {
  const { op } = session;
  const { issue, flow } = current(session, child);
  if (flow.restoredGrouping !== op.operationId) await restoreFlow(session, child, manifest, flow);
  await transferFiles(session, manifest, true);
  if (child.attaching && issue.state !== child.previousState)
    await saveReport(session, issue, { state: child.previousState, updated: child.updated });
  await session.progress('restored-child', child.id);
}
async function restoreFlow(session, child, manifest, flow) {
  const { flows, op } = session;

  const moved = manifest && op.runner !== op.origin;
  if (![moved, resetBy(flow, op), flow.discarding].some(Boolean)) return;
  await validateChild(session, child);
  await session.guard();
  const original = await originalFlow(session, child, manifest);
  original.revision = flow.revision;
  await session.guard();
  await flows.store.save(original, flow.revision, { owner: storeOwner(session, child.id) });
}
async function originalFlow({ flows, op }, child, manifest) {
  const original = manifest
    ? (await restoreContribution(flows, manifest, op.runner !== op.origin)).flow
    : child.requestFlow;
  requireThat(original, 'Missing original history for ' + child.title);
  original.pendingGroupingCleanup = op.pendingCleanup;
  original.restoredGrouping = op.operationId;

  if (manifest) original.restoredContributions = [...(original.restoredContributions ?? []), manifest];
  invalidateBlocks(original, new Set(original.blocks.map((block) => block.id)));
  delete original.autoClose;
  delete original.closing;
  return original;
}

async function restore(session) {
  const { flows, op } = session;
  const manifests = await verifyAll(session);
  await detachMaster(session);
  for (const child of op.children)
    await restoreChild(
      session,
      child,
      manifests.find((m) => m.id === child.id)
    );
  for (const manifest of manifests) {
    const flow = flows.read(flows.selected(manifest.id));
    if (flow.restoredGrouping !== op.operationId) continue;
    const retained = flow.restoredContributions.find((m) => m.integrity === manifest.integrity);
    await verifyContribution(flows, retained);
  }
  writeJson(receiptPath(session), { id: op.receipt.id, identity: op.receipt.identity, deleted: true });
  await session.release('restored');
  return { issueId: op.children[0].id };
}

async function execute(session) {
  const { flows, op } = session;
  try {
    await refreshGroup(flows, op);
    if (op.restoring) return await restore(session);
    const path = receiptPath(session);
    mkdirSync(dirname(path), { recursive: true });
    await session.guard();
    writeJson(path, { ...op.receipt, groupingPending: true });
    await session.progress('intent');
    const manifests = await flows.groups.prepareCapture(op.grouping, op.input.confirmedRewinds, session);
    return await createMaster(session, manifests);
  } catch (error) {
    op.error = error.message;
    if (session.record.value.children)
      await session.commit({ ...session.record.value, error: op.error }).catch(() => {});
    throw Error('Grouping interrupted. ' + error.message, { cause: error });
  }
}

export async function startGroupCapture(flows, { input, grouping, receipt }) {
  const candidates = flows.groups.checkCapture(grouping);
  flows.groups.requireConsent(candidates, input.confirmedRewinds);
  const workMode = grouping.workMode;
  const children = candidates.map((child, index) => {
    const inspection = grouping.inspections[index];
    if (workMode === 'preserve') requireThat(!inspection.blockers.length, inspection.blockers.join(' '));
    const requestFlow = child.rewind === 'request' ? flows.read(flows.selected(child.id)) : undefined;
    return { ...child, updated: flows.selected(child.id).updated, inspection, requestFlow, status: 'Reserved' };
  });
  const session = await beginGrouping(flows, {
    input,
    receipt,
    workMode,
    operationId: input.requestId,
    children,
    grouping,
    stage: 'reserved',
  });
  return execute(session);
}

export async function recoverGrouping(flows, { operationId, token, recovery }) {
  const session = await openGrouping(flows, operationId, token);
  if (recovery === 'restore') await masterPresent(session);
  await session.take(token, recovery);
  const result = await execute(session);
  return flows.view(result.issueId);
}

export async function preservedHistory(flows, { masterId, childId, path }) {
  const flow = flows.read(flows.selected(masterId));
  const manifests = flow.preservedContributions ?? flow.restoredContributions ?? [];
  if (childId) {
    const manifest = manifests.find((m) => m.id === childId);
    requireThat(manifest, 'Choose a preserved contribution.');
    return { base64: (await readContributionFile(flows, manifest, path)).toString('base64') };
  }
  return Promise.all(
    manifests.map(async (manifest) => ({
      id: manifest.id,
      head: manifest.head,
      history: await verifyContribution(flows, manifest),
      files: manifest.evidence.files.map((f) => f.path),
    }))
  );
}

function checkResetRevision(child, flow) {
  requireThat(
    flow.revision === (child.resetRevision ?? child.flowRevision + (child.rewind === 'request' ? 1 : 2)),
    'Newer work exists on ' + child.title
  );
}

async function reviewChild(flows, candidate) {
  const { id } = candidate;
  const issue = flows.selected(id);
  const flow = flows.read(issue);
  const info =
    candidate.rewind === 'confirm'
      ? await inspectContribution(flows, issue, flow)
      : { id, commits: [], evidence: 0, changes: [], blockers: [] };
  if ([flow.discarding, mergedDelivery(flow)].some(Boolean))
    info.blockers.push('Reconcile the prior rewind or merge before grouping.');
  return info;
}

async function refreshGroup(flows, op) {
  const ids = op.children.map((c) => c.id);
  if (flows.service.projectStores) {
    await flows.service.projectStores.refresh({ issueIds: [...ids, op.receipt.id] });
    await flows.requireCaptureGroupStorage(op.receipt, op.grouping);
  }
  if (op.pendingCleanup.length) return;
  if (op.runner !== op.origin)
    op.pendingCleanup = op.children
      .filter((c) => c.integrity && !c.resetRevision)
      .map((c) => op.origin + ' · Review local branch and worktree for ' + c.title);
}

async function transferFiles(session, manifest, restoring) {
  const stores = session.flows.service.projectStores;
  if (![stores, manifest].every(Boolean)) return;
  await session.guard();
  await transitionGroupEvidence(stores, session.owner(manifest.id), manifest, restoring);
  await session.flows.groupingBoundary?.(restoring ? 'evidence-restored' : 'evidence-retired', manifest.id);
}

async function masterPresent({ flows, op }) {
  const { root, projectStores } = flows.service;
  const id = op.receipt.id;
  if (!projectStores) return existsSync(storedIssuePath(root, id));
  const catalog = await projectStores.coordination.get('catalog/' + id);
  if (catalog?.value.state === 'creating')
    throw Error('Finish the pending master creation with Retry grouping before restoring.');
  return Boolean(catalog);
}
