import { recoverHook, reserveSourceRepair, failureKind } from './delivery-recovery.mjs';
import { temporaryCleanup } from './temporary-checkout.mjs';
import { transientDatabase } from './stores/availability.mjs';
import { requireRepairDestination } from './boss-repair-destination.mjs';
import { requirePR } from './github-failure.mjs';
import { publicationBranch, assembleDelivery, requireSelectedCommits } from './shared-delivery.mjs';
import {
  restoreChecks,
  claimMissingChecks,
  replayApproved,
  recoveredCloseReplays,
  saveCloseReplay,
} from './close-replays.mjs';
import { checkImportTarget } from './import-review.mjs';
import { requireImportedReport } from './import-delivery.mjs';
import { importedOperations, runImported } from './import-operations.mjs';
import { repairPath, verifySubsequentRepair, retainRequiredRepair } from './required-repair.mjs';
import { commitIdentity } from './flow-merge-identity.mjs';
import { withPullRequestFiles } from './close-delivery-record.mjs';
import {
  deliveryProofRevisions,
  proofJson,
  readProofAttachment,
  deliveryRepairs,
  focusedCommandReplays,
  receiptBrowserReplays,
  retainedBrowserReplay,
} from './delivery-proof-revisions.mjs';
import { readProjectGitSettings } from './project-git-settings.mjs';
import { unresolvedWorkReplays } from './flow-ordered-replay.mjs';
import { prePublishBrowserEvidence } from './flow-browser-evidence.mjs';
import { bossClosureProof, replayBossContributions } from './boss-batch-proof.mjs';
import { bossCloseRecovery, recoverBossProof } from './boss-recovered-proof.mjs';
import { invalidatedTutorial, verifyRecoveredCapture } from './invalidated-tutorial.mjs';
import { requiresTutorial, verifiedChecks } from './review-walkthrough.mjs';
import { deliveryTutorials, requireRecoveryReplay } from './delivery-tutorials.mjs';
import { deliveryBehaviors } from './tutorials.mjs';
import { closeDeliveryTree } from './close-delivery-trees.mjs';
import { BossDelivery } from './boss-delivery.mjs';
import { bossBatchTarget, contributionOrigin, directMaster } from './boss-batches.mjs';
import { requireStackedProof, stackedMaster } from './stacked-master.mjs';
import { activeGroupRequest } from './flow-group-scope.mjs';
import { groupChildren, singleRunMaster } from './issue-group.mjs';
import { issueTypes } from './flow-definitions.mjs';
import { individualBossContribution, mergedDelivery } from './merged-issue.mjs';
import {
  deliveryTarget,
  latestCurrentAttempt,
  mergeAttempts,
  requestData,
  startingPoint,
  upstreamBlocks,
} from './flow-block-data.mjs';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanEnvironment, digest, git, requireThat, writeJson } from './common.mjs';
import { requireOpenGitHubWorkflow } from './github-workflow-fields.mjs';
import { StrategyProvider } from './strategy-provider.mjs';
import { queueReportPaths } from './shared-issue-config.mjs';
import { groupLiveProofSummary } from './flow-live-proof.mjs';
import { currentGroupAttempts, requireGroupProof, retainedGroupAttempt } from './flow-group-proof.mjs';
import {
  retainMergeRepairEvidence,
  deliveryFeatureProof,
  deliveredBrowserReplay,
  deliveryReplayCandidate,
  localDeliveryIdentity,
  previousRepairRevisions,
  receiptBrowserCandidateGap,
  receiptDeliveredBrowserReplay,
  receiptFeatureProof,
  receiptRepairBrowserProof,
  resolveDeliveryReceipt,
  savedDeliveryIdentity,
} from './flow-repair-evidence.mjs';
import { evidencePath, retainedEvidencePath } from './stores/evidence.mjs';
import { hydrateProjectEvidence } from './stores/runtime.mjs';
import { ensureWorkDependencies } from './flow-verification.mjs';
import { bossContributionDelivery, closeBossHistory } from './flow-retro-delivery.mjs';
import { publicationMerge, updatePublication } from './publication-merge.mjs';
import { fetchIssueTarget } from './flow-update-branch.mjs';
import {
  deliveryConnection,
  executeDeliveryGit,
  recoverDeliveryPush,
  resumeDeliveryWrite,
  transportFailure,
} from './delivery-connection.mjs';

const execute = promisify(execFile);

export async function requireOpenDeliveryIssues(service, { issue, signal }, related = []) {
  const ids = new Set([...groupChildren(issue).map(({ id }) => id), ...related]);
  ids.delete(issue.id);
  const issues = [issue, ...[...ids].flatMap((id) => service.flows?.issues(id) ?? [])];
  for (const deliveryIssue of issues) {
    signal.throwIfAborted();
    await requireOpenGitHubWorkflow(service, deliveryIssue);
  }
  if (issue.github_issue?.workflow) await service.flows.githubClaims.authorizeDelivery(issue);
  signal.throwIfAborted();
}

export function flowDeliveryProvider(service, ctx, workspace, options = {}) {
  requireThat(
    !service.sharedIssues?.branch || service.sharedIssues.branch !== deliveryTarget(ctx.flow).branch,
    'Choose a code destination outside the shared issue queue.'
  );
  const config = readProjectGitSettings(service.root);
  requireThat(config, 'Configure the repository in GitHub settings before publishing or delivering this issue PR.');
  if (ctx.flow.bossRepair && ctx.block?.kind === 'merge')
    requireRepairDestination(ctx.flow.bossRepair, deliveryTarget(ctx.flow), {
      branch: config.target,
      remote: config.remote,
      repository: config.repository,
    });
  requireThat(
    config.provider === 'github' &&
      /^[\w.-]+\/[\w.-]+$/.test(config.repository) &&
      config.remote === deliveryTarget(ctx.flow).remote,
    'The saved flow and protected delivery repository or remote differ. Reconcile their configuration first.'
  );
  return (
    options.provider ||
    new StrategyProvider(
      workspace.checkout,
      { ...config, target: deliveryTarget(ctx.flow).branch, issueId: ctx.flow.issueId },
      service.root
    )
  );
}

export async function lookupFlowPR(provider, branch, number, { metadataOnly = false } = {}) {
  if (!branch && !Number.isSafeInteger(number)) return null;
  const saved = Number.isSafeInteger(number);
  const pr =
    saved && !(metadataOnly && branch)
      ? await provider.inspect(number)
      : await provider.findIssueBranchPR(branch, number);
  if (pr)
    requirePR(
      (!saved || pr.number === number) &&
        (!branch || pr.head?.ref === branch) &&
        pr.head?.repo?.full_name === provider.config.repository &&
        pr.base?.repo?.full_name === provider.config.repository &&
        typeof pr.base?.ref === 'string',
      'The linked PR source or repository changed. Reconcile the PR on GitHub.'
    );
  return pr;
}

export function observePublicationPR(provider, ctx, options, branch, number) {
  return publicationConnection(ctx, options).read('GitHub PR lookup', () => lookupFlowPR(provider, branch, number));
}

function publicationConnection(ctx, options) {
  return options.connection ?? deliveryConnection(ctx, options.publicationDelay, undefined, options.shared);
}

export async function flowRemoteBranches(provider) {
  const branches = await provider.gh([
    'api',
    `repos/${provider.config.repository}/branches?per_page=100`,
    '--paginate',
    '--jq',
    '.[] | [.name, .commit.sha] | @tsv',
  ]);
  return new Map(
    branches
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\t'))
  );
}

export function flowPRLink(pr) {
  return { number: pr.number, url: pr.html_url, branch: pr.base.ref, state: pr.state, mergedAt: pr.merged_at };
}

export function assertFlowRemote(workspace, remote, repository, direction = 'push') {
  requireThat(
    typeof remote === 'string' && /^[\w.-]+$/.test(remote) && !remote.startsWith('-'),
    'Configure a valid publication remote.'
  );
  const url = git(workspace.checkout, 'remote', 'get-url', ...(direction === 'push' ? ['--push'] : []), remote);
  requireThat(
    [`git@github.com:${repository}`, `https://github.com/${repository}`].some(
      (address) => url === address || url === address + '.git'
    ),
    'The publication remote must match the configured GitHub repository without embedded credentials.'
  );
}

function committedCandidate(workspace, pending) {
  importedOperations(workspace.checkout);
  const head = git(workspace.checkout, 'rev-parse', 'HEAD');
  const tree = git(workspace.checkout, 'rev-parse', 'HEAD^{tree}');
  requireThat(
    pending || !git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all'),
    'Commit the verified working-tree snapshot before publishing. If its content is unchanged, its verification remains valid.'
  );
  return { head, tree, base: workspace.base };
}

function blockVerification(block, attempt = latestCurrentAttempt(block)) {
  if (attempt?.status !== 'completed' && !['publish', 'merge'].includes(block.kind)) return undefined;
  if (block.kind === 'verify') return attempt?.result;
  if (['publish', 'merge', 'update-branch'].includes(block.kind)) return attempt?.result?.verification;
}

export function flowVerificationHead(block) {
  const verification = blockVerification(block);
  return verification?.uncommitted ? undefined : verification?.head;
}

function publicationBlocker(pr, identity, target, draft = false) {
  if (!pr) return null;
  if (pr.user?.login !== identity.slug + '[bot]') return 'This PR was opened manually on GitHub. Manage it there.';
  if (pr.base.ref !== target)
    return `GitHub changed the PR base to ${pr.base.ref}. Accept it in Destination before publishing.`;
  if (pr.merged_at) return 'This PR has already merged.';
  if (pr.state !== 'open') return 'Reopen this PR on GitHub before publishing again.';
  if (Boolean(pr.draft) !== draft)
    return draft
      ? 'Publication did not return an open draft PR.'
      : 'Mark this PR ready for review on GitHub before publishing again.';
  return null;
}

export function publicationCommitAvailable(workspace, revision) {
  try {
    git(workspace.checkout, 'cat-file', '-e', revision + '^{commit}');
    return true;
  } catch {
    return false;
  }
}

async function publicationTargetBlocker(workspace, target, revision, repository, connection) {
  if (!revision) return 'The destination commit is unavailable. Refresh Destination and retry Publish.';
  if (publicationCommitAvailable(workspace, revision)) return null;
  assertFlowRemote(workspace, target.remote, repository, 'fetch');
  try {
    await connection.read('Git fetch', () =>
      fetchIssueTarget(workspace.checkout, target, (command, args) =>
        execute(command, args, {
          cwd: workspace.checkout,
          env: cleanEnvironment(),
          timeout: 30000,
          maxBuffer: 1024 * 1024,
        })
      )
    );
  } catch (error) {
    if (error.deliveryRecovery || transientDatabase(error)) throw error;
    return `Could not fetch ${target.remote}/${target.branch} for comparison. Check Git access to the destination, then retry Publish.`;
  }
  return publicationCommitAvailable(workspace, revision)
    ? null
    : 'The destination changed while preparing publication. Retry Publish to compare its current commit.';
}

async function noChangesPublication(workspace, target, head, pr, repository, connection) {
  if (pr) return null;
  const blocker = await publicationTargetBlocker(workspace, target, target.revision, repository, connection);
  if (blocker) return { status: 'blocked', message: blocker };
  let base;
  try {
    base = git(workspace.checkout, 'merge-base', target.revision, head);
  } catch (error) {
    return {
      status: 'blocked',
      message:
        error.status === 1
          ? 'The issue and destination have no common history locally. Choose a destination that shares the issue history or restore the missing Git history before retrying Publish.'
          : 'Could not compare the issue changes with the destination. Retry Publish after checking the issue checkout.',
    };
  }
  if (git(workspace.checkout, 'diff', '--name-only', base, head)) return null;
  return {
    status: 'blocked',
    message:
      'No changes to publish against the destination. You can close this issue as Cannot Reproduce or keep it open for more work.',
    suggestedResolution: 'cannot-reproduce',
  };
}

function requireStackPublication(ctx, candidate, pr, draft) {
  if (draft) {
    requireThat(stackedMaster(ctx.issue) && !pr, 'A failed stack can only open a new draft PR.');
    return;
  }
  requireStackedProof(ctx.issue, ctx.flow, candidate.head);
}

function publicationBody({ issue, flow }, target) {
  const { fields, wording } = activeGroupRequest(issue, flow);
  const { goal, requestedProof } = fields ?? {};
  const body = [
    ['Goal', goal],
    ['Requested proof', requestedProof],
    ['Original wording', wording],
  ]
    .filter(([, value]) => value?.trim())
    .map(([label, value]) => `## ${label}\n\n${value}`)
    .join('\n\n');
  if (target === bossBatchTarget && directMaster(issue, flow)) return '<!-- timey:direct-master -->\n\n' + body;
  return body;
}

function publicationCandidate(service, ctx, workspace) {
  const pending = publicationMerge(ctx, workspace);
  const candidate = committedCandidate(workspace, pending);
  if (ctx.flow.preservedContributions?.length) requireGroupProof(ctx.issue, ctx.flow, candidate.tree, {}, service.root);
  return { candidate, pending };
}

export async function prepareFlowPublication(service, ctx, workspace, options = {}) {
  const provider = flowDeliveryProvider(service, ctx, workspace, options);
  const connection = publicationConnection(ctx, options);
  const { branch: target, remote } = deliveryTarget(ctx.flow);
  checkImportTarget(target);
  requireThat(target, 'Choose a destination on the configured remote before publishing.');
  requireThat(workspace.branch !== target, 'Publication must use the saved issue branch, separate from the target.');
  requireThat(provider.credentials, 'PR publication requires configured GitHub App credentials.');
  git(workspace.checkout, 'check-ref-format', '--branch', workspace.branch);
  const identity = await connection.read('GitHub App authentication', () => provider.credentials.session());
  assertFlowRemote(workspace, remote, provider.config.repository);
  const pr = Object.hasOwn(options, 'observedPR')
    ? options.observedPR
    : await observePublicationPR(
        provider,
        ctx,
        { ...options, connection },
        workspace.branch,
        ctx.flow.destination?.pr ?? workspace.pr
      );
  const link = pr && flowPRLink(pr);
  const blocked = (message) => ({ preview: { status: 'blocked', message, pr: link } });
  const blocker = publicationBlocker(pr, identity, target);
  if (blocker) return blocked(blocker);
  const { candidate, pending } = publicationCandidate(service, ctx, workspace);
  requireStackPublication(ctx, candidate, pr, options.stackedDraft);
  const branches = await connection
    .read('GitHub branch lookup', () => flowRemoteBranches(provider))
    .catch((error) => {
      if (error.deliveryRecovery || transientDatabase(error)) throw error;
      throw Error('Couldn’t check branches. Retry Publish when GitHub is available.');
    });
  if (!branches.has(target)) return blocked('Branch unavailable. Choose another destination before publishing.');
  const noChanges = await noChangesPublication(
    workspace,
    { branch: target, remote, revision: branches.get(target) },
    candidate.head,
    pr,
    provider.config.repository,
    connection
  );
  if (noChanges) return { preview: noChanges };
  if (service.sharedIssues) {
    const tracking = `refs/remotes/${remote}/${target}`;
    const base = git(workspace.checkout, 'merge-base', tracking, candidate.head);
    if (git(workspace.checkout, 'diff', '--name-only', base, candidate.head, '--', ...queueReportPaths()))
      return blocked('Shared issue report changes require a separate queue PR.');
  }
  const title = ctx.issue.title;
  const body = pr ? undefined : publicationBody(ctx, target) + sharedMembers(options.shared?.group);
  const previousHead = pr?.head.sha ?? branches.get(workspace.branch);
  const changes = {
    ...(pending && { pendingMerge: true }),
    branch: workspace.branch,
    target,
    title,
    head: candidate.head,
    body,
    pr: link,
    previousTitle: pr?.title,
    previousHead,
    push: previousHead !== candidate.head,
    rename: Boolean(pr && pr.title !== title),
  };
  const preview = {
    ...changes,
    status: !pending && pr && !changes.push && !changes.rename ? 'current' : 'confirm',
    token: digest(JSON.stringify(changes)),
  };
  return {
    preview,
    candidate,
    pending,
    provider,
    pr,
    remote,
    identity,
    connection,
    destinationRevision: branches.get(target),
  };
}

function sharedMembers(group) {
  if (!group || group.members.length < 2) return '';
  const rows = group.selected.filter((item) => group.members.includes(item.issue));
  return (
    '\n\n## Included issues\n' +
    rows.map(({ issue, title, candidate }) => '- ' + issue + ' ' + title + ' (' + candidate.commit + ')').join('\n')
  );
}

function pendingPublication(ctx) {
  const attempts = ctx.block.attempts ?? [];
  const last = attempts.findLastIndex((attempt) => attempt.invalidatedAt || attempt.status === 'completed');
  return attempts.slice(last + 1).findLast((attempt) => !attempt.cancelledByEdit && attempt.publicationReceipt)
    ?.publicationReceipt;
}

function confirmPublicationReceipt(receipt, { preview, provider, pr }) {
  requireThat(
    [
      preview.status === 'current',
      preview.head === receipt.head,
      preview.branch === receipt.branch,
      preview.target === receipt.target,
      preview.title === receipt.title,
      provider.config.repository === receipt.repository,
      pr?.number === receipt.pr,
    ].every(Boolean),
    'Could not confirm the recorded publication on GitHub. Review the PR before publishing again.'
  );
}

async function preparePublicationAttempt(service, ctx, workspace, options, updating = false) {
  const automatic = ctx.input?.automaticPublication === true;
  requireThat(
    automatic || ctx.input?.confirmed === true,
    'Confirm publication of this issue branch and PR explicitly.'
  );
  const receipt = automatic && pendingPublication(ctx);
  const source = receipt && !workspace.pr ? { ...workspace, pr: receipt.pr } : workspace;
  const prepared = await prepareFlowPublication(service, ctx, source, options);
  const { preview, provider, pr, connection } = prepared;
  requireThat(preview.status !== 'blocked', preview.message);
  if (receipt) confirmPublicationReceipt(receipt, prepared);
  const group = options.shared?.group;
  if ([pr, group?.resumedAt, !group?.pr, group?.selected.length > 1].every(Boolean))
    requireThat(
      preview.status === 'current' && group.assembly?.commit === preview.head,
      'The existing PR differs from the selected assembly. Reconcile the PR before retrying Publish.'
    );
  requireThat(
    updating || automatic || preview.token === ctx.input.previewToken,
    'Publish changed. Review the updated preview before publishing.'
  );
  if (pr && preview.status === 'confirm')
    await connection.read('GitHub PR protection', () =>
      assertPublicationIdle(provider, pr, workspace.branch, preview.target)
    );
  return prepared;
}

function retainPublicationFailure(error, { ctx, candidate, preview, folder, evidence }) {
  if (!Number.isInteger(error.githubStatus)) return;
  const path = join(folder, 'github-response.json');
  writeJson(path, {
    attemptId: ctx.attempt.id,
    status: error.githubStatus,
    response: error.githubResponse,
    head: candidate.head,
    target: preview.target,
    at: new Date().toISOString(),
  });
  evidence.push({
    key: 'githubResponse',
    path,
    label: 'Sanitized GitHub publication response',
    sha256: digest(readFileSync(path)),
  });
}

async function refreshPublication(service, ctx, workspace, folder, options, prepared) {
  const evidence = [];
  for (let updates = 0; ; updates++) {
    const { destinationRevision: revision, candidate, provider, connection, remote, preview } = prepared;
    const blocker = await publicationTargetBlocker(
      workspace,
      { branch: preview.target, remote },
      revision,
      provider.config.repository,
      connection
    );
    requireThat(!blocker, blocker);
    if (!prepared.pending && git(workspace.checkout, 'merge-base', revision, candidate.head) === revision) {
      requireThat(
        !updates || ctx.input.automaticPublication,
        'Publish changed. Review the updated preview before publishing.'
      );
      return { ...prepared, evidence };
    }
    requireThat(updates < 3, 'The destination keeps changing. Retry Publish.');
    const updated = await updatePublication(service, ctx, workspace, folder, options, prepared);
    evidence.push(...updated.evidence);
    prepared = await preparePublicationAttempt(service, ctx, workspace, options, true);
    requireThat(prepared.candidate.head === updated.head, 'The issue changed during the update. Retry Publish.');
  }
}

async function authorizePublication(service, ctx, workspace, options, prepared) {
  if (options.shared) requireSelectedCommits(workspace, options.shared.group, prepared.candidate.head);
  await options.authorizeMembers?.();
  await requireOpenDeliveryIssues(service, ctx, options.relatedIssues);
  if (!options.deliverySlot) return;
  const { connection, provider, preview, destinationRevision } = prepared;
  const branches = await connection.read('GitHub branch lookup', () => flowRemoteBranches(provider));
  requireThat(
    branches.get(preview.target) === destinationRevision,
    'The destination changed before publication. Retry Publish to update the issue branch.'
  );
  await options.deliverySlot();
  ctx.signal.throwIfAborted();
}

async function prepareSharedPublication(service, ctx, workspace, folder, options, initial) {
  if (!options.deliverySlot) return initial;
  const { shared } = options;
  const refreshed = await refreshPublication(service, ctx, workspace, folder, options, initial).catch(async (error) => {
    if (shared && !shared.group.pr && error.message.startsWith('Resolve the destination conflicts')) {
      git(workspace.checkout, 'merge', '--abort');
      await shared.update({ members: [], conflicts: { [ctx.issue.id]: error.message } });
    }
    throw error;
  });
  if (!shared || shared.group.selected.length === 1) return refreshed;
  const evidence = await assembleDelivery(service, ctx, workspace, options, folder);
  const assembled = await preparePublicationAttempt(service, ctx, workspace, options);
  return { ...assembled, evidence: refreshed.evidence.concat(evidence) };
}

export async function publishFlowPR(service, ctx, workspace, folder, options) {
  try {
    ctx.onPhase?.('publication');
    const initial = await preparePublicationAttempt(service, ctx, workspace, options);
    requireThat(!initial.pending || options.deliverySlot, 'This pending merge requires its Publish PR delivery slot.');
    const prepared = await prepareSharedPublication(service, ctx, workspace, folder, options, initial);
    return await publishPrepared(service, ctx, workspace, folder, options, prepared);
  } catch (error) {
    if (!error.deliveryRecovery) throw error;
    return pausedPublication(error, workspace, error.evidence ?? []);
  }
}

async function publishPrepared(service, ctx, workspace, folder, options, prepared) {
  const trees = [];
  const required = new Map();
  for (;;) {
    await options.shared?.observe?.();
    const authorize = () => authorizePublication(service, ctx, workspace, options, prepared);
    if (options.shared)
      options.shared.revalidate = async () => {
        requirePublicationHead(workspace, prepared.preview.head);
        await currentPublicationPR(ctx, workspace, prepared, options);
        await authorize();
      };
    ctx.onPhase?.('publication', { pr: prepared.pr?.number });

    try {
      return await writePublication(service, ctx, workspace, folder, options, { ...prepared, authorize, required });
    } catch (error) {
      if (!canRepairPublication(ctx, options, prepared, error)) throw error;
      const stop = reserveSourceRepair(trees, prepared.candidate.tree);
      if (stop) throw Object.assign(error, { message: stop + ' ' + error.message });
      folder = join(folder, 'publication-repair-' + trees.length);
      prepared = await repairPublication(
        { service, ctx, workspace, folder, options, prepared },
        error,
        trees.length
      ).catch((failure) => {
        failure.evidence = [...error.evidence, ...(failure.evidence ?? [])];
        throw failure;
      });
    }
  }
}

function canRepairPublication(ctx, options, prepared, error) {
  return [
    ctx.input?.automaticPublication === true,
    options.deliverySlot,
    options.repair,
    error.code === 'ci-failure',
    error.failedRevision === prepared.candidate.head,
    error.retainedChecks,
    !ctx.signal.aborted,
    !['permission', 'cancelled', 'infrastructure'].includes(failureKind(error)),
  ].every(Boolean);
}

async function repairPublication({ service, ctx, workspace, folder, options, prepared }, error, round) {
  const { head, tree } = prepared.candidate;
  mkdirSync(folder, { recursive: true });
  const failure = retainMergeRepairEvidence(service.root, workspace.checkout, ctx.attempt.id, error, round, folder);
  await options.deliverySlot();
  ctx.signal.throwIfAborted();
  requirePublicationHead(workspace, head);
  ctx.onPhase?.('repair');
  const repair = await options.repair(error, round, {
    workspace,
    folder,
    conversation: {},
    evidence: failure.evidence,
    failedChecks: failure.failedChecks,
  });
  error.evidence.push(...(repair.evidence ?? []));
  requireThat(repair.status !== 'blocked', repair.summary);
  ctx.signal.throwIfAborted();
  await options.deliverySlot();
  const next = await preparePublicationAttempt(service, ctx, workspace, options);
  requireThat(
    next.candidate.tree !== tree && git(workspace.checkout, 'merge-base', head, next.candidate.head) === head,
    'Publish repair must commit a changed tree that retains the failed candidate.'
  );
  requireThat(
    next.destinationRevision === prepared.destinationRevision && next.preview.status === 'confirm',
    'Publication changed during repair. Review the updated preview.'
  );
  return { ...next, evidence: error.evidence };
}

function pausedPublication(error, workspace, evidence, details = {}) {
  return {
    status: 'blocked',
    summary: error.message,
    result: { ...details, deliveryRecovery: error.deliveryRecovery },
    evidence,
    workspace,
  };
}

function publishedPR(prepared, published) {
  return {
    pr: published.number,
    url: published.html_url,
    title: published.title,
    head: prepared.candidate.head,
    target: published.base?.ref ?? prepared.preview.target,
  };
}

// Only replace the original dev-only hook. Leave custom hooks and repository settings intact.
function publicationEnvironment(checkout, revision) {
  const environment = { TIMEY_FACTORY_DESTINATION: revision ?? '' };
  const hook = resolve(checkout, git(checkout, 'rev-parse', '--git-path', 'hooks/pre-push'));
  if (hook !== resolve(checkout, '.githooks/pre-push') || !existsSync(hook)) return environment;
  if (digest(readFileSync(hook)) !== 'edc6281d0d5b6858f9fc33a449adde6bc4dec4c242b1aa324fbbb59bd42ce9a3')
    return environment;
  const hooks = resolve(import.meta.dirname, '../../.githooks');
  accessSync(join(hooks, 'pre-push'), constants.X_OK);
  return { ...environment, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks };
}

function rejectedPublicationAudit(error, branch, before) {
  const output = error.commandOutput ?? '';
  const check = output.match(/^Checking refs\/heads\/(\S+) before push against ([a-f0-9]{40,64})$/m);
  if (!check || check[1] !== branch || (before && check[2] !== before)) return false;
  return /^FAIL fallow: /m.test(output);
}

async function pushPublication(ctx, workspace, options, prepared, log) {
  const { preview, candidate, provider, remote, connection } = prepared;
  const validateRemote = () => assertFlowRemote(workspace, remote, provider.config.repository);
  const request = {
    workspace,
    remote,
    head: candidate.head,
    before: preview.previousHead,
    invoke: (command, args) =>
      executeDeliveryGit(options.execute, {
        command,
        args,
        cwd: workspace.checkout,
        environment:
          args[0] === 'push' ? publicationEnvironment(workspace.checkout, prepared.destinationRevision) : undefined,
        log,
        signal: ctx.signal,
        onProgress: ctx.onProgress,
      }),
    validateRemote,
    revalidate: async (replaying) => {
      requirePublicationHead(workspace, candidate.head);
      validateRemote();
      if (replaying) await confirmPublicationPush(workspace, prepared);
      await prepared.authorize();
    },
    resume: resumeDeliveryWrite(ctx, 'Git push'),
  };
  try {
    await recoverDeliveryPush(connection, request);
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (!rejectedPublicationAudit(error, workspace.branch, preview.previousHead)) throw error;
    if (error.hookSetup)
      return recoverHook(ctx, workspace.checkout, log + '.recovery', error, () =>
        recoverDeliveryPush(connection, { ...request, resume: true })
      );
    ctx.onProgress(
      'The pre-push Fallow audit failed. Rechecking the branch and retrying once with the same commit.\n',
      true
    );
    await recoverDeliveryPush(connection, { ...request, resume: true });
  }
}

function requirePublicationHead(workspace, head) {
  requireThat(
    committedCandidate(workspace).head === head,
    'Publish changed. Review the updated preview before publishing.'
  );
}

function retainPublicationLog(evidence, log) {
  if (existsSync(log)) evidence.push({ key: 'log', path: log, label: 'Issue branch publication output' });
}

async function writePublication(service, ctx, workspace, folder, options, prepared) {
  const { preview, candidate } = prepared;
  const log = join(folder, 'publish.log');
  const evidence = prepared.evidence ?? [];
  const completed = [];
  try {
    requirePublicationHead(workspace, candidate.head);
    if (preview.status === 'confirm') {
      service.guard(service.root, { id: ctx.attempt.id, issues: [ctx.issue.id] }, 'implement', workspace.base);
      const project = await runImported(workspace.checkout, folder, ctx.signal, 'verify', prepared.destinationRevision);
      evidence.push(
        ...(project?.evidence ??
          (await prePublishBrowserEvidence(ctx, workspace, candidate, folder, options.execute, prepared.required)))
      );
      requirePublicationHead(workspace, candidate.head);
      requireImportedReport(evidence, workspace.checkout, prepared.destinationRevision);
    }
    if (preview.push) {
      await pushPublication(ctx, workspace, options, prepared, log);
      completed.push('Pushed the issue commit.');
    }
    ctx.signal.throwIfAborted();
    requirePublicationHead(workspace, candidate.head);
    ctx.onProgress('Writing the GitHub PR.\n', true);
    const published = await updateFlowPR(ctx, workspace, prepared, options);
    retainPublicationLog(evidence, log);
    return {
      result: { ...publishedPR(prepared, published), title: published.title || preview.title },
      evidence,
      workspace: { ...workspace, pr: published.number },
      summary: preview.status === 'current' ? 'PR is up to date.' : 'Published the issue PR.',
    };
  } catch (error) {
    retainPublicationLog(evidence, log);
    retainPublicationFailure(error, { ctx, candidate, preview, folder, evidence });
    return handlePublicationFailure(error, workspace, prepared, evidence, completed);
  }
}

async function handlePublicationFailure(error, workspace, prepared, evidence, completed) {
  const { candidate, provider, pr } = prepared;
  if (error.deliveryRecovery) return pausedPublication(error, workspace, evidence, { head: candidate.head, completed });
  if (transientDatabase(error) || !completed.length) {
    error.evidence = [...evidence, ...(error.evidence ?? [])];
    throw error;
  }
  const current = pr && ((await lookupFlowPR(provider, workspace.branch, pr.number).catch(() => null)) || pr);
  return {
    status: 'blocked',
    summary: `${error.githubStatus === 422 ? 'Publication blocked.' : 'Needs retry.'} ${completed.join(' ')} ${error.message}`,
    result: current
      ? { ...publishedPR(prepared, current), head: current.head?.sha, completed }
      : { head: candidate.head, completed },
    evidence,
    workspace: current ? { ...workspace, pr: current.number } : workspace,
  };
}

function publicationMatches(pr, latest, preview, head) {
  return (
    (latest?.number ?? null) === (pr?.number ?? null) &&
    (!latest ||
      (latest.state === 'open' &&
        !latest.draft &&
        latest.base.ref === preview.target &&
        latest.title === pr.title &&
        latest.head.sha === head))
  );
}

async function confirmPublicationPush(workspace, { provider, pr, preview }) {
  const latest = await lookupFlowPR(provider, workspace.branch, pr?.number);
  requireThat(
    publicationMatches(pr, latest, preview, preview.previousHead),
    'The GitHub PR changed during publication. Review Publish again.'
  );
  if (latest) await assertPublicationIdle(provider, latest, workspace.branch, preview.target);
}

async function currentPublicationPR(ctx, workspace, { provider, pr, preview, connection }, options) {
  const inspect = () => connection.read('GitHub PR lookup', () => lookupFlowPR(provider, workspace.branch, pr?.number));
  let latest = await inspect();
  for (
    let poll = 0;
    poll < 15 && pr && preview.push && publicationMatches(pr, latest, preview, preview.previousHead);
    poll++
  ) {
    ctx.onPhase?.('github');
    ctx.onProgress('Waiting for GitHub to observe the pushed PR commit.\n', true);
    await (options.publicationDelay ?? delay)(1000, undefined, { signal: ctx.signal });
    latest = await inspect();
  }
  requireThat(
    publicationMatches(pr, latest, preview, preview.head),
    'The GitHub PR changed during publication. Review Publish again.'
  );
  return latest;
}

function observedPublicationPR(pr, { preview, identity, previous, draft }) {
  if (!pr) return null;
  requireThat(
    !publicationBlocker(pr, identity, preview.target, draft),
    'The GitHub PR changed during publication. Review Publish again.'
  );
  requireThat(pr.head.sha === preview.head, 'The published PR candidate changed. Review Publish again.');
  if (!previous) {
    requireThat(pr.title === preview.title, 'The published PR title changed. Review Publish again.');
    return pr;
  }
  requireThat(
    pr.number === previous.number && pr.state === 'open' && !pr.draft,
    'The GitHub PR changed during publication. Review Publish again.'
  );
  if (pr.title === preview.title) return pr;
  requireThat(pr.title === previous.title, 'The GitHub PR title changed. Review Publish again.');
  return null;
}

async function updateFlowPR(ctx, workspace, prepared, options) {
  const previous = await currentPublicationPR(ctx, workspace, prepared, options);
  const { provider, preview, connection } = prepared;
  if (previous && !preview.rename) {
    if (options.shared?.group.resumedAt && !options.shared.group.pr) await prepared.authorize();
    return previous;
  }
  const operation = previous ? 'GitHub PR title update' : 'GitHub PR creation';
  return connection.reconcile(operation, {
    resume: resumeDeliveryWrite(ctx, operation),
    async observe() {
      const actual = await lookupFlowPR(provider, workspace.branch, previous?.number);
      requireThat(actual || !previous, 'The existing PR is no longer available.');
      return observedPublicationPR(actual, { ...prepared, previous, draft: options.stackedDraft });
    },
    async validate() {
      requirePublicationHead(workspace, preview.head);
      if (previous) await assertPublicationIdle(provider, previous, workspace.branch, preview.target);
      await prepared.authorize();
    },
    write: async () => {
      if (
        ctx.retainEffect &&
        ctx.block.kind === 'publish' &&
        ![options.shared, options.stackedDraft, ctx.flow.bossBatch, ctx.flow.bossContribution].some(Boolean)
      ) {
        await ctx.retainEffect({
          repository: provider.config.repository,
          branch: workspace.branch,
          head: preview.head,
          base: preview.target,
          title: preview.title,
          number: previous?.number,
          author: prepared.identity.slug + '[bot]',
        });
        ctx.signal.throwIfAborted();
      }
      return previous
        ? updatePRTitle(provider, previous.number, preview.title)
        : createPublicationPR(workspace, prepared, options.stackedDraft);
    },
  });
}

async function createPublicationPR(workspace, prepared, draft) {
  const { provider, preview } = prepared;
  try {
    return await provider.publish(workspace, preview.head, {
      title: preview.title,
      body: preview.body,
      ...(draft && { draft: true }),
    });
  } catch (error) {
    if (
      [
        error.deliveryNotDispatched,
        error.githubStatus,
        error.code === 'GITHUB_QUOTA',
        error.name === 'AbortError',
        transientDatabase(error),
        transportFailure(error),
      ].some(Boolean)
    )
      throw error;
    try {
      const actual = await lookupFlowPR(provider, workspace.branch);
      if (actual) return observedPublicationPR(actual, { ...prepared, draft });
    } catch (lookupError) {
      error.message += ' ' + lookupError.message;
    }
    error.message += ' Review the issue branch on GitHub before retrying Publish.';
    error.deliveryRecovery = { operation: 'GitHub PR creation', outcome: 'uncertain', message: error.message };
    throw error;
  }
}

async function updatePRTitle(provider, number, title) {
  const published = JSON.parse(
    await provider.gh([
      'api',
      `repos/${provider.config.repository}/pulls/${number}`,
      '--method',
      'PATCH',
      '-f',
      'title=' + title,
    ])
  );
  requireThat(published.title === title, 'GitHub did not confirm the PR title update.');
  return published;
}

export async function assertPublicationIdle(provider, pr, branch, target = provider.config.target) {
  const { config } = provider;
  requireThat(
    pr.state === 'open' &&
      !pr.merged_at &&
      pr.head?.ref === branch &&
      pr.head.repo?.full_name === config.repository &&
      pr.base?.ref === target &&
      pr.base.repo?.full_name === config.repository,
    'The existing PR is closed, merged or has a different source or target. Reconcile it before publication.'
  );
  requireThat(!pr.auto_merge, 'Remove this PR from auto-merge before publishing a candidate.');
  const [owner, name] = config.repository.split('/');
  const result = JSON.parse(
    await provider.gh([
      'api',
      'graphql',
      '-f',
      'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){autoMergeRequest{enabledAt} mergeQueueEntry{id}}}}',
      '-f',
      'owner=' + owner,
      '-f',
      'name=' + name,
      '-F',
      'number=' + pr.number,
    ])
  );
  const observed = result.data?.repository?.pullRequest;
  requireThat(
    !result.errors?.length && observed?.autoMergeRequest === null && observed.mergeQueueEntry === null,
    'Remove this PR from auto-merge and the merge queue before publishing a candidate.'
  );
}

function outstandingHostedWork(work) {
  return work.flatMap(currentGroupAttempts).flatMap((attempt) =>
    (attempt?.result?.hostedProof ?? []).map((check) => ({
      check,
      status: 'missing',
      attemptId: attempt.id,
      head: attempt.result.head,
      tree: attempt.result.tree,
    }))
  );
}

function closureWorkProof(ctx, candidate, deliveredTree) {
  const proof = deliveryWorkProof(ctx, candidate, deliveredTree);
  if (!singleRunMaster(ctx.issue)) return proof;
  const { requirements: _requirements, groupAttempts: _groupAttempts, ...masterProof } = proof;
  return masterProof;
}

export function deliveryWorkProof(ctx, candidate, deliveredTree, orderedReplays) {
  const proofTree = deliveredTree ?? candidate.tree;
  const requested = activeGroupRequest(ctx.issue, ctx.flow).fields?.requestedProof;
  const work = upstreamBlocks(ctx.block, ctx.flow.blocks).filter(({ kind }) => kind === 'work');
  return {
    requested,
    openBrowserReplays: unresolvedWorkReplays(
      upstreamBlocks(ctx.block, ctx.flow.blocks),
      candidate.head ?? candidate.commit,
      orderedReplays
    ),
    hostedProof: outstandingHostedWork(work),
    ...(ctx.issue.issue_group && {
      children: groupChildren(ctx.issue).map(({ id, title, requestedProof }) => ({ id, title, requestedProof })),
      requirements: groupLiveProofSummary(
        ctx.issue,
        ctx.flow,
        { head: candidate.head ?? candidate.commit, tree: candidate.tree },
        ctx.evidenceRoot,
        ctx.liveProofRequirements
      ),
      groupAttempts: work
        .flatMap(({ attempts }) => attempts)
        .filter((attempt) => attempt.artifacts?.files?.subIssueProof && !attempt.cancelledByEdit)
        .map((attempt) => retainedGroupAttempt(ctx.evidenceRoot, attempt)),
    }),
    attempts: work.flatMap((block) =>
      currentGroupAttempts(block).map((attempt) => retainedWorkProof(ctx, block.id, attempt, proofTree))
    ),
  };
}

function retainedWorkProof({ evidenceRoot: root, flow }, blockId, attempt, candidateTree) {
  const file = attempt?.artifacts?.files?.proof;
  const { status, id } = attempt ?? {};
  const result = attempt?.result ?? {};
  const completed = status === 'completed' ? result : {};
  const { tree } = result;
  const record = {
    blockId,
    attemptId: id,
    head: result.head,
    tree,
    checkout: result.checkout ?? flow.workspace?.checkout,
    uncommitted: result.uncommitted,
    orderedBrowserReplay: result.orderedBrowserReplay,
    tutorialRequirements: completed.tutorialRequirements,
    focusedTests: completed.focusedTests,
    focusedContext: completed.focusedContext,
    browserCoverage: completed.browserCoverage,
  };
  if (status !== 'completed' || !file?.sha256) return { ...record, status: 'missing' };
  try {
    if (digest(readFileSync(evidencePath(root, file.path, file.sha256))) === file.sha256)
      return { ...record, status: tree === candidateTree ? 'retained' : 'different-tree', file };
  } catch {
    // A missing proof file is recorded as a gap.
  }
  return { ...record, status: 'unavailable', file };
}

function closureSource(flow, workspace, merged) {
  const { checkout } = workspace;
  if (flow.sourceCheckpoint && flow.workspace?.checkout !== checkout)
    requireThat(
      merged?.head && merged.revision,
      'The restored checkout needs the recorded PR head and merge revision.'
    );
  if (!merged) return { checkout, sourceBranch: workspace.branch };
  const recorded = flow.workspace ?? (flow.sourceCheckpoint ? null : workspace);
  const linkedPRs = [flow.destination?.pr, recorded?.pr];
  requireThat(recorded?.branch, 'The merged PR needs its recorded source branch before accepting.');
  requireThat(
    linkedPRs.every((pr) => pr == null || pr === merged.pr),
    'The merged PR differs from the linked issue PR.'
  );
  return { checkout, sourceBranch: recorded.branch };
}

export async function flowClosureArtifact(service, ctx, workspace, folder, options = {}) {
  ctx = { ...ctx, evidenceRoot: service.root, checkApproval: options.checkApproval, reviewCache: options.reviewCache };
  requireThat(ctx.input?.confirmed === true, 'Accept the recorded result explicitly before closing this issue.');
  const type = ctx.details?.type ?? requestData(ctx.flow).fields?.type ?? ctx.flow.routeType;
  requireThat(issueTypes.includes(type), 'Missing issue type. Set the issue type in Request before closing.');
  if (type === 'investigation') return investigationClosureArtifact(ctx, workspace);
  const provider = flowDeliveryProvider(service, ctx, workspace, options);
  const merged = mergedDelivery(ctx.flow);
  const source = closureSource(ctx.flow, workspace, merged);
  const pr = merged ? { number: merged.pr } : await provider.findByBranch(source.sourceBranch, provider.config.target);
  requireThat(pr, 'No PR exists for this issue branch. Publish and merge its PR before closing.');
  if (merged?.batch) {
    const { delivered, boss } = await batchClosureDelivery(service, ctx, provider, source, merged);
    return recordClosureDelivery(ctx, workspace, folder, provider, delivered, boss, options.replayBossProof);
  }
  const delivered = await inspectClosurePR(
    service,
    provider,
    { ...source, reviewCache: options.reviewCache },
    ctx.flow,
    merged,
    pr.number
  );
  return recordClosureDelivery(ctx, workspace, folder, provider, delivered, undefined, options.replayBossProof);
}

function reviewDelivery(cache, provider, number, delivery, inspect) {
  if (!cache || !delivery) return inspect();
  const key = JSON.stringify([
    'external',
    provider.config.repository,
    provider.config.target,
    number,
    delivery.head,
    delivery.revision,
    delivery.tree,
  ]);
  if (!cache.has(key)) cache.set(key, inspect());
  return cache.get(key);
}

async function inspectClosurePR(service, provider, source, flow, merged, number) {
  const delivered = await reviewDelivery(source.reviewCache, provider, number, merged, () =>
    provider.inspectExternalDelivery(number, {
      requiredChecksOnly: true,
      ...(merged?.head && {
        checkScope: source.preview ? service : (service.projectStores ?? service),
        verifyRepair: (pr, state) => verifySubsequentRepair(service, provider, source, flow, merged, pr, state),
      }),
    })
  );
  assertMatchingDelivery(flow, source.sourceBranch, number, delivered, merged);
  verifyIncludedMember(flow, source, merged);
  if (merged?.tree)
    requireThat(
      git(source.checkout, 'rev-parse', delivered.head + '^{tree}') === merged.tree,
      'The merged PR head differs from the recorded candidate tree.'
    );
  retainRequiredRepair(service, provider, merged, delivered);
  return delivered;
}

function verifyIncludedMember(flow, source, merged) {
  const group = merged?.sharedDelivery;
  if (!group) return;
  const selected = group.selected.filter((row) => row.issue === flow.issueId);
  requireThat(
    selected.length === 1 && group.members.includes(flow.issueId),
    'Confirm this issue belongs to the shared PR.'
  );
  requireSelectedCommits({ checkout: source.checkout }, { members: [flow.issueId], selected }, merged.head);
}

export async function previewRequiredRepair(service, issue, flow, workspace, options, paths) {
  const merged = mergedDelivery(flow);
  if (!merged?.head || merged.batch || !workspace) return;
  const provider = flowDeliveryProvider(service, { issue, flow }, workspace, options);
  const source = { ...closureSource(flow, workspace, merged), preview: true, reviewCache: options?.reviewCache };
  const delivered = await inspectClosurePR(service, provider, source, flow, merged, merged.pr);
  if (delivered.requiredRepair) paths?.push(repairPath(service, provider, merged));
  return delivered.requiredRepair;
}

function requireSharedAcceptance(flow, artifact) {
  const delivery = mergedDelivery(flow);
  if (!(delivery?.sharedDelivery?.members.length > 1)) return;
  requireThat(
    artifact?.revision === delivery.head && artifact.delivered?.commit === delivery.revision,
    'Verify this issue’s individual proof for the shared PR before closing as Fixed.'
  );
}

export function requireBossFocusedProof(flow, artifact) {
  requireSharedAcceptance(flow, artifact);
  if (!individualBossContribution(flow)) return;
  const proof = artifact?.bossFocusedProof?.current;
  requireThat(
    proof?.candidate.tree,
    'Close as Fixed requires retained focused proof on the delivered Boss tree. The closure evidence or delivered tree is unavailable.'
  );
  requireThat(
    proof.focusedScopeRecorded,
    'Close as Fixed requires retained focused proof on the delivered Boss tree. The required focused checks are unavailable.'
  );
  const outstanding = proof.checks.filter(({ status }) => status !== 'passed');
  requireThat(
    !outstanding.length,
    'Close as Fixed requires retained passing focused proof on the delivered Boss tree. ' +
      outstanding.map(({ command, status }) => command.join(' ') + ' (' + status + ')').join(', ') +
      '.'
  );
}

function matchesBatchDelivery({ revision, tested, merge }, pr) {
  return (
    revision === pr.mergeCommit &&
    (!tested || tested.commit === pr.head) &&
    (!merge?.parents || merge.parents[1] === pr.head) &&
    (!merge || !tested || merge.tree === tested.tree)
  );
}

async function batchClosureDelivery(service, ctx, provider, { checkout, sourceBranch }, merged) {
  const boss = new BossDelivery(
    service.projectStores.coordination,
    provider.config.repository,
    deliveryTarget(ctx.flow).branch
  );
  const batch = await boss.contributionBatch(ctx.issue.id, merged);
  requireThat(batch?.delivery, 'Wait for the final Boss batch PR to deliver this issue before closing it.');
  const contribution = batch.included[ctx.issue.id];
  requireThat(
    contribution?.pr === merged.pr &&
      contribution.revision === merged.revision &&
      (!merged.head || merged.head === contribution.head),
    'The contribution does not match the batch receipt.'
  );
  const finalPR = await reviewDelivery(ctx.reviewCache, provider, batch.delivery.pr, batch.delivery, () =>
    provider.inspectExternalDelivery(batch.delivery.pr, { requiredChecksOnly: true })
  );
  requireThat(
    matchesBatchDelivery(batch.delivery, finalPR),
    'The final Boss batch PR no longer matches its delivery receipt.'
  );
  const pr = await lookupFlowPR(provider, sourceBranch, merged.pr);
  const { branch: contributionBranch } = contributionOrigin(batch, contribution);
  requireThat(
    pr?.merged_at &&
      pr.merge_commit_sha === contribution.revision &&
      pr.base.ref === contributionBranch &&
      pr.head.sha === contribution.head,
    'The integrated PR no longer matches its batch receipt.'
  );
  const delivered = {
    ...finalPR,
    number: pr.number,
    url: pr.html_url,
    head: contribution.head,
    branch: sourceBranch,
    mergedAt: pr.merged_at,
    mergeCommit: contribution.revision,
    batchDelivery: batch.delivery,
    batchCI: closureCI(
      finalPR.number,
      {
        commit: finalPR.head,
        tree: batch.delivery.tested?.tree,
      },
      finalPR
    ),
  };
  const commands = (contribution.proof?.requirements ?? []).flatMap(({ command }) => (command ? [command] : []));
  const tree = localDeliveryIdentity(checkout, contribution.head)?.tree;
  const history = await bossContributionDelivery(
    service,
    ctx.flow,
    ctx.issue.id,
    merged,
    {
      ...batch,
      included: { ...batch.included, [ctx.issue.id]: { ...contribution, mergedAt: pr.merged_at } },
    },
    tree
  );
  const finalEvidence = await batchCloseEvidence(service, batch.issue, batch.delivery, {
    commit: finalPR.head,
    tree: localDeliveryIdentity(checkout, finalPR.head)?.tree,
  });
  return {
    delivered,
    boss: {
      checkout,
      members: Object.keys(batch.included).sort(),
      commands,
      ...finalEvidence,
      history,
    },
  };
}

export async function batchCloseEvidence(service, id, delivery, fallback) {
  if (!id) return { receipt: {} };
  const { root, projectStores } = service;
  const record = await projectStores?.readIssue?.(id).catch((error) => {
    if (error.code !== 'STORE_ISSUE_MISSING') throw error;
  });
  if (!record?.flow) return { receipt: {} };
  const { commit: head, tree: observedTree } = delivery.tested ?? fallback ?? {};
  if (!head) return { receipt: {} };
  const tree = observedTree ?? (delivery.merge?.parents?.[1] === head ? delivery.merge.tree : undefined);
  if (!tree) return { receipt: {} };
  await hydrateProjectEvidence(service, id);
  const { file, data: receipt } = resolveDeliveryReceipt(root, record.flow, {
    head,
    tree,
    pr: delivery.pr,
    revision: delivery.revision,
    receiptSha256: delivery.receiptSha256,
  });
  if (!receipt) return { receipt: {} };
  const repairs = closureRepairRevisions(root, record.flow).map((repair) => ({
    ...repair,
    issueId: id,
    evidence: repair.evidence.map((ref) => ({ ...ref, issueId: id })),
  }));
  const recovery = bossCloseRecovery(record.flow, mergedDelivery(record.flow));
  const recovered = recovery ? recoverBossProof(root, receipt, recovery.attempts, recovery) : receipt;
  return {
    file: { ...file, issueId: id },
    receipt: ownedBatchProof(root, recovered, delivery, repairs, id),
    issueId: id,
    repairs,
  };
}

function ownedBatchProof(root, receipt, fullSuite, repairs, issueId) {
  const { browser, orderedBrowserReplays, ...data } = receipt;
  const priorRepairs = deliveryRepairs(data, repairs);
  const browserReplays = receiptBrowserReplays({
    ...receipt,
    featureProof: { repairs: priorRepairs },
  });
  return {
    ...data,
    fullSuite,
    featureProof: { ...data.featureProof, repairs: priorRepairs.map(({ replays, ...repair }) => repair) },
    browserReplays: browserReplays.map((replay) => ownedBatchBrowser(root, replay, issueId)),
    bossChecks: [...focusedCommandReplays(priorRepairs), ...(data.bossChecks ?? [])].map((replay) =>
      ownedCloseReplay(replay, issueId)
    ),
  };
}

function ownedBatchBrowser(root, replay, issueId) {
  const { scenarios, environment } = retainedBrowserReplay((file) => readProofAttachment(root, file), replay);
  return { ...ownedCloseReplay(replay, issueId), scenarios, environment, scope: 'boss-batch' };
}

function assertMatchingDelivery(flow, sourceBranch, number, delivered, merged) {
  const expected = [
    delivered.number === number,
    delivered.branch === publicationBranch(merged, sourceBranch),
    delivered.target === deliveryTarget(flow).branch,
    delivered.mergedAt,
    delivered.mergeCommit,
    delivered.targetRevision,
    delivered.head === (merged?.head ?? delivered.head),
    delivered.mergeCommit === (merged?.revision ?? delivered.mergeCommit),
  ];
  requireThat(
    expected.every(Boolean),
    'The merged PR does not match the recorded issue candidate and target. Reconcile its delivery before accepting.'
  );
}

function closureCI(pr, candidate, { checks = [], jobs, evidence }) {
  return {
    pr,
    candidate,
    checks,
    jobs,
    evidence,
    ...(!checks.length && !jobs?.length && { unavailable: 'No CI observations were retained for this candidate.' }),
  };
}

function closureIssueCI(root, delivered, candidate, receipt) {
  if (receipt) {
    try {
      const { checks, jobs } = JSON.parse(readFileSync(retainedEvidencePath(root, receipt.path, receipt.sha256)));
      if (checks?.length || jobs?.length)
        return closureCI(delivered.number, candidate, { checks, jobs, evidence: receipt });
    } catch {
      // The receipt may no longer be readable. Retain the gap or the direct PR observations.
    }
  }
  return closureCI(delivered.number, candidate, delivered.batchDelivery ? {} : delivered);
}

function closureBrowserGap(browser, repairBrowserProof, featureProof) {
  if (!browser && !repairBrowserProof && featureProof?.current?.status !== 'passed')
    return { browserUnavailable: 'No retained matching browser proof covers the delivery.' };
}

function closureDeliveryReceipt(ctx, candidate, delivered, boss) {
  if (boss) {
    const { unavailable, deliveryReceipt } = boss.history.history;
    return unavailable ? undefined : deliveryReceipt;
  }
  const resolved = resolveDeliveryReceipt(ctx.evidenceRoot, ctx.flow, {
    ...candidate,
    pr: delivered.number,
    revision: delivered.mergeCommit,
  });
  if (resolved.data) return resolved.file;
  if (resolved.file && standaloneDelivery(ctx))
    throw Error(resolved.unavailable + ' Restore the original Merge receipt before closing.');
}

function standaloneDelivery({ flow, issue }) {
  return !flow.bossBatch && !individualBossContribution(flow) && !groupChildren(issue).length;
}

function contributionFiles(workspace, { head, mergeCommit }) {
  if (localDeliveryIdentity(workspace.checkout, mergeCommit)?.tree) {
    const { parents } = commitIdentity(workspace, mergeCommit);
    if (parents.length === 2 && parents[1] === head)
      return git(workspace.checkout, 'diff', '--name-only', parents[0], mergeCommit).split('\n').filter(Boolean);
  }
  return workspaceFiles(workspace, head);
}

function workspaceFiles({ checkout, base }, head) {
  return git(checkout, 'diff', '--name-only', base + '...' + head)
    .split('\n')
    .filter(Boolean);
}

function closurePullRequest(ctx, workspace, delivered) {
  const record = withPullRequestFiles(delivered);
  if (ctx.flow.bossBatch) return record;
  if (record.batchDelivery)
    return { ...record, batchChangedFiles: record.changedFiles, changedFiles: contributionFiles(workspace, record) };
  return record.changedFiles ? record : { ...record, changedFiles: workspaceFiles(workspace, record.head) };
}

function closureWalkthroughs(ctx, candidate, record, read) {
  const workProof = singleRunMaster(ctx.issue)
    ? deliveryWorkProof(ctx, candidate, record.delivered?.tree)
    : record.workProof;
  return deliveryTutorials(ctx.evidenceRoot, ctx.issue, { ...record, workProof }, read);
}

function recoverTutorialRequirement(ctx, workspace, candidate, identity, prRecord, workProof) {
  if (standaloneDelivery(ctx) && workProof.attempts.every((a) => !a.attemptId)) {
    if (requiresTutorial(prRecord.changedFiles))
      workProof.tutorialRecovery = invalidatedTutorial(ctx, workspace.checkout, candidate, identity);
  }
}

async function recordClosureDelivery(ctx, workspace, folder, provider, delivered, boss, replayBossProof) {
  const candidate = {
    head: delivered.head,
    tree: git(workspace.checkout, 'rev-parse', delivered.head + '^{tree}'),
  };
  ctx.signal.throwIfAborted();
  const path = join(folder, 'merged-delivery.json');
  const deliveryReceipt = closureDeliveryReceipt(ctx, candidate, delivered, boss);
  const testedIssueCandidate = { commit: candidate.head, tree: candidate.tree };
  const bossProof = ctx.flow.bossBatch
    ? bossClosureProof(
        ctx.evidenceRoot,
        deliveryReceipt,
        candidate,
        mergedDelivery(ctx.flow)?.bossContributions ?? ctx.flow.bossContributions,
        bossCloseRecovery(ctx.flow, mergedDelivery(ctx.flow)),
        {
          issueId: ctx.issue.id,
          delivered: delivered.batchDelivery?.merge,
          repairs: closureRepairRevisions(ctx.evidenceRoot, ctx.flow),
        }
      )
    : undefined;
  const deliveredMergeRevision = delivered.batchDelivery?.revision ?? delivered.mergeCommit;
  const identity = await resolveClosureDelivery(
    ctx,
    workspace,
    provider,
    deliveredMergeRevision,
    boss ? undefined : deliveryReceipt,
    delivered.batchDelivery?.merge
  );
  const [candidateTree, deliveredTree] = await Promise.all([
    closeDeliveryTree(workspace.checkout, provider, testedIssueCandidate, ctx.signal),
    closeDeliveryTree(workspace.checkout, provider, identity, ctx.signal),
  ]);
  ctx.signal.throwIfAborted();
  const workProof = closureWorkProof(ctx, candidate, identity?.tree);
  const prRecord = closurePullRequest(ctx, workspace, delivered);
  recoverTutorialRequirement(ctx, workspace, candidate, identity, prRecord, workProof);
  const replayCandidate = deliveryReplayCandidate(testedIssueCandidate, identity);

  const repairs = closureRepairRevisions(ctx.evidenceRoot, ctx.flow);
  const featureProof = await closureFeatureProof(
    ctx,
    workspace,
    folder,
    deliveryReceipt,
    candidate,
    {
      issueId: ctx.issue.id,
      flow: ctx.flow,
      delivered: identity,
      testedIssueCandidate,
      workProof,
      repairs,
      boss,
      includeChildRequirements: !singleRunMaster(ctx.issue),
    },
    replayBossProof,
    provider.config.repository
  );
  if (mergedDelivery(ctx.flow)?.sharedDelivery?.members.length > 1)
    requireSharedEvidence(workProof, featureProof, deliveryReceipt, ctx.reviewHostedProofAtClose);
  const browser = closureBrowser(ctx.evidenceRoot, deliveryReceipt, testedIssueCandidate, identity, boss);
  const repairBrowserProof = receiptRepairBrowserProof(ctx.evidenceRoot, deliveryReceipt, replayCandidate);
  const observedCheckout = localDeliveryIdentity(ctx.evidenceRoot, git(ctx.evidenceRoot, 'rev-parse', 'HEAD'));
  const record = {
    ...prRecord,
    ...(boss && { bossDeliveryHistory: closeBossHistory(ctx.evidenceRoot, folder, boss.history) }),
    candidateTree: candidate.tree,
    testedIssueCandidate,
    observedCheckoutRevision: observedCheckout.commit,
    observedCheckout,
    deliveredMergeRevision,
    contributionMerge: delivered.batchDelivery && localDeliveryIdentity(workspace.checkout, delivered.mergeCommit),
    trees: { candidate: candidateTree, delivered: deliveredTree },
    autoCloseOptIn: ctx.flow.autoClose === true,
    verificationRerun: Boolean(featureProof?.verificationRerun),
    issueCI: closureIssueCI(ctx.evidenceRoot, delivered, testedIssueCandidate, deliveryReceipt),
    workProof,
    deliveryReceipt,
    mergeEvidence: closureMergeEvidence(ctx.flow, candidate, delivered, deliveryReceipt),
    delivered: identity,
    browser,
    browserCandidateGap: closureBrowserCandidateGap(
      ctx.evidenceRoot,
      browser,
      deliveryReceipt,
      testedIssueCandidate,
      identity
    ),
    featureProof,
    bossProof,
    ...closureBatchRecord(boss),
    repairBrowserProof,
    repairBrowserFixtures: repairs.flatMap(({ browserFixture }) => (browserFixture ? [browserFixture] : [])),
    ...closureBrowserGap(browser, repairBrowserProof, featureProof),
  };
  const read = (file) => readProofAttachment(ctx.evidenceRoot, file);
  const { walkthroughs, tutorialRequirements } = closureWalkthroughs(ctx, candidate, record, read);
  const retained = closeReceiptProof(ctx, deliveryReceipt, read);
  const snapshot = { ...record, tutorialRequirements, ...retained.recovered };
  const proofRevisions = deliveryProofRevisions(read, snapshot, retained.receipt);
  writeJson(path, { ...snapshot, proofRevisions });
  const deliveryRecord = { path, label: 'Close delivery evidence', sha256: digest(readFileSync(path)) };
  return {
    revision: candidate.head,
    deliveryRecord,
    featureProof,
    proofRevisions,
    delivered: identity,
    ...(boss && { bossFocusedProof: featureProof, bossBatchEvidence: boss, batchDelivery: delivered.batchDelivery }),
    checkout: workspace.checkout,
    changedFiles: record.changedFiles,
    verifiedChecks: verifiedChecks(featureProof?.current),
    walkthroughs,
    tutorialRequirements,
    ...deliveryBehaviors(browser ? retainedBrowserReplay(read, browser) : verifiedFeatures(featureProof)),
    evidence: [...closureEvidence(ctx.evidenceRoot, record), ...[boss?.file].filter(Boolean), deliveryRecord],
  };
}

function verifiedFeatures(proof) {
  if (proof?.current?.status === 'passed') return proof.current;
}

function closureBatchRecord(boss) {
  if (!boss) return;
  return {
    batchReceipt: boss.file,
    batchBrowserReplays: boss.receipt.browserReplays,
    batchRepairs: boss.repairs,
  };
}

function closureBrowser(root, receipt, candidate, delivered, boss) {
  const batch =
    boss && deliveredBrowserReplay(root, boss.receipt, boss.receipt.fullSuite?.tested ?? candidate, delivered);
  return batch ?? receiptDeliveredBrowserReplay(root, receipt, candidate, delivered);
}

function closureBrowserCandidateGap(root, browser, receipt, candidate, delivered) {
  if (!browser) return receiptBrowserCandidateGap(root, receipt, candidate, delivered);
}

async function closureFeatureProof(ctx, workspace, folder, receipt, candidate, details, execute, repository) {
  const summarize = () => receiptFeatureProof(ctx.evidenceRoot, receipt, candidate, details);
  const proof = summarize();
  if (!proof?.current?.checks?.length || ctx.flow.bossBatch) return proof;
  return deliveredProof(ctx, receipt, details, proof, summarize, (commands, onReplay) => {
    requireThat(execute, 'The approved check executor is unavailable.');
    return replayDeliveredChecks(ctx, workspace, folder, details.delivered, commands, execute, repository, onReplay);
  });
}

function missingChecks(proof, recovery) {
  const checks = proof?.current?.checks ?? [];
  const failed = checks.find(({ status }) => status === 'failed');
  requireThat(!failed, 'Delivered check failed: ' + failed?.command.join(' ') + '. Review its log before closing.');
  return checks.filter((check) => check.status === 'missing' || needsCapture(check, recovery));
}

function needsCapture({ command, replay }, recovery) {
  return recovery && isDeepStrictEqual(command, recovery.command) && !replay?.tutorialSource;
}

function equivalentGroup({ flow, issue }, { boss }) {
  const merged = mergedDelivery(flow);
  const group = merged?.sharedDelivery;
  const members = boss?.members ?? group?.members;
  if (!members?.includes(issue.id)) return;
  return { members, key: digest(JSON.stringify([group, merged.batch?.issue, members, flow.target])) };
}

async function deliveredProof(ctx, receipt, details, proof, summarize, replay) {
  requireThat(
    details.delivered?.tree,
    'Restore the recorded delivered revision and tree before replaying missing checks.'
  );
  const scope = {
    issueId: ctx.issue.id,
    delivered: details.delivered,
    recovery: details.workProof.tutorialRecovery,
    group: equivalentGroup(ctx, details),
  };
  const missing = missingChecks(proof, scope.recovery);
  if (!missing.length) return proof;
  const restore = () => {
    details.closeReplays = recoveredCloseReplays(ctx.evidenceRoot, receipt, scope, missing);
    return restoreChecks(details.closeReplays, summarize());
  };
  const restored = restore();
  const pending = restored.failures ?? missingChecks(restored, scope.recovery);
  if (!pending.length) return restored;
  if (scope.recovery) requireRecoveryReplay(ctx, details, scope, pending);
  ctx.signal.throwIfAborted();
  claimMissingChecks(ctx, receipt, scope, pending, restored, details.workProof);
  await replayApproved(ctx.evidenceRoot, scope, pending, replay, ({ browser, check }) => {
    const result = ownedCloseReplay(browser ?? check, scope.issueId);
    if (scope.recovery && result.exit === 0 && isDeepStrictEqual(result.command, scope.recovery.command)) {
      verifyRecoveredCapture(ctx.evidenceRoot, scope.issueId, scope.recovery, result);
      result.tutorialSource = scope.recovery.source;
    }
    saveCloseReplay(
      ctx.evidenceRoot,
      receipt,
      { ...scope, history: [...restored.history, ...(restored.failures ?? [])] },
      result
    );
    requireThat(
      result.exit === 0,
      'Delivered replay failed: ' + result.command.join(' ') + '. Review ' + result.log?.path
    );
  });
  const result = restore();
  requireThat(result.current.status === 'passed', result.current.reason);
  return { ...result, verificationRerun: true };
}

function ownedCloseReplay({ log, results, files, recoveredFrom, ...replay }, issueId) {
  return {
    ...replay,
    ...(log && { log: { issueId, ...log } }),
    ...(results && { results: ownedBrowserResults(results, issueId) }),
    ...(files && { files: files.map((file) => ({ issueId, ...file })) }),
    ...(recoveredFrom && { recoveredFrom: ownedRecoveryOrigin(recoveredFrom, issueId) }),
  };
}

function ownedBrowserResults({ attachmentIndex, ...results }, issueId) {
  return { issueId, ...results, ...(attachmentIndex && { attachmentIndex: { issueId, ...attachmentIndex } }) };
}

function ownedRecoveryOrigin({ timing, headConfirmation, ...origin }, issueId) {
  return {
    ...origin,
    ...(timing && { timing: { issueId, ...timing } }),
    ...(headConfirmation && { headConfirmation: { issueId, ...headConfirmation } }),
  };
}

async function requireDeliveredTree(ctx, workspace, folder, { head, tree }, execute, repository) {
  const { checkout } = workspace;
  requireThat(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(head), 'The recorded delivered commit is invalid.');
  if (!publicationCommitAvailable(workspace, head)) {
    const { remote } = deliveryTarget(ctx.flow);
    assertFlowRemote(workspace, remote, repository, 'fetch');
    await deliveryConnection(ctx).read('Fetch delivered commit', () =>
      executeDeliveryGit(execute, {
        command: 'git',
        args: ['fetch', '--no-tags', '--no-write-fetch-head', '--refmap=', remote, head],
        cwd: checkout,
        log: join(folder, 'delivered-proof-fetch.log'),
        signal: ctx.signal,
        onProgress: ctx.onProgress,
      })
    );
  }
  requireThat(
    git(checkout, 'rev-parse', '--verify', `${head}^{tree}`) === tree,
    'The delivered tree is not available in the checkout. Restore the recorded delivery before checking proof.'
  );
}

async function replayDeliveredChecks(
  ctx,
  workspace,
  folder,
  { commit: head, tree },
  requirements,
  execute,
  repository,
  onReplay
) {
  await requireDeliveredTree(ctx, workspace, folder, { head, tree }, execute, repository);
  const { checkout } = workspace;
  const detached = mkdtempSync(join(realpathSync(folder), 'delivered-proof-checkout-'));
  git(checkout, 'worktree', 'add', '--detach', detached, head);
  const cleanup = temporaryCleanup(checkout, detached, head);
  try {
    await ensureWorkDependencies(ctx, detached, folder, execute);
    requireThat(
      git(detached, 'rev-parse', 'HEAD') === head && !git(detached, 'status', '--porcelain', '--untracked-files=all'),
      'Replay requires a clean checkout of the delivered revision.'
    );
    return await replayBossContributions(
      ctx,
      { checkout: detached },
      folder,
      { head, tree },
      [{ requirements }],
      execute,
      undefined,
      { onReplay }
    );
  } finally {
    cleanup();
  }
}

function closureEvidence(
  root,
  { workProof, deliveryReceipt, bossProof, browser, featureProof, repairBrowserProof, repairBrowserFixtures }
) {
  return [
    ...(workProof.requirements ?? [])
      .filter(({ status }) => status === 'satisfied')
      .flatMap(({ evidence }) => evidence),
    ...workProof.attempts.flatMap(({ file, status }) => (file && status !== 'unavailable' ? [file] : [])),
    ...(deliveryReceipt ? [deliveryReceipt] : []),
    ...new Map(
      bossProof?.children
        .flatMap(({ requirements, children = [] }) => [...requirements, ...children.flatMap((row) => row.requirements)])
        .flatMap(({ evidence = [] }) => evidence.map((file) => [file.sha256, file]))
    ).values(),
    ...[browser?.log, browser?.results, ...(browser?.files ?? []), ...focusedClosureProof(featureProof)].filter(
      (file) => file && retainedClosureProof(root, file)
    ),
    ...(featureProof?.history ?? []).flatMap(({ record, log }) => [record, log]),
    ...(repairBrowserProof ? [repairBrowserProof.file] : []),
    ...repairBrowserFixtures.map(({ file }) => file),
  ];
}

function closeReceiptProof(ctx, deliveryReceipt, read) {
  const receipt = proofJson(read, deliveryReceipt).data ?? {};
  const recovery = ctx.flow.bossBatch && bossCloseRecovery(ctx.flow, mergedDelivery(ctx.flow));
  if (!recovery) return { receipt };
  const { browserReplays, bossChecks } = recoverBossProof(ctx.evidenceRoot, receipt, recovery.attempts, recovery);
  return { receipt, recovered: { recoveryProof: { browserReplays, bossChecks } } };
}

function closureMergeEvidence(flow, { head, tree }, { number, mergeCommit }, receipt) {
  return mergeAttempts(flow)
    .filter(
      ({ status, result }) =>
        status === 'completed' &&
        result?.pr === number &&
        result.head === head &&
        result.revision === mergeCommit &&
        (!receipt || !result.deliveryReceipt || result.deliveryReceipt.sha256 === receipt.sha256)
    )
    .map(({ id, evidence, result }) => ({
      id,
      candidate: { head, tree },
      deliveredRevision: mergeCommit,
      evidence,
      receipt: result.deliveryReceipt,
    }));
}

export function closureRepairRevisions(root, flow) {
  return previousRepairRevisions(root, mergeAttempts(flow));
}

async function resolveClosureDelivery(ctx, workspace, provider, revision, receipt, batchMerge) {
  const local = savedDeliveryIdentity(ctx.evidenceRoot, workspace.checkout, receipt, revision);
  if (batchMerge)
    requireThat(
      batchMerge.commit === revision && (!local?.tree || local.tree === batchMerge.tree),
      'The final Boss batch PR no longer matches its delivery receipt.'
    );
  if (local?.tree) return local;
  if (batchMerge?.tree) return batchMerge;
  try {
    const identity = JSON.parse(
      await provider.gh(['api', `repos/${provider.config.repository}/git/commits/${revision}`])
    );
    if (identity.sha === revision && identity.tree?.sha) return { commit: revision, tree: identity.tree.sha };
  } catch {
    ctx.signal.throwIfAborted();
  }
  return local;
}

function focusedClosureProof(featureProof) {
  return (featureProof?.current?.checks ?? [])
    .filter(({ status }) => status === 'passed')
    .flatMap(({ replay = {}, workAttempt }) =>
      [
        workAttempt?.file,
        replay.log,
        replay.record,
        replay.file,
        replay.results,
        replay.recoveredFrom?.timing,
        replay.recoveredFrom?.headConfirmation,
        ...(replay.files ?? []),
      ].filter(Boolean)
    );
}

function retainedClosureProof(root, proof) {
  try {
    const path = evidencePath(root, proof.path, proof.sha256);
    return existsSync(path) && digest(readFileSync(path)) === proof.sha256;
  } catch {
    return false;
  }
}

function investigationClosureArtifact(ctx, workspace) {
  const saved = ctx.flow.workspace;
  const head = git(workspace.checkout, 'rev-parse', 'HEAD');
  const tree = git(workspace.checkout, 'rev-parse', 'HEAD^{tree}');
  requireThat(
    saved?.checkout === workspace.checkout &&
      saved.branch === workspace.branch &&
      saved.base === workspace.base &&
      (startingPoint(ctx.flow)?.commit ?? deliveryTarget(ctx.flow).base ?? saved.base) === workspace.base &&
      head === workspace.base &&
      git(workspace.checkout, 'branch', '--show-current') === workspace.branch &&
      !git(workspace.checkout, 'status', '--porcelain', '--untracked-files=all'),
    'Investigation closure requires its clean saved checkout at the original base. Preserve edits and use the code delivery flow for changed source.'
  );
  requireThat(
    !ctx.flow.blocks.some((block) => {
      const attempt = block.attempts.at(-1);
      return (
        ['running', 'stopping', 'uncertain'].includes(attempt?.status) &&
        !(block.kind === 'close' && attempt.id === ctx.attempt.id)
      );
    }),
    'Reconcile active or uncertain blocks before accepting this investigation.'
  );
  const attempt = upstreamBlocks(ctx.block, ctx.flow.blocks)
    .filter((block) => ['understand', 'investigate', 'advice', 'playbook'].includes(block.kind))
    .map(latestCurrentAttempt)
    .findLast(
      (attempt) =>
        attempt?.status === 'completed' &&
        attempt.result?.head === head &&
        attempt.result.base === workspace.base &&
        attempt.result.tree === tree
    );
  requireThat(
    attempt?.output?.trim() && attempt.evidence?.length,
    'Complete an Investigate, Understand, or advisory block for this exact investigation checkout before closing.'
  );
  const evidence = attempt.evidence.map((proof) => {
    requireThat(
      typeof proof.path === 'string' && /^[a-f0-9]{64}$/.test(proof.sha256 || ''),
      'Investigation output has no recorded immutable digest. Run its inquiry or advisory block again.'
    );
    requireThat(
      retainedClosureProof(ctx.evidenceRoot, proof),
      'Retained investigation evidence changed or is missing. Run its inquiry or advisory block again.'
    );
    return { path: proof.path, sha256: proof.sha256 };
  });
  requireThat(
    evidence.some(
      (proof) => readFileSync(evidencePath(ctx.evidenceRoot, proof.path, proof.sha256), 'utf8') === attempt.output
    ),
    'The completed investigation output is missing from its retained evidence. Run its block again.'
  );
  ctx.signal.throwIfAborted();
  const groupEvidence = requireGroupProof(ctx.issue, ctx.flow, tree, ctx.block, ctx.evidenceRoot);
  return {
    revision: head,
    checkout: workspace.checkout,
    evidence: [...evidence, ...groupEvidence],
  };
}

export function missingHostedObservation(row) {
  return row.status === 'missing' && row.attemptId && !row.id;
}

function sharedHostedReady({ outstandingHosted = [] } = {}, reviewAtClose) {
  return !outstandingHosted.length || (reviewAtClose && outstandingHosted.every(missingHostedObservation));
}

function requireSharedEvidence(workProof, proof, receipt, reviewHostedProofAtClose) {
  requireThat(receipt, 'Restore the matching shared delivery receipt before acceptance.');
  requireThat(
    workProof.attempts.length &&
      workProof.attempts.every(
        (attempt) => ['retained', 'different-tree'].includes(attempt.status) && Array.isArray(attempt.focusedTests)
      ),
    'Restore this issue’s original Work proof and focused checks before acceptance.'
  );
  requireThat(
    sharedHostedReady(proof, reviewHostedProofAtClose) &&
      !proof?.outstandingBrowser?.length &&
      !proof?.current?.checks?.some((check) => check.status !== 'passed'),
    'This issue still needs passing proof on the delivered tree.'
  );
}

export async function recordSharedMember(service, ctx, workspace, result, options) {
  const { head, tree, sharedDelivery, delivered } = result;
  const folder = options.memberFolder();
  const candidate = { commit: head, tree };
  const identity = { head, tree };
  const execute = options.execute;
  await requireDeliveredTree(ctx, workspace, folder, identity, execute, sharedDelivery.repository);
  requireSelectedCommits(workspace, sharedDelivery, head);
  const workProof = deliveryWorkProof({ ...ctx, evidenceRoot: service.root }, identity, delivered.tree);
  const requirements = workProof.attempts.flatMap((attempt) =>
    (attempt.focusedTests ?? []).map((command) => ({ command }))
  );
  const records = requirements.length
    ? await replayDeliveredChecks(ctx, workspace, folder, candidate, requirements, execute, sharedDelivery.repository)
    : [];
  const focusedReplays = records.flatMap((record) => record.check ?? []);
  const browserReplays = records.flatMap((record) => record.browser ?? []);
  const replays = [...focusedReplays, ...browserReplays];
  const logs = replays.flatMap((row) => [row.log, row.results, ...row.files]).filter(Boolean);
  const required = new Set(requirements.map(({ command }) => JSON.stringify(command)));
  if (replays.some((row) => row.exit !== 0) || records.length !== required.size)
    return {
      status: 'blocked',
      summary: 'Shared PR verification failed. Review this issue’s focused checks before retrying Merge.',
      result: { focusedReplays, browserReplays },
      evidence: logs,
    };
  const receipt = {
    candidate,
    delivered,
    workProof,
    focusedReplays,
    browserReplays,
    sharedDelivery,
    checks: result.checks,
    comparisonTarget: result.target,
  };
  receipt.featureProof = deliveryFeatureProof(service.root, receipt);
  const path = join(folder, 'delivery-receipt.json');
  writeJson(path, receipt);
  const deliveryReceipt = {
    key: 'deliveryReceipt',
    label: 'Shared PR delivery receipt',
    path,
    sha256: digest(readFileSync(path)),
  };
  const evidence = [deliveryReceipt, ...logs];
  return {
    summary: 'Shared PR #' + result.pr + ' merged. Review this issue independently.',
    result: { ...result, deliveryReceipt },
    workspace: { ...workspace, pr: result.pr },
    evidence,
  };
}
