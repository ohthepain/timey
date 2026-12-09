import { bossBatchContributionHistory } from './flow-retro-delivery.mjs';
import { bossContributionSnapshot } from './boss-batch-proof.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stringify } from 'yaml';
import { recordDeliveryMessage } from './boss-chat.mjs';
import { bossDeliveryConfig } from './boss-checkpoint.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { batchFinalBranch, batchIssueTitle } from './boss-batches.mjs';
import { deliveryTarget } from './flow-block-data.mjs';
import { flowTarget } from './flow-observer.mjs';
import { assertFlowRemote } from './flow-delivery.mjs';
import { makeBlock, newFlow } from './flow-store.mjs';
import { createIssueFolderSettings } from './issue-folder-settings.mjs';
import { formatIssueReport, originalRequestSection } from './issue-report-format.mjs';
import { resolveIssueStorage } from './stores/settings.mjs';
import { cleanEnvironment, git, requireThat } from './common.mjs';

const batchFolder = 'Boss';
const exec = promisify(execFile);

export async function publishBatchIssue(controller, config, batch) {
  const { root, projectStores: stores } = controller.service;
  const operationId = 'create-' + batch.issue;
  const operation = await stores.coordination.get('operations/' + operationId);
  if (!operation || operation.value.status !== 'confirmed') {
    const input = operation?.value.input ?? (await batchIssueInput(controller, config, batch));
    await stores.createIssue({ ...input, operationId });
  }
  await stores.refresh({ issueIds: [batch.issue] });
  return controller.selected(batch.issue);
}

async function batchIssueInput(controller, config, batch) {
  const { root } = controller.service;
  const folder = createIssueFolderSettings(root, batchFolder);
  const title = batchIssueTitle(batch.id);
  const metadata = {
    id: batch.issue,
    title,
    created: batch.openedAt,
    updated: batch.sealedAt ?? batch.openedAt,
    state: 'backlog',
    request_type: 'feature',
    category: 'enhancement',
    autonomy: 'ask',
    grill_later: false,
    run_retro: true,
    folder_id: folder.id,
  };
  const contributions = await bossBatchContributionHistory(controller.service, batch);
  const wording = batchWording(title, batch, contributions);
  const report = formatIssueReport('---\n' + stringify(metadata) + '---\n\n' + originalRequestSection(wording) + '\n');
  const catalog = controller.catalog.read().entries;
  const target = { ...flowTarget(root), remote: config.remote, branch: config.target };
  const flow = newFlow({ ...metadata, content: report }, target, catalog);
  const [request] = flow.blocks;
  const merge = { ...makeBlock('merge', [request.id], false, catalog), id: 'merge', flowKey: 'merge' };
  request.data = { wording, fields: { type: 'feature', goal: title }, runRetro: true };
  const close = flow.blocks.find(({ kind }) => kind === 'close');
  close.after = [merge.id];
  flow.blocks = [request, merge, close];
  flow.folder = batchFolder;
  flow.destination = { branch: target.branch };
  flow.bossBatch = batch.id;
  if (batch.carriedFrom) flow.bossBatchCarriedFrom = batch.carriedFrom;
  if (batch.sealedAt) flow.bossContributions = await bossContributionSnapshot(controller.service, batch);
  flow.autoClose = true;
  return { id: batch.issue, report, flow, ...resolveIssueStorage(root, { folder: batchFolder }) };
}

function batchWording(title, { branch, included, rolledOver, repairs, reason }, contributions) {
  const list = (items) =>
    items.map((id) => '[' + id + '](/?issue=' + encodeURIComponent(id) + ')').join(', ') || 'None';
  if (!reason)
    return [title, 'Integration branch: `' + branch + '`', 'See Included issues for batch membership.'].join('\n\n');
  return [
    title,
    'Integration branch: `' + branch + '`',
    'Sealed by ' + reason + '.',
    'Integrated issues: ' + list(Object.keys(included)),
    'Rolled over at sealing: ' + list(rolledOver),
    'Contribution merges that needed repair: ' +
      list([
        ...new Set([
          ...repairs,
          ...contributions
            .filter(({ contribution }) => contribution.repaired)
            .map(({ contribution }) => contribution.issueId),
        ]),
      ]),
    ...contributions.map(contributionWording),
  ].join('\n\n');
}

function contributionWording({ contribution, history }) {
  const { pr, revision } = contribution;
  const repairs = history.repairs.flatMap(({ attemptId, attempts = [], unavailable }) => [
    ...attempts.map((round) => repairWording(attemptId, round)),
    ...(unavailable ? [unavailable] : []),
  ]);
  const status = [history.unavailable, !contribution.repaired && 'No recorded repair.'].find(Boolean);
  return ['PR #' + pr + ' contributed `' + revision + '`.', status, ...repairs].filter(Boolean).join(' ');
}

function repairWording(attemptId, { failure, repairedRevision = {}, round, conversation = {}, passingBrowser = {} }) {
  const { commit, comparisonTarget } = failure.revision ?? {};
  const recorded = Object.entries({
    'failed head': commit,
    'comparison target': comparisonTarget,
    'repair candidate': repairedRevision.commit,
    turn: conversation.turnId,
    'passing browser replay': passingBrowser.candidate?.head,
  })
    .filter(([, value]) => value)
    .map(([label, value]) => label + ' `' + value + '`');
  return ['Repair `' + attemptId + '-repair-' + round + '`', ...recorded].join(', ');
}

export async function prepareBatchWorkspace(service, flow, config, batch) {
  const { root } = service;
  const { branch, directory, included, carryover } = batchWorkspaceSource(flow, batch);
  const checkout = join(root, '.issues/issue-work', directory);
  assertFlowRemote({ checkout: root }, config.remote, config.repository, 'fetch');
  service.guard(root, { id: batch.id, issues: [batch.issue] }, 'implement');
  if (!existsSync(checkout)) await restoreBatchCheckout(root, config.remote, branch, checkout, carryover);
  requireBatchCheckout(checkout, branch, included);
  return { checkout, branch, base: flow.workspace?.base ?? git(checkout, 'rev-parse', 'HEAD') };
}

function batchWorkspaceSource(flow, batch) {
  const final = batchFinalBranch(batch.id);
  if (flow.workspace?.branch === final) return { branch: final, directory: batch.issue + '-final', included: {} };
  const { branch, issue: directory, included } = batch;
  const carryover = batch.carriedFrom && { branch: batch.carriedFrom.branch, tip: batch.tip };
  return { branch, directory, included, carryover };
}

export async function prepareMissingBatchWorkspace(service, flow, kind) {
  if (!needsBatchWorkspace(flow, kind)) return;
  const config = bossDeliveryConfig(service.root);
  const batch = await eligibleBatch(service, flow, config);
  flow.workspace = await prepareBatchWorkspace(service, flow, config, batch);
}

function needsBatchWorkspace(flow, kind) {
  return ['publish', 'merge'].includes(kind) && flow.bossBatch && !flow.workspace?.checkout;
}

async function eligibleBatch(service, flow, config) {
  const store = service.projectStores?.coordination;
  requireThat(config && store, 'Boss coordination must be available to prepare this batch checkout.');
  const boss = new BossDelivery(store, config.repository, deliveryTarget(flow).branch);
  const batch = await boss.batch(flow.issueId, { final: true });
  requireThat(batch?.id === flow.bossBatch, 'This Boss batch is waiting for its contributions before final Merge.');
  return batch;
}

function requireBatchCheckout(checkout, branch, included) {
  requireThat(git(checkout, 'branch', '--show-current') === branch, 'The saved batch checkout changed branches.');
  for (const { revision } of Object.values(included).filter(({ importedFrom }) => !importedFrom))
    requireThat(git(checkout, 'merge-base', 'HEAD', revision) === revision, 'The batch lost an integrated issue.');
}

async function restoreBatchCheckout(root, remote, branch, checkout, carryover) {
  mkdirSync(dirname(checkout), { recursive: true });
  const local = 'refs/heads/' + branch;
  if (git(root, 'for-each-ref', '--format=%(refname)', local) === local) {
    git(root, 'worktree', 'add', checkout, branch);
    return;
  }
  if (carryover) {
    await restoreCarryoverCheckout(root, remote, branch, checkout, carryover);
    return;
  }
  const tracking = `refs/remotes/${remote}/${branch}`;
  await exec('git', ['fetch', '--no-tags', remote, local + ':' + tracking], {
    cwd: root,
    env: cleanEnvironment(),
    timeout: 30_000,
  });
  git(root, 'worktree', 'add', '-b', branch, checkout, tracking);
}

async function restoreCarryoverCheckout(root, remote, branch, checkout, { branch: source, tip }) {
  try {
    git(root, 'cat-file', '-e', tip + '^{commit}');
  } catch {
    await exec('git', ['fetch', '--no-tags', '--no-write-fetch-head', '--', remote, `refs/heads/${source}`], {
      cwd: root,
      env: cleanEnvironment(),
      timeout: 30_000,
    });
  }
  git(root, 'worktree', 'add', '-b', branch, checkout, tip);
}

export async function reportBatchDelivery(boss, batch) {
  if (!batch.delivery) return;
  for (const issueId of Object.keys(batch.included)) {
    await recordDeliveryMessage(boss.store, {
      attempt: batch.id + '-' + issueId,
      scope: { conversation: 'project-discussion', issueId, runId: null },
      summary: 'Delivered to ' + boss.scope.branch + ' in Boss batch PR #' + batch.delivery.pr + '.',
      operation: '/?issue=' + encodeURIComponent(batch.issue),
    });
  }
}
