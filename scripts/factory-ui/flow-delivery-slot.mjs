import { DeliveryRestart } from './delivery-playback.mjs';
import { withPostgresAttempt } from './stores/postgres-context.mjs';
import { requireDeliveryAuthority } from './delivery-authority.mjs';
import { inputDigest } from './stores/coordination.mjs';
import { deliveryDispatch, playbackCurrent } from './route-playback.mjs';
import { protectDeliveryWrites } from './delivery-dispatch.mjs';
import { memberRecovery, recoveryCandidate, selectedCheckout, sharedPause } from './shared-delivery-recovery.mjs';
import { confirmedWork, sharedPublish } from './shared-publish-admission.mjs';
import { completedCandidates } from './delivery-observations.mjs';
import { beforePublish } from './delivery-explanation.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { BossDelivery } from './boss-delivery.mjs';
import { requireOpenGitHubWorkflow } from './github-workflow-fields.mjs';
import { deliveryTarget, blockDefinitionId, flowPullRequestNumber } from './flow-block-data.mjs';
import { flowDeliveryProvider, lookupFlowPR, recordSharedMember, requireOpenDeliveryIssues } from './flow-delivery.mjs';
import { reconcileDeliveryRetry } from './flow-merge.mjs';
import { git, requireThat } from './common.mjs';
import {
  restoreAssembly,
  restoreRegroupCandidate,
  protectMember,
  requireMemberOwner,
  checkDeliveryMembers,
  deliverySelection,
  deliveryManifest,
  sharedReceipt,
} from './shared-delivery.mjs';
import { reviewPausedSlot, setDeliveryDraft } from './delivery-draft.mjs';

function notifyInbox(service) {
  service.flowChanges?.notify('inbox');
}

function ordinaryDelivery({ flow, input }) {
  return ![flow.bossBatch, flow.bossContribution, flow.bossRepair, flow.reopen?.deferredBatch, input?.stacked].some(
    Boolean
  );
}

function automaticPublish(ticket, issue, flow, block) {
  return [
    ticket.kind === 'route',
    ticket.runId,
    !ticket.retry,
    !ticket.approvalBasis,
    ticket.revision === flow.revision,
    !issue.closed,
    issue.state !== 'needs-approval',
    !issue.issue_group,
    ordinaryDelivery({ flow }),
    !flow.discarding,
    !flow.merged,
    !flow.sourceUnavailable,
    !flow.workspace?.pr,
    !flowPullRequestNumber(flow, flow.workspace),
    block?.kind === 'publish',
    block && blockDefinitionId(block) === 'publish',
    !block?.attempts.length,
  ].every(Boolean);
}

async function requireReadyRoute(flows, ticket, issue, flow, block, delivery) {
  const { candidate, branch, repository } = delivery;
  requireThat(automaticPublish(ticket, issue, flow, block), 'Automatic publication is no longer available.');
  requireThat(confirmedWork(flow, candidate), 'The confirmed Work attempt changed.');
  requireThat(!flows.autoplay.get(issue.id)?.userPaused, 'The route was paused.');
  flows.requireAvailableAction(issue, flow, 'play');
  flows.requireBlockAdmission(issue, flow, block, {}, 'play');
  await flows.requireWorkDependencies(issue, flow);
  await requireOpenGitHubWorkflow(flows.service, issue);
  const provider = flows.deliveryProvider(flow, null);
  requireThat(
    [
      branch,
      branch === deliveryTarget(flow).branch,
      repository === provider.config.repository,
      candidate.branch === flow.workspace?.branch,
      candidate.branch !== branch,
    ].every(Boolean),
    'The publication destination or source changed.'
  );
  requireThat(!(await lookupFlowPR(provider, candidate.branch)), 'The issue already has a pull request.');
}

export async function attachReadyDelivery(flows, ticket, issue, flow, block) {
  try {
    if (!automaticPublish(ticket, issue, flow, block)) return;
    const ctx = { issue, flow, block, input: { automaticPublication: true } };
    const { candidate, solo } = deliverySelection(ctx, flow.workspace);
    if ([solo, git(flow.workspace.checkout, 'status', '--porcelain', '--untracked-files=all')].some(Boolean)) return;
    const { repository } = flows.deliveryProvider(flow).config;
    const delivery = { repository, branch: deliveryTarget(flow).branch, candidate };
    await requireReadyRoute(flows, ticket, issue, flow, block, delivery);
    await protectMember(flows.service, issue, candidate);
    ticket.delivery = delivery;
  } catch {
    // Unconfirmed eligibility leaves the normal Publish admission and recovery path intact.
  }
}

export async function checkReadyDelivery(service, ticket) {
  const { flows } = service;
  await service.projectStores.refresh({ issueIds: [ticket.issueId] });
  const issue = flows.selected(ticket.issueId);
  const flow = flows.read(issue);
  const block = flow.blocks.find((item) => item.id === ticket.blockId);
  requireThat(
    await playbackCurrent(service.projectStores, flow, ticket.playbackGeneration),
    'The selected route changed.'
  );
  await requireReadyRoute(flows, ticket, issue, flow, block, ticket.delivery);
  const { owner } = ticket.delivery.candidate;
  requireThat(!issue.github_issue?.workflow || owner?.runId === ticket.runId, 'The delivery owner changed.');
  await requireMemberOwner(flows, issue, owner);
}

async function acquire(boss, ctx, request, notify) {
  const { signal, waitAtCheckpoint = (_reason, wait) => wait() } = ctx;
  const ready = () => {
    signal.throwIfAborted();
    return boss.pollDelivery(request);
  };
  let poll = await ready();
  if (poll.admitted) return;
  const { reason, finish } = startDeliveryWait(ctx, notify);
  const wait = async (checkRestart = () => {}) => {
    do {
      checkRestart();
      await delay(poll.retryMs, undefined, { signal });
      checkRestart();
      poll = await ready();
    } while (!poll.admitted);
    finish?.({ status: 'granted' });
  };
  try {
    await waitAtCheckpoint(reason, wait);
  } finally {
    if (!poll.admitted) finish?.({ status: 'stopped' });
  }
}

function startDeliveryWait(ctx, notify) {
  const reason = 'Waiting for a Boss merge slot before ' + (ctx.block.kind === 'publish' ? 'Publish PR.' : 'Merge.');
  const finish = ctx.mergeTiming?.begin('boss-delivery-slot-wait');
  ctx.onPhase?.('merge-capacity');
  ctx.onProgress(reason + '\n', true);
  notify();
  return { reason, finish };
}

export async function withDeliverySlot(service, ctx, workspace, options, execute) {
  requireDeliveryAuthority(service, ctx, workspace);
  if (!ordinaryDelivery(ctx)) return execute(options);
  const provider = flowDeliveryProvider(service, ctx, workspace, options);
  let publication;
  const run = async (admitted) => {
    const outcome = await execute(admitted);
    if ([ctx.block.kind === 'publish', outcome.result?.pr, outcome.status !== 'blocked'].every(Boolean))
      publication = outcome;
    return outcome;
  };
  try {
    return await runDeliverySlot(service, ctx, workspace, options, run, provider);
  } catch (error) {
    if (publication) retainPublication(error, publication, workspace, provider);
    throw error;
  }
}

function retainPublication(error, publication, workspace, provider) {
  const { pr, head, title, target } = publication.result;
  error.publicationReceipt = {
    pr,
    head,
    title,
    target,
    branch: workspace.branch,
    repository: provider.config.repository,
  };
  error.evidence = [...(publication.evidence ?? []), ...(error.evidence ?? [])];
}

function requireRecoveryCheckout(workspace, archived, issueId, candidate) {
  requireThat(
    selectedCheckout(workspace, recoveryCandidate(archived, issueId, candidate)) ||
      selectedCheckout(workspace, candidate),
    'Restore the selected shared PR candidate before resuming.'
  );
}

async function runDeliverySlot(service, ctx, workspace, options, execute, provider) {
  const boss = coordinator(service, provider, ctx.flow);
  const request = {
    issueId: ctx.issue.id,
    title: ctx.issue.title,
    ...deliverySelection(ctx, workspace),
    attempt: ctx.attempt.id,
    blockId: ctx.block.id,
    claim: ctx.deliveryClaim,
    playbackGeneration: ctx.attempt.playbackGeneration,
    recovery: ctx.input?.[sharedPublish],
    merging: ctx.block.kind === 'merge',
  };
  const pending = await boss.regroupEntry(request);
  if (pending) {
    restoreRegroupCandidate(workspace, pending);
    await boss.finishRegroup(request.issueId, pending.regroup.id);
    Object.assign(request, deliverySelection(ctx, workspace));
  }
  await protectMember(service, ctx.issue, request.candidate);
  const archived = recoveryReceipt(ctx.input, provider);
  if (archived) {
    ctx.signal.throwIfAborted();
    requireRecoveryCheckout(workspace, archived, ctx.issue.id, request.candidate);
    return recordSharedMember(service, ctx, workspace, archived, options);
  }
  return runDelivery(service, ctx, workspace, { ...options, provider }, execute, boss, request);
}

async function waitForRegistration(flows, boss, issueId, attempt, signal) {
  while (!(await boss.deliveryGroup({ issueId, attempt }))) {
    requireThat(
      flows.active.get(issueId)?.attemptId === attempt,
      'Review the failed Publish attempt and retry the lead.'
    );
    await delay(50, undefined, { signal });
  }
}

function checkLeadWork(flows, group) {
  const lead = group.selected.find((row) => row.issue === group.leader);
  if (lead.candidate.workAttempt && flows) {
    const flow = flows.read(flows.selected(group.leader));
    requireThat(
      confirmedWork(flow, lead.candidate),
      'Work changed for ' + group.leader + '. Restore the selected Work before Publish.'
    );
  }
}

async function recoverFollowers(flows, boss, group, signal) {
  const stale = await boss.staleMembers(group, group.members);
  checkLeadWork(flows, group);
  for (const entry of stale) {
    signal.throwIfAborted();
    try {
      const issueId = entry.issue;
      requireThat(issueId !== group.leader, 'Restore ownership of the lead Publish attempt.');
      requireThat(
        !(await boss.store.get('claims/' + issueId)),
        'Check the active runner or stop request before retrying.'
      );
      const attempt = await flows.resumeSharedPublish(entry, group, signal);
      await waitForRegistration(flows, boss, issueId, attempt, signal);
    } catch (error) {
      error.message = 'Shared Publish for ' + entry.issue + ': ' + error.message;
      throw error;
    }
  }
}

async function retryRegroup(boss, request, workspace, group = {}) {
  if ([group.leader !== request.issueId, request.merging].some(Boolean)) return false;
  const entry = await boss.regroupEntry(request);
  if (entry?.regroup.id !== group.id) return false;
  requireThat(entry.attempt === request.attempt, 'Delivery ownership changed.');
  restoreRegroupCandidate(workspace, entry, group.localHead);
  await boss.finishRegroup(request.issueId, group.id);
  return entry.state !== 'paused';
}

async function runDelivery(service, ctx, workspace, options, execute, boss, request) {
  await reconcileDeliveryRetry(boss, ctx, options.provider, workspace, options.mergeDelay);
  const notify = () => notifyInbox(service);
  let retain = false;
  const release = {};
  let group;
  try {
    await withPostgresAttempt(request.attempt, ctx.block.kind, 'boss-slot-wait', () =>
      acquire(boss, ctx, request, notify)
    );
    ctx.signal.throwIfAborted();
    notify();
    group = await withPostgresAttempt(request.attempt, ctx.block.kind, 'boss-slot-wait', () =>
      awaitGroup(boss, request, ctx)
    );
    request.groupId = group.id;
    await restoreSelectedFollowers(service, ctx, boss, request, group);
    const execution = {
      ...options,
      deliverySlot: () => boss.assertDelivery(request),
      authorizeMembers: async (members) => {
        if (members) await requireOpenDeliveryIssues(service, ctx, members);
        const selected = members ? { ...group, members } : group;
        if (!group.pr) await boss.assertMembers(group, selected.members);
        await boss.checkQueuedMembers(selected);
        await checkDeliveryMembers(service, selected);
      },
      restoreAssembly: (shared) => restoreAssembly(service.projectStores, workspace, shared, ctx),
    };
    const outcome = await executeGroup(service, ctx, workspace, execution, execute, boss, request, group);
    release.blocked = outcome.status === 'blocked';
    retain = keepPublishedSlot(ctx, outcome);
    return outcome;
  } catch (error) {
    release.restart = error instanceof DeliveryRestart;
    if (!(await retryRegroup(boss, request, workspace, group))) throw error;
    ctx.signal.throwIfAborted();
    retain = true;
    delete request.groupId;
    return runDelivery(service, ctx, workspace, options, execute, boss, request);
  } finally {
    if (!retain)
      await withPostgresAttempt(request.attempt, ctx.block.kind, 'boss-slot-release', () =>
        pauseSlot(boss, request, group, options.provider, ctx, release)
      );
    notify();
  }
}

async function pauseSlot(boss, request, group = {}, provider, ctx, release) {
  if (request.claim) await boss.pauseDelivery(request, release);
  else await boss.releaseDelivery(request.attempt, release);
  if (group.leader === request.issueId && group.pr)
    await reviewPausedSlot(boss, group.id, provider).catch((error) =>
      ctx.onProgress('Boss retained admission. ' + error.message + '\n')
    );
}

function recoveryReceipt(input, provider) {
  const receipt = input?.[memberRecovery];
  if (receipt)
    requireThat(
      receipt.sharedDelivery.repository === provider.config.repository,
      'The shared delivery repository changed.'
    );
  return receipt;
}

function coordinator(service, provider, flow) {
  return new BossDelivery(
    service.projectStores?.coordination,
    provider.config.repository,
    deliveryTarget(flow).branch,
    (scope) => completedCandidates(service, scope),
    (ticket) => checkReadyDelivery(service, ticket)
  );
}

function keepPublishedSlot({ block, flow, signal }, outcome) {
  return [
    block.kind === 'publish',
    !signal.aborted,
    outcome.status !== 'blocked',
    outcome.result?.pr,
    flow.blocks.some((item) => item.kind === 'merge'),
  ].every(Boolean);
}

function readyGroup(group, request) {
  if (!group) return false;
  const reason = group.conflicts?.[request.issueId];
  requireThat(!reason, reason);
  requireThat(group.state !== 'paused', sharedPause);
  return [group.leader === request.issueId, request.merging ? group.receipt : group.pr].some(Boolean);
}

async function pollGroup(boss, request, signal, group) {
  do {
    await delay(500, undefined, { signal });
    if (!group) await boss.requestDelivery(request);
    group = await boss.deliveryGroup(request);
  } while (!readyGroup(group, request));
  return group;
}

async function measureReceiptWait(timing, poll) {
  const finish = timing.begin('shared-receipt-wait');
  try {
    const ready = await poll();
    finish({ status: ready.receipt ? 'receipt-available' : 'became-leader' });
    return ready;
  } catch (error) {
    finish({ status: error.name === 'AbortError' ? 'cancelled' : 'failed' });
    throw error;
  }
}

export async function awaitGroup(boss, request, ctx) {
  let group = await boss.deliveryGroup(request);
  if (readyGroup(group, request)) return group;
  const wait = async () => {
    const poll = () => pollGroup(boss, request, ctx.signal, group);
    group = request.merging && ctx.mergeTiming ? await measureReceiptWait(ctx.mergeTiming, poll) : await poll();
  };
  if (ctx.waitAtCheckpoint) await ctx.waitAtCheckpoint('Waiting for the shared pull request.', wait);
  else await wait();
  return group;
}

function memberResult(service, ctx, workspace, group, options) {
  if (ctx.block.kind === 'merge') return recordSharedMember(service, ctx, workspace, group.receipt, options);
  return {
    summary: 'Shared PR #' + group.pr.pr + '.',
    result: group.pr,
    workspace: { ...workspace, pr: group.pr.pr },
    evidence: [],
  };
}

function routeBlock({ attempts, ...block }) {
  const latest = attempts.at(-1);
  if (block.kind !== 'publish') return { block, latest };
  const { id, status, stopRequested, pauseRequestedAt, invalidatedAt, cancelledByEdit } = latest ?? {};
  return { block, id, status, stopRequested, pauseRequestedAt, invalidatedAt, cancelledByEdit };
}

function publicationRoute(service, ctx, issueId) {
  const { flows } = service;
  const issue = flows ? flows.selected(issueId) : ctx.issue;
  const flow = flows ? flows.read(issue) : ctx.flow;
  requireThat(
    [!issue.closed, issue.state !== 'needs-approval'].every(Boolean),
    'Review approval before publishing ' + issueId + '.'
  );
  return inputDigest({
    blocks: flow.blocks.map(routeBlock),
    target: deliveryTarget(flow),
    branch: flow.workspace?.branch,
    destination: flow.destination,
    decisions: flow.decisions,
  });
}

function publicationRetry(service, ctx, group, shared) {
  if (ctx.block.kind !== 'publish') return;
  const members = service.flows ? group.members : [ctx.issue.id];
  const routes = new Map(members.map((id) => [id, publicationRoute(service, ctx, id)]));
  return async () => {
    await service.projectStores.refresh?.({ issueIds: group.members });
    for (const id of group.members) {
      if (!routes.has(id)) continue;
      requireThat(
        routes.get(id) === publicationRoute(service, ctx, id),
        'The route or verification changed. Review the current approval before publishing ' + id + '.'
      );
    }
    await shared.revalidate();
  };
}

function retainMergeIdentity(result, receipt) {
  result.tree ??= receipt.tree;
  result.delivered ??= receipt.delivered;
}

async function leadDelivery(service, ctx, workspace, options, execute, boss, request, group) {
  const update = async (patch) => {
    await boss.updateDelivery(request, patch);
    Object.assign(group, patch);
  };
  let visible;
  const shared = {
    group,
    update,
    observe: async () => {
      visible = await beforePublish(boss, group);
    },
  };
  const retry = publicationRetry(service, ctx, group, shared);
  const dispatch = await deliveryDispatch(ctx, group, request, boss, retry);
  const protectedOptions = protectDeliveryWrites(options, (write, operation) =>
    dispatch(() => {
      requireDeliveryAuthority(service, ctx, workspace);
      return write();
    }, operation)
  );
  await options.restoreAssembly(shared);
  const outcome = await runWithDraftGuard(protectedOptions, workspace, execute, shared).finally(() =>
    recordVerification(ctx, shared)
  );
  if (outcome.status === 'blocked') return outcome;
  const { result } = outcome;
  result.sharedDelivery = deliveryManifest(group);
  if ([request.merging, result.revision].every(Boolean)) {
    const receipt = await sharedReceipt(options.provider, workspace, group, result);
    retainMergeIdentity(result, receipt);
    await update({ receipt, activity: 'Delivered', failingChecks: [] });
  } else if ([result.pr, !request.merging].every(Boolean))
    await boss.updateDelivery(request, { pr: result, activity: 'Checking PR', beforePublish: visible });
  return outcome;
}

async function changeDraft({ group, update }, options, workspace, draft) {
  await update({ draftIntent: draft, draft: 'pending', activity: draft ? 'Pausing for repair' : 'Resuming checks' });
  await setDeliveryDraft(
    options.provider,
    { ...workspace, deliveryHead: group.pr.head },
    group.pr.pr,
    draft,
    options.deliverySlot
  );
  await update({ draftIntent: null, draft, activity: draft ? 'Repair paused' : 'Resuming checks' });
}

async function runWithDraftGuard(options, workspace, execute, shared) {
  const { group } = shared;
  await reconcileDraft(shared, options, workspace);
  let outcome;
  try {
    outcome = await execute({ ...options, shared });
  } catch (error) {
    if (group.pr && exhausted(error)) await changeDraft(shared, options, workspace, true);
    throw error;
  }
  return outcome;
}

function exhausted(error) {
  return error.code === 'MERGE_REPAIR_STOPPED' || error.message.includes('Repair stopped:');
}

async function reconcileDraft(shared, options, workspace) {
  requireThat(shared.group.draft !== 'pending', 'Reconcile the previous draft change before continuing.');
  if (shared.group.draft) await changeDraft(shared, options, workspace, false);
}

const verificationPhases = new Set([
  'local-preflight',
  'local-suite',
  'focused-replay',
  'focused-command',
  'readiness-poll',
  'readiness-wait',
  'compatibility',
]);
async function recordVerification(ctx, { group, update }) {
  if (!ctx.mergeTiming) return;
  const elapsed = ctx.mergeTiming
    .outcomeIntervals()
    .filter((item) => verificationPhases.has(item.phase) && item.finishedAt)
    .reduce((ms, item) => ms + Date.parse(item.finishedAt) - Date.parse(item.startedAt), 0);
  if (elapsed) await saveVerification(update, (group.verificationMs ?? 0) + elapsed);
}

async function saveVerification(update, verificationMs) {
  try {
    await update({ verificationMs });
  } catch (error) {
    // A fenced write must preserve the original failure and its command log.
    if (error.code !== 'BOSS_NOT_OWNER') throw error;
  }
}

async function executeGroup(service, ctx, workspace, execution, execute, boss, request, group) {
  return [group.receipt, group.leader !== request.issueId].some(Boolean)
    ? await memberResult(service, ctx, workspace, group, execution)
    : await leadDelivery(service, ctx, workspace, execution, execute, boss, request, group);
}

async function restoreSelectedFollowers(service, ctx, boss, request, group) {
  if (
    [
      !request.merging,
      !group.pr,
      !group.receipt,
      group.leader === request.issueId,
      group.members.length > 1,
      group.resumedAt,
    ].every(Boolean)
  ) {
    if (group.pendingAssembly) {
      const lead = group.selected.find((item) => item.issue === group.leader);
      requireThat(
        [group.pendingAssembly, lead.candidate].some(
          ({ commit, tree }) => commit === request.candidate.commit && tree === request.candidate.tree
        ),
        'Restore the selected assembly before resuming Publish.'
      );
    }
    await recoverFollowers(service.flows, boss, group, ctx.signal);
  }
}
