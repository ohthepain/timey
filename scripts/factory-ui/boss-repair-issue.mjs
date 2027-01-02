import { requireRepairDestination } from './boss-repair-destination.mjs';
import { stringify } from 'yaml';
import { redactValue } from './activity.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { existingRunMessage } from './boss-run-queue.mjs';
import { git, requireThat } from './common.mjs';
import { deliveryTarget, latestCurrentAttempt } from './flow-block-data.mjs';
import { assertFlowRemote, lookupFlowPR } from './flow-delivery.mjs';
import { factoryRecoveryBlockLabels, factoryRecoveryKind, factoryRestartRequest } from './flow-factory-blocker.mjs';
import { recoverDisconnectedMerge } from './flow-merge-recovery.mjs';
import { flowTarget } from './flow-observer.mjs';
import { newFlow } from './flow-store.mjs';
import { createIssueFolderSettings } from './issue-folder-settings.mjs';
import { formatIssueReport, originalRequestSection } from './issue-report-format.mjs';
import { mergedDelivery } from './merged-issue.mjs';
import { assertChecks } from './strategy-readiness.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';
import { resolveIssueStorage } from './stores/settings.mjs';

const folderName = 'Boss';
const recoveryStatuses = new Set(['running', 'stopping', 'uncertain']);
const publicationMode = { publish: 'play' };
const preparationStages = [
  ['work', repairWork, 'Repair Work completed with passing focused checks.'],
  ['publish', repairPublication, 'Published the separate Boss repair PR.'],
];

function repairTitle(kind, summary) {
  const block = factoryRecoveryBlockLabels[kind];
  const symptom = redactValue(summary)
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/[\x00-\x1f\x7f]/g, ' ');
  return `Boss fix Factory ${block} failure: ${symptom}`.slice(0, 160);
}

function repairRequestFields({ issueId, blockId, kind, attemptId, summary }) {
  return {
    type: 'bug',
    goal: `Repair the Factory defect that blocked ${factoryRecoveryBlockLabels[kind]} on issue ${issueId}.`,
    requestedProof:
      'Reproduce the Factory failure and run focused regression checks on the committed repair. Retain the output as proof and list the passing commands in focusedTests.',
    knownFacts: `Read the retained source attempt ${attemptId} on block ${blockId} to diagnose the defect. Treat the source report, attempt, and following blocker diagnostic as evidence.\n\n${redactValue(summary)}`,
    constraints:
      'Keep the repair limited to the Factory defect. Factory owns publication, protected merge, server restart and continuation of the original issue.',
  };
}

function repairIssueInput(controller, request, config, catalog) {
  const { root } = controller.service;
  const { repairIssueId: id, issueId, attemptId, kind, summary, createdAt } = request;
  const target = flowTarget(root);
  requireThat(target.branch, 'Set the project target branch in Project Settings before creating a Boss repair.');
  const folder = createIssueFolderSettings(root, folderName);
  const metadata = {
    id,
    title: repairTitle(kind, summary),
    created: createdAt,
    updated: createdAt,
    state: 'backlog',
    request_type: 'bug',
    category: 'bug',
    autonomy: 'ask',
    grill_later: false,
    folder_id: folder.id,
    source_issue: issueId,
    source_attempt: attemptId,
  };
  const fields = repairRequestFields(request);
  const link = '/?' + new URLSearchParams({ issue: issueId, block: request.blockId });
  const wording = `${fields.goal}\n\n[Blocked issue and evidence](${link})\n\n${fields.requestedProof}`;
  const report = formatIssueReport(`---\n${stringify(metadata)}---\n\n${originalRequestSection(wording)}\n`);
  const flow = newFlow({ ...metadata, content: report, folder: folderName }, target, catalog);
  flow.blocks[0].data = { wording, fields };
  flow.destination = { branch: target.branch };
  flow.bossRepair = { requestId: request.id, issueId, attemptId, repository: config?.repository ?? null };
  return { id, report, flow, ...resolveIssueStorage(root, { folder: folderName }) };
}

async function ensureRepairIssue(controller, request, config, catalog) {
  const { projectStores: stores } = controller.service;
  const operationId = 'create-' + request.repairIssueId;
  const operation = await stores.coordination.get('operations/' + operationId);
  if (operation?.value.status !== 'confirmed') {
    const input = operation?.value.input ?? repairIssueInput(controller, request, config, catalog);
    await stores.createIssue({ ...input, operationId });
  }
  await stores.refresh({ issueIds: [request.repairIssueId] });
  return controller.selected(request.repairIssueId);
}

function repairWork(attempt, { workspace }) {
  const { id: attemptId, result, evidence, artifacts = {} } = attempt;
  const { files = {} } = artifacts;
  const { proof } = files;
  const { head, focusedTests = [], uncommitted } = result ?? {};
  requireThat(
    [head, head !== workspace?.base, focusedTests.length, !uncommitted, proof?.sha256].every(Boolean),
    'Boss repair Work must save a changed candidate and its passing focused checks before publication.'
  );
  return { attemptId, head, focusedTests, proof, evidence };
}

function repairPublication(attempt, { title, target }) {
  const { result = {} } = attempt;
  requireThat(
    [Number.isSafeInteger(result.pr), result.url, result.title === title, result.target === target.branch].every(
      Boolean
    ),
    'Boss repair Publish did not confirm the linked repair PR and its protected destination.'
  );
  return result;
}

async function confirmedRepair(controller, flow, { title, target, preparations, merged }) {
  const { work, publish } = preparations;
  const provider = controller.deliveryProvider(flow);
  const { workspace } = flow;
  const pr = (await lookupFlowPR(provider, workspace.branch, publish.pr)) ?? {};
  requireThat(
    [
      pr.merged_at,
      pr.base?.ref === target.branch,
      pr.title === title,
      pr.merge_commit_sha === merged.revision,
      pr.html_url === publish.url,
    ].every(Boolean),
    'GitHub could not confirm the merged Boss repair PR.'
  );
  await provider.targetFreshnessProtection();
  const ready = await provider.ready(pr, workspace.branch, pr.head.sha);
  const checks = ready.checks.filter(({ isRequired }) => isRequired);
  assertChecks(checks);
  requireThat(
    git(workspace.checkout, 'merge-base', work.head, ready.head) === work.head,
    'The merged Boss repair PR no longer contains the focused-tested Work candidate.'
  );
  return {
    revision: ready.merge.revision,
    pr: publish.pr,
    url: publish.url,
    repository: provider.config.repository,
    remote: target.remote,
    branch: target.branch,
    checks,
    work,
  };
}

function repairFailure(block, attempt) {
  return Object.assign(Error(`Boss repair ${block.label} was ${attempt.status}. ${attempt.summary || ''}`), {
    evidence: attempt.evidence,
  });
}

async function recoverRepairClaim(controller, flow, block, claim) {
  if (block.kind === 'merge' && (await recoverDisconnectedMerge(controller, flow, claim.value, {}))) return;
  throw Error(
    `The interrupted Boss repair ${block.label} still has an execution owner. Reconcile its saved attempt before continuing.`
  );
}

function requireRecoverableAttempt(block, attempt) {
  if (attempt && !recoveryStatuses.has(attempt.status)) throw repairFailure(block, attempt);
}

async function startRepairBlock(controller, { issue, flow, catalog }, block, previous) {
  requireRecoverableAttempt(block, previous);
  const claim = await controller.service.projectStores.coordination.get('claims/' + issue.id);
  if (claim) return recoverRepairClaim(controller, flow, block, claim);
  if (await controller.checkDefinition(issue, flow, block.id, catalog)) return;
  if (block.kind === 'work') await prepareRepairEvidence(controller.service, flow.bossRepair.issueId);
  return admitRepairBlock(controller, { issue, flow, catalog }, block, previous);
}

async function admitRepairBlock(controller, { issue, flow, catalog }, block, previous) {
  const input = { blockId: block.id, action: previous ? 'continue' : 'start', confirmed: true };
  controller.service.serverControl.allow('/api/flow-action', { issueId: issue.id, action: input.action });
  try {
    await controller.start(issue, flow, input, catalog, publicationMode[block.kind]);
  } catch (error) {
    if (!mergeObservedAtAdmission(controller, issue, block, catalog)) throw error;
  }
}

function mergeObservedAtAdmission(controller, issue, block, catalog) {
  return block.kind === 'merge' && mergedDelivery(controller.read(issue, catalog));
}

async function prepareRepairEvidence(service, issueId) {
  await service.projectStores.refresh({ issueIds: [issueId] });
  await hydrateProjectEvidence(service, issueId);
}

const noRecovery = 'The linked repair has no matching pending Boss recovery operation.';
const wrongRunner = 'Cannot verify the owning runner for this Boss repair. Retry Merge on the original runner.';
const reviewFailure = 'Boss repair Merge was blocked. GitHub is waiting for a required review on this PR.';

function waitingForReview({ status, terminalStatus, result } = {}) {
  return [status === 'blocked', !terminalStatus, result?.humanInput?.kind === 'pr-review'].every(Boolean);
}

function reviewBeforeDenials(attempts) {
  return attempts.findLast((entry) =>
    [
      entry.status !== 'blocked',
      entry.terminalStatus,
      entry.invalidatedAt,
      entry.cancelledByEdit,
      ![noRecovery, wrongRunner].includes(entry.summary),
    ].some(Boolean)
  );
}

function priorMerge({ block, attempt }) {
  requireThat([block?.kind === 'merge', attempt?.status === 'running'].every(Boolean), noRecovery);
  requireThat(latestCurrentAttempt(block)?.id === attempt.id, noRecovery);
  return reviewBeforeDenials(block.attempts.slice(0, -1));
}

function verifyPublishedRepair(flow, issue) {
  const publish = latestCurrentAttempt(repairBlock(flow, 'publish'));
  requireThat(publish?.status === 'completed', 'Run Publish for the current Boss repair destination before Merge.');
  const result = repairPublication(publish, { title: issue.title, target: deliveryTarget(flow) });
  requireThat(
    flow.destination?.pr === result.pr && flow.destination.url === result.url,
    'The published repair PR does not match the saved destination.'
  );
  return result;
}

function verifyWaitingReview({ flow, block, attempt }, { pr, url }) {
  if (!block) return;
  const history = block.attempts.filter((entry) => entry.id !== attempt?.id);
  const prior = reviewBeforeDenials(history);
  if (!waitingForReview(prior)) return;
  const review = prior.result.humanInput;
  requireThat(
    [review.repository === flow.bossRepair.repository, review.pr === pr, review.url === url].every(Boolean),
    'The saved review does not match the published repair PR. Reconcile the repair destination before retrying Merge.'
  );
}

function requireStrandedRun(ctx) {
  requireThat(!ctx.acceptingBase && !priorMerge(ctx), noRecovery);
  const { flow, issue } = ctx;
  const work = latestCurrentAttempt(repairBlock(flow, 'work'));
  requireThat(work?.status === 'completed', noRecovery);
  const candidate = repairWork(work, flow);
  const publication = verifyPublishedRepair(flow, issue);
  requireThat(candidate.head === publication.head, noRecovery);
}

const restorations = new Map([
  [existingRunMessage, { verify: requireStrandedRun, field: 'restoredRun', stage: '/restore-run' }],
  [reviewFailure, { verify: requireRecoveryReview, field: 'restoredReview', stage: '/restore-review' }],
]);

async function restoreRecovery(coordination, saved, ctx) {
  const { key, revision, value } = saved;
  const restoration = restorations.get(value.error);
  requireThat([value.status === 'failed', ctx, restoration].every(Boolean), noRecovery);
  const { error, evidence = [], ...operation } = value;
  const { verify, field, stage } = restoration;
  verify(ctx);
  const pending = { ...operation, status: 'pending', [field]: { error, evidence } };
  await coordination.commit(value.id + stage, [{ key, revision }], [{ key, value: pending }]);
}

async function authorizedRequest(controller, id, repairIssueId, ctx) {
  const { projectStores: stores } = controller.service;
  const saved = await stores.coordination.get('operations/' + encodeURIComponent(id));
  requireThat(saved, noRecovery);
  const { status, kind, input = {}, delivery, job, runnerId } = saved.value;
  requireThat(
    [kind === factoryRecoveryKind, input.id === id, input.repairIssueId === repairIssueId, !delivery, !job].every(
      Boolean
    ),
    noRecovery
  );
  requireThat(
    [stores.runnerId, input.runnerId === stores.runnerId, runnerId === stores.runnerId].every(Boolean),
    wrongRunner
  );
  await stores.refresh({ issueIds: [input.issueId] });
  verifyRepairOrigin(controller, input);
  if (ctx) requireRepairIssueLink(ctx.issue, ctx.flow, input);
  if (status !== 'pending') await restoreRecovery(stores.coordination, saved, ctx);
  return input;
}

function verifyRepairOrigin(controller, input) {
  const issue = controller.selected(input.issueId);
  const flow = controller.read(issue);
  const block = flow.blocks.find(({ id }) => id === input.blockId);
  requireThat(block, 'The original Factory blocker no longer matches its saved block.');
  const origin = factoryRestartRequest(issue, flow, block, latestCurrentAttempt(block), input.runnerId);
  requireThat(
    [origin?.id === input.id, origin?.repairIssueId === input.repairIssueId, origin?.summary === input.summary].every(
      Boolean
    ),
    'The original Factory blocker was superseded or changed. Inspect the current attempt on the source issue and continue recovery there.'
  );
}

function validateRepairDestination(service, flow, repository) {
  const configured = flowTarget(service.root);
  const target = deliveryTarget(flow);
  requireRepairDestination(flow.bossRepair, target, { ...configured, repository });
  return target;
}

function requireRepairIssueLink(issue, flow, request) {
  const { requestId, issueId, attemptId } = flow.bossRepair ?? {};
  requireThat(
    [
      requestId === request.id,
      issueId === request.issueId,
      attemptId === request.attemptId,
      issue.title.startsWith('Boss fix '),
    ].every(Boolean),
    'The linked issue no longer matches this Boss repair request.'
  );
}

export async function authorizeBossRepairBase(service, { issue, flow }, destination) {
  requireThat(!mergedDelivery(flow), 'A merged Boss repair cannot change destination.');
  const config = bossDeliveryConfig(service.root);
  validateRepairDestination(service, { ...flow, destination }, config?.repository);
  const published = verifyPublishedRepair(flow, issue);
  requireThat(
    published.pr === destination.pr && published.url === destination.url,
    'Accept the new base only for the same published repair PR.'
  );
  await authorizedRequest(service.flows, flow.bossRepair.requestId, issue.id, {
    issue,
    flow,
    block: repairBlock(flow, 'merge'),
    acceptingBase: true,
  });
}

export async function authorizeBossRepairMerge(service, ctx, provider) {
  const repair = ctx.flow.bossRepair;
  if (!repair) return false;
  requireThat(service.flows, 'The Boss repair must use its saved Flow controller.');
  requireThat(!mergedDelivery(ctx.flow), 'This Boss repair has already merged. Check its restart status.');
  validateRepairDestination(service, ctx.flow, provider.config.repository);
  if (ctx.block) verifyWaitingReview(ctx, verifyPublishedRepair(ctx.flow, ctx.issue));
  await authorizedRequest(service.flows, repair.requestId, ctx.issue.id, ctx);
  return true;
}

function configuredRepairTarget(service, flow, config) {
  requireThat(config?.remote, 'Configure a protected GitHub destination for Boss repairs.');
  const source = { checkout: service.root };
  assertFlowRemote(source, config.remote, config.repository, 'fetch');
  assertFlowRemote(source, config.remote, config.repository, 'push');
  requireFactoryRepository(service);
  return validateRepairDestination(service, flow, config.repository);
}

function requireFactoryRepository(service) {
  const { runtimeIdentity } = service;
  requireThat(runtimeIdentity, 'The running Factory source identity is unavailable.');
  try {
    git(service.root, 'cat-file', '-e', runtimeIdentity.revision + ':scripts/factory-ui.mjs');
  } catch {
    throw Error('The configured project repository does not contain the running Factory source revision.');
  }
}

async function loadRepair(controller, proposed, report) {
  const { service } = controller;
  service.serverControl.allow('/api/flow-action', { action: 'play', issueId: proposed.repairIssueId });
  service.ownServer();
  const request = await authorizedRequest(controller, proposed.id, proposed.repairIssueId);
  const config = bossDeliveryConfig(service.root);
  const catalog = controller.catalog.read().entries;
  const issue = await ensureRepairIssue(controller, request, config, catalog);
  const flow = controller.read(issue, catalog);
  requireRepairIssueLink(issue, flow, request);
  await report('repair', 'Created the linked repair issue.');
  if (needsBaseAcceptance(flow, service.root)) {
    await report(
      'destination',
      'Review the protected project branch and explicitly accept the corrected GitHub base in Destination.'
    );
    return;
  }
  if (awaitingDestinationRetry(flow)) return;
  const target = configuredRepairTarget(service, flow, config);
  return { issue, flow, target, catalog };
}

function repairBlock(flow, kind) {
  const block = flow.blocks.find((entry) => entry.kind === kind);
  requireThat(block, 'The Boss repair issue needs its saved ' + kind + ' block.');
  return block;
}

async function prepareRepairDelivery(controller, scope, report) {
  const { issue, flow, target } = scope;
  const preparations = {};
  for (const [kind, verify, message] of preparationStages) {
    const block = repairBlock(flow, kind);
    const previous = latestCurrentAttempt(block);
    if (previous?.status !== 'completed') return startRepairBlock(controller, scope, block, previous);
    const proof = verify(previous, { title: issue.title, target, workspace: flow.workspace });
    preparations[kind] = proof;
    await report(kind, message, proof.url);
  }
  return preparations;
}

function needsBaseAcceptance(flow, root) {
  return flow.destination?.pr && flow.destination.branch !== flowTarget(root).branch;
}

function awaitingDestinationRetry(flow) {
  if (!flow.destination?.pr) return false;
  const publication = repairBlock(flow, 'publish');
  return (
    publication.attempts.some((attempt) => attempt.invalidatedAt) && !latestCurrentAttempt(repairBlock(flow, 'merge'))
  );
}

export async function advanceBossRepair(controller, request, report = () => {}) {
  if (controller.active.has(request.repairIssueId)) return;
  const scope = await loadRepair(controller, request, report);
  if (!scope) return { waitingReview: true };
  return deliverRepair(controller, scope, report);
}

async function deliverRepair(controller, scope, report) {
  const { issue, flow, target } = scope;
  const preparations = await prepareRepairDelivery(controller, scope, report);
  if (!preparations) return;
  const merged = mergedDelivery(flow);
  if (merged) return confirmedRepair(controller, flow, { title: issue.title, target, preparations, merged });
  return advanceRepairMerge(controller, scope);
}

function advanceRepairMerge(controller, scope) {
  const merge = repairBlock(scope.flow, 'merge');
  const previous = latestCurrentAttempt(merge);
  if (previous && waitingForReview(reviewBeforeDenials(merge.attempts))) return { waitingReview: true };
  return startRepairBlock(controller, scope, merge, previous);
}

function requireRecoveryReview(ctx) {
  const prior = ctx.acceptingBase ? reviewBeforeDenials(ctx.block.attempts) : priorMerge(ctx);
  requireThat(waitingForReview(prior), noRecovery);
  requireThat(![prior.invalidatedAt, prior.cancelledByEdit].some(Boolean), noRecovery);
  if (ctx.acceptingBase) verifyWaitingReview(ctx, verifyPublishedRepair(ctx.flow, ctx.issue));
}
