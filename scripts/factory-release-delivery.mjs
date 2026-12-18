import { releaseRemoteGit, releaseCommand } from './factory-release-git.mjs';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { runBranchRepair, reconcileBranchRepair } from './factory-ui/branch-repair-runner.mjs';

import { StrategyProvider } from './factory-ui/strategy-provider.mjs';
import { githubRemoteRepository } from './factory-ui/project-git-settings.mjs';
async function command(cwd, executable, ...args) {
  if (executable === 'gh') return githubCommand(cwd, args);
  return releaseCommand(cwd, executable, args);
}
function githubCommand(root, args) {
  const repository = githubRemoteRepository(root);
  return repository ? new StrategyProvider(root, { repository }).gh(args) : releaseCommand(root, 'gh', args);
}
const remoteGit = (root, cwd, operation, refspec) => releaseRemoteGit(root, cwd, operation, { refspecs: [refspec] });

async function repair(ctx, diagnostic) {
  const { root, record, folder, checkout, save } = ctx;
  const previous = record.repairs || [];
  const repairCondition = await nextRepairCondition(checkout, record.repairCondition, diagnostic);
  const repairs = [...previous, diagnostic.slice(-8000)];
  await save({
    repairs,
    repairCondition,
    message: 'Repairing release checkout',
    repairWorker: { checkout, startup: { status: 'starting' } },
    repairOutput: '',
  });
  await ctx.repairBranch({
    root,
    run: { folder, checkout, comparisonBase: record.integrationBase, modelSettings: {} },
    definition: {
      prompt:
        'Resolve the following release delivery failure in this isolated checkout. Preserve release scope and all test coverage. Do not push or merge a PR.\n' +
        diagnostic,
    },
    signal: AbortSignal.timeout(1800000),
    progress: (text) => save({ repairOutput: (record.repairOutput + text).slice(-16000) }),
    step: (message) => save({ message: message.slice(-2000) }),
    retain: (changes) => save({ repairWorker: { ...record.repairWorker, ...changes } }),
  });
  await commitRepair(checkout);
  await save({ repairWorker: null });
}

async function nextRepairCondition(checkout, previous, diagnostic) {
  const head = await command(checkout, 'git', 'rev-parse', 'HEAD');
  const key = createHash('sha256')
    .update(head + diagnostic)
    .digest('hex');
  const count = previous?.key === key ? previous.count + 1 : 1;
  if (count > 3)
    throw Error(
      'The same repair failed three times without a changed revision. Review the diagnostic and retry after intervention. ' +
        diagnostic
    );
  return { key, count };
}

async function commitRepair(checkout) {
  await command(checkout, 'git', 'add', '-A');
  if (
    (await command(checkout, 'git', 'status', '--porcelain')) ||
    existsSync(await command(checkout, 'git', 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'))
  )
    await command(checkout, 'git', 'commit', '-m', 'Repair release integration');
}

async function prepare(ctx) {
  const { root, record, folder, checkout, branch, save } = ctx;
  mkdirSync(folder, { recursive: true });
  const integrationRef = 'refs/factory/releases/' + branch + '/destination';
  await remoteGit(root, root, 'fetch', '+refs/heads/' + record.destination + ':' + integrationRef);
  const base = await command(root, 'git', 'rev-parse', integrationRef);
  if (!existsSync(checkout)) await command(root, 'git', 'worktree', 'add', '--detach', checkout, record.sourceSha);
  await save({ phase: 'preparing', integrationBase: base, message: 'Integrating the latest destination' });
  try {
    await command(checkout, 'git', 'merge', '--no-edit', base);
  } catch (error) {
    await repair(ctx, error.message);
  }
  await verifyAndPublish(ctx, base);
}

async function verifyAndPublish(ctx, base) {
  const { checkout, record, save, branch } = ctx;
  const changes = await command(checkout, 'git', 'diff', '--stat', record.sourceSha, 'HEAD');
  await save({ candidateChanges: changes, message: 'Verifying the integrated release locally' });
  await command(checkout, 'pnpm', 'install', '--frozen-lockfile');
  try {
    await command(checkout, 'pnpm', 'run', 'verify', '--', '--base', base);
  } catch (error) {
    await repair(ctx, error.message);
    return;
  }
  await command(checkout, 'git', 'merge-base', '--is-ancestor', record.sourceSha, 'HEAD');
  await command(checkout, 'git', 'merge-base', '--is-ancestor', base, 'HEAD');
  if (await command(checkout, 'git', 'status', '--porcelain'))
    throw Error('Verification left uncommitted changes in the release checkout.');
  const head = await command(checkout, 'git', 'rev-parse', 'HEAD');
  await save({
    verifiedHead: head,
    verification: { head, base, result: 'passed' },
    candidateChanges: await command(checkout, 'git', 'diff', '--stat', record.sourceSha, head),
  });
  await remoteGit(ctx.root, checkout, 'push', head + ':refs/heads/' + branch);
  await publishPR(ctx);
}

async function publishPR({ root, record, branch, save }) {
  const list = () =>
    ghJson(
      root,
      'pr',
      'list',
      '--head',
      branch,
      '--base',
      record.destination,
      '--state',
      'all',
      '--json',
      'number,url,state'
    );
  let [pr] = await list();
  if (!pr) {
    await command(
      root,
      'gh',
      'pr',
      'create',
      '--base',
      record.destination,
      '--head',
      branch,
      '--title',
      'Release ' + record.version,
      '--body',
      [
        record.notes || record.version,
        ...record.issues.map((issue) => '[' + issue.title + '](' + new URL(issue.url, record.factoryUrl).href + ')'),
      ].join('\n\n')
    );
    [pr] = await list();
  }
  if (!pr) throw Error('Published branch has no visible release PR.');
  await save({ pr, phase: 'review', message: 'Waiting for GitHub checks and required approvals' });
}

async function ghJson(root, ...args) {
  return JSON.parse(await command(root, 'gh', ...args));
}

async function review(ctx) {
  const { root, record, save } = ctx;
  const pr = await ghJson(
    root,
    'pr',
    'view',
    String(record.pr.number),
    '--json',
    'state,baseRefName,headRefName,headRefOid,baseRefOid,reviewDecision,mergeStateStatus,statusCheckRollup,mergeCommit'
  );
  validatePr(ctx, pr);
  if (pr.state === 'MERGED') {
    await save({ phase: 'deployment', mergeCommit: pr.mergeCommit.oid, message: 'Checking the delivered revision' });
    return;
  }
  if (pr.state !== 'OPEN') throw Error('Release PR closed or verified head changed.');
  if (pr.baseRefOid !== record.integrationBase)
    return save({ phase: 'preparing', message: 'Destination advanced. Rechecking integration.' });
  return reviewChecks(ctx, pr);
}

function validatePr(ctx, pr) {
  const { record } = ctx;
  if (pr.headRefOid !== record.verifiedHead || pr.baseRefName !== record.destination || pr.headRefName !== ctx.branch)
    throw Error('Release PR branch or verified head changed.');
}

async function reviewChecks(ctx, pr) {
  const { root, record, save } = ctx;
  const { statusCheckRollup: checks = [] } = pr;
  const failed = checks.filter((check) =>
    ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ERROR', 'ACTION_REQUIRED'].includes(check.conclusion || check.state)
  );
  if (failed.length) {
    return repairPr(ctx, failed);
  }
  if (waitingForReview(pr, ctx, checks)) {
    return save({
      message: 'Waiting for ' + (pr.reviewDecision || pr.mergeStateStatus) + ' on ' + record.pr.url,
      checks,
    });
  }
  await command(
    root,
    'gh',
    'pr',
    'merge',
    String(record.pr.number),
    '--merge',
    '--match-head-commit',
    record.verifiedHead
  );
}

async function repairPr(ctx, failed) {
  const { root, checkout, record, save } = ctx;
  const details = await Promise.all(
    failed.map(async (check) => {
      const runId = check.detailsUrl?.match(/\/actions\/runs\/(\d+)/)?.[1];
      const logs = runId ? await command(root, 'gh', 'run', 'view', runId, '--log-failed') : '';
      return JSON.stringify(check) + '\n' + logs.slice(-12000);
    })
  );
  await repair(ctx, 'Repair failed PR checks: ' + details.join('\n'));
  if ((await command(checkout, 'git', 'rev-parse', 'HEAD')) === record.verifiedHead)
    throw Error('Repair did not change the failing PR head.');
  return save({ phase: 'preparing' });
}

function waitingForReview(pr, ctx, checks) {
  return (
    ['REVIEW_REQUIRED', 'CHANGES_REQUESTED'].includes(pr.reviewDecision) ||
    pr.mergeStateStatus !== 'CLEAN' ||
    !ciReady(ctx, checks)
  );
}

function ciReady({ checkout }, checks) {
  if (!checks.length) return false;
  if (
    existsSync(join(checkout, '.github/workflows/test.yml')) &&
    !checks.some((check) => check.workflowName === 'Verify')
  )
    return false;
  return checks.every(checkComplete);
}
function checkComplete(check) {
  return check.status ? check.status === 'COMPLETED' : check.state === 'SUCCESS';
}

async function verifyMergedTree(ctx) {
  const { root, record, branch } = ctx;
  const sha = record.mergeCommit;
  const ref = 'refs/factory/releases/' + branch + '/delivered';
  await remoteGit(root, root, 'fetch', '+refs/heads/' + record.destination + ':' + ref);
  await command(root, 'git', 'merge-base', '--is-ancestor', sha, ref);
  if (record.verifiedMerge?.sha === sha) return true;
  const tree = await command(root, 'git', 'rev-parse', sha + '^{tree}');
  if (tree === (await command(root, 'git', 'rev-parse', record.verifiedHead + '^{tree}'))) return true;
  return verifyChangedMerge(ctx, tree);
}

async function verifyChangedMerge(ctx, tree) {
  const { root, folder, record, save } = ctx;
  const sha = record.mergeCommit;
  const checkout = join(folder, 'delivered-' + sha);
  if (!existsSync(checkout)) await command(root, 'git', 'worktree', 'add', '--detach', checkout, sha);
  const changes = await command(checkout, 'git', 'diff', '--stat', record.sourceSha, sha);
  await save({ candidateChanges: changes, message: 'Verifying changed delivered tree at ' + sha });
  await command(checkout, 'pnpm', 'install', '--frozen-lockfile');
  try {
    await command(checkout, 'pnpm', 'run', 'verify', '--', '--base', record.integrationBase);
  } catch (error) {
    await queueFixForward(ctx, 'Delivered revision failed renewed local verification. ' + error.message);
    return false;
  }
  if (await command(checkout, 'git', 'status', '--porcelain'))
    throw Error('Renewed verification left changes in the delivered checkout.');
  await save({
    verifiedMerge: { sha, tree, base: record.integrationBase, result: 'passed', changes },
    message: 'Renewed verification passed at ' + sha,
  });
  return true;
}

async function deployment(ctx) {
  if (!(await verifyMergedTree(ctx))) return;
  return checkDeployment(ctx);
}

async function checkDeployment({ root, record, save }) {
  const sha = record.mergeCommit;
  const runs = await ghJson(
    root,
    'run',
    'list',
    '--commit',
    sha,
    '--branch',
    record.destination,
    '--event',
    'push',
    '--limit',
    '100',
    '--json',
    'databaseId,attempt,workflowName,status,conclusion,url'
  );
  const deployments = await ghJson(root, 'api', 'repos/{owner}/{repo}/deployments?sha=' + sha);
  const results = await Promise.all(
    deployments.map(async (dep) => ({
      environment: dep.environment,
      status: (await ghJson(root, 'api', 'repos/{owner}/{repo}/deployments/' + dep.id + '/statuses'))[0],
    }))
  );
  await save({
    checks: runs,
    deployments: results,
    message: 'Waiting for post-merge checks and deployment on ' + record.destination,
  });
  if (await retryFailedRun({ root, record, save }, runs)) return;
  if (results.some((r) => ['failure', 'error'].includes(r.status?.state)))
    throw Error('Deployment failed. Review the retained deployment results before tagging.');
  requirePostMergeSignals(record.destination, sha, runs, results);
  if (!deploymentGreen(record.destination, runs, results)) return;
  await tagRelease(root, record, save);
}
function requirePostMergeSignals(destination, sha, runs, results) {
  if (!runs.length && !results.length && !['dev', 'main'].includes(destination)) {
    throw Error(
      'GitHub reports no post-merge workflows or deployments for ' +
        sha +
        ' on ' +
        destination +
        '. Configure verification or retry after checks are registered.'
    );
  }
}
async function tagRelease(root, record, save) {
  const sha = record.mergeCommit;
  await remoteGit(root, root, 'push', sha + ':refs/tags/' + record.version);
  await remoteGit(root, root, 'fetch', 'refs/tags/' + record.version + ':refs/tags/' + record.version);
  await save({
    phase: 'verified',
    tag: record.version,
    verifiedAt: new Date().toISOString(),
    message: 'Delivered and tagged ' + record.version,
  });
}

async function retryFailedRun({ root, record, save }, runs) {
  const failedRun = runs.find(
    (r) => r.status === 'completed' && !['success', 'skipped', 'neutral'].includes(r.conclusion)
  );
  if (!failedRun) return false;
  const { reruns = [] } = record;
  const previous = reruns.find((item) => item.id === failedRun.databaseId);
  if (previous) {
    if (previous.attempt !== failedRun.attempt) await startFixForward({ root, record, save }, failedRun);
    return true;
  }
  await command(root, 'gh', 'run', 'rerun', String(failedRun.databaseId), '--failed');
  await save({
    reruns: [...reruns, { id: failedRun.databaseId, attempt: failedRun.attempt }],
    message: 'Retrying failed jobs on ' + failedRun.url,
  });
  return true;
}

async function startFixForward({ root, record, save }, failed) {
  const logs = await command(root, 'gh', 'run', 'view', String(failed.databaseId), '--log-failed');
  return queueFixForward({ record, save }, failed.url + '\n' + logs.slice(-16000));
}

async function queueFixForward({ record, save }, diagnostic) {
  const prior = {
    pr: record.pr,
    mergeCommit: record.mergeCommit,
    verification: record.verification,
    verifiedMerge: record.verifiedMerge,
    checks: record.checks,
    deployments: record.deployments,
  };
  const deliveries = [...(record.deliveries || []), prior];
  await save({
    deliveries,
    phase: 'fix-forward',
    repairDiagnostic:
      'Diagnose the post-merge verification failure. Make a scoped code fix only if the failure can be reproduced. Return a blocker for permissions, unavailable dependencies, or external deployment failures. ' +
      diagnostic,
    message: 'Preparing a repair PR for ' + record.mergeCommit,
    pr: null,
  });
}

async function fixForward(ctx) {
  const { root, checkout, record, folder, save } = ctx;
  mkdirSync(folder, { recursive: true });
  if (!existsSync(checkout)) await command(root, 'git', 'worktree', 'add', '--detach', checkout, record.mergeCommit);
  await save({
    integrationBase: record.mergeCommit,
    message: 'Diagnosing post-merge failure at ' + record.mergeCommit,
  });
  if ((await command(checkout, 'git', 'rev-parse', 'HEAD')) === record.mergeCommit)
    await repair(ctx, record.repairDiagnostic);
  if ((await command(checkout, 'git', 'rev-parse', 'HEAD')) === record.mergeCommit)
    throw Error('No verified code repair for the failed deployment. ' + record.repairDiagnostic);
  await save({ phase: 'preparing', message: 'Rechecking post-merge repair before opening its PR' });
}

function deploymentGreen(destination, runs, results) {
  const required = { dev: ['Verify', 'Factory browser regression'], main: ['Verify'] };
  const { [destination]: workflows = [] } = required;
  const names = new Set(runs.filter((r) => r.conclusion === 'success').map((r) => r.workflowName));
  if (!workflows.every((name) => names.has(name))) return false;
  const environment = { dev: 'staging', main: 'production' }[destination];
  if (environment && !results.some((r) => r.environment === environment)) return false;
  return allFinished(runs, results);
}

function allFinished(runs, results) {
  return (
    Boolean(runs.length + results.length) &&
    runs.every((r) => r.status === 'completed') &&
    results.every((r) => r.status?.state === 'success')
  );
}

function deliveryContext(root, record, save, repairBranch) {
  const key = createHash('sha256').update(record.id).digest('hex');
  const suffix = record.deliveries ? '-repair-' + record.deliveries.length : '';
  const folder = join(root, '.issues', 'release-work', key + suffix);
  return {
    root,
    record,
    save,
    repairBranch,
    folder,
    checkout: join(folder, 'checkout'),
    branch: 'factory/release-' + key + suffix,
  };
}

export async function advanceRelease({ root, record, save, repairBranch = runBranchRepair }) {
  const ctx = deliveryContext(root, record, save, repairBranch);
  const step = { 'fix-forward': fixForward, confirmed: prepare, preparing: prepare, review, deployment }[record.phase];
  if (!step) return;
  await command(root, 'git', 'check-ref-format', 'refs/tags/' + record.version);
  try {
    await reconcileRepair(ctx);
    await step(ctx);
    if (record.readRetries) await save({ readRetries: 0 });
  } catch (error) {
    await deliveryFailure(record, save, error);
  }
}

async function reconcileRepair({ record, save }) {
  if (!record.repairWorker) return;
  await reconcileBranchRepair(record.repairWorker);
  await save({ repairWorker: null, message: 'Reconciled interrupted repair worker before continuing' });
}

async function deliveryFailure(record, save, error) {
  const { readRetries = 0 } = record;
  if (
    /timed out|ETIMEDOUT|ECONNRESET|could not resolve host|HTTP 5\d\d|TLS handshake timeout/i.test(error.message) &&
    readRetries < 5
  ) {
    await save({
      readRetries: readRetries + 1,
      message: 'Retrying release after connection failure: ' + error.message.slice(-1000),
    });
    return;
  }
  await save({ phase: 'blocked', blockedPhase: record.phase, message: error.message.slice(-8000) });
}
