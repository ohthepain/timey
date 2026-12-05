import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactValue } from './factory-ui/activity.mjs';
import { requireThat } from './factory-ui/common.mjs';
import { factoryRecoveryKind } from './factory-ui/flow-factory-blocker.mjs';
import { readStoreConfig } from './factory-ui/stores/config.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';
import { inspectProjectStores } from './factory-ui/stores/runtime.mjs';

const stages = ['request', 'repair', 'work', 'publish', 'merged', 'draining', 'restarted', 'resumed', 'failed'];
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const github = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000 }));

function proofTarget(repository, branch) {
  requireThat(/^[\w.-]+\/[\w.-]+$/.test(repository), 'Supply the hosted owner/repository.');
  requireThat(branch.startsWith('factory-proof/'), 'Use a disposable target under factory-proof/.');
  const path = `repos/${repository}`;
  const rules = github([
    'api',
    `${path}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
    '--paginate',
    '--slurp',
  ]).flat();
  const checks = rules
    .filter(
      ({ type, parameters }) => type === 'required_status_checks' && parameters.strict_required_status_checks_policy
    )
    .flatMap(({ parameters }) => parameters.required_status_checks);
  requireThat(checks.length, 'GitHub must require up-to-date status checks on the disposable target.');
  return { repository, branch, path, checks };
}

function hostedDelivery(target, delivery) {
  const { repository, branch, path, checks } = target;
  const pr = github(['api', `${path}/pulls/${delivery.pr}`]);
  requireThat(
    [
      delivery.repository === repository,
      delivery.branch === branch,
      pr.base.ref === branch,
      pr.title.startsWith('Boss fix '),
      pr.html_url === delivery.url,
      pr.merged_at,
      pr.merge_commit_sha === delivery.revision,
    ].every(Boolean),
    'GitHub did not confirm the linked Boss fix merge on the disposable target.'
  );
  const result = github([
    'pr',
    'checks',
    String(pr.number),
    '--repo',
    repository,
    '--required',
    '--json',
    'name,bucket,state,link',
  ]);
  requireThat(
    checks.every(({ context }) => result.some(({ name, bucket }) => name === context && bucket === 'pass')),
    'The hosted repair PR is missing a passing required check.'
  );
  return {
    number: pr.number,
    url: pr.html_url,
    mergedAt: pr.merged_at,
    head: pr.head.sha,
    revision: pr.merge_commit_sha,
    required: checks,
    checks: result,
  };
}

function recoveryMessages(store, id) {
  return Promise.all(
    stages.map(async (stage) => {
      const record = await store.get('boss/messages/' + inputDigest(['factory-recovery', `${id}/${stage}`]));
      return [stage, record?.value.message];
    })
  ).then((entries) => Object.fromEntries(entries.filter(([, message]) => message)));
}

function captureAttempts(issue, input) {
  const { blocks } = issue.flow;
  const block = blocks.find(({ id }) => id === input.blockId);
  requireThat(block?.kind === input.kind, 'The saved source block does not match the recovery request.');
  const { attempts } = block;
  const index = attempts.findIndex(({ id }) => id === input.attemptId);
  const { status, evidence, factoryBlocker = {} } = attempts[index] ?? {};
  requireThat(
    [status === 'blocked', factoryBlocker.reason === input.summary].every(Boolean),
    'The original Factory blocker has changed.'
  );
  return {
    original: { id: input.attemptId, status, evidence },
    continuations: attempts.slice(index + 1).map(({ id, status, bossRestartId }) => ({ id, status, bossRestartId })),
  };
}

async function savedRecovery(store, id) {
  const saved = await store.get('operations/' + id);
  requireThat(saved?.value.kind === factoryRecoveryKind, 'Choose a saved Boss recovery operation ID.');
  requireThat(saved.value.input.id === id, 'The saved operation does not match the recovery ID.');
  return saved.value;
}

function linkedRepair(repair, created, id, delivery) {
  const linked = repair.flow?.bossRepair;
  requireThat(
    [created?.value.status === 'confirmed', linked?.requestId === id, delivery].every(Boolean),
    'Capture after the linked issue and protected repair merge are saved.'
  );
  return repair.report;
}

function restartEvidence(job) {
  if (!job) return {};
  const { revision, previousPid, previousRevision, directory, receipt } = job;
  return {
    job: { revision, previousPid, previousRevision },
    restart: existsSync(receipt) ? readJson(receipt) : null,
    supervisorLog: retainedLog(resolve(directory, 'supervisor.log')),
    replacementLog: retainedLog(receipt + '.log'),
  };
}

async function capture(project, target, id) {
  const store = project.coordination;
  const { input, delivery, job, status, stage, receipt, resumed, error } = await savedRecovery(store, id);
  const { issueId, blockId, kind, repairIssueId } = input;
  const [original, repair, created, messages] = await Promise.all([
    project.readIssue(issueId),
    project.readIssue(repairIssueId),
    store.get('operations/create-' + repairIssueId),
    recoveryMessages(store, id),
  ]);
  return {
    id,
    kind,
    issueId,
    blockId,
    repairIssueId,
    report: linkedRepair(repair, created, id, delivery),
    status,
    stage,
    capturedAt: new Date().toISOString(),
    messages,
    attempts: captureAttempts(original, input),
    hosted: hostedDelivery(target, delivery),
    work: delivery.work,
    ...restartEvidence(job),
    observed: receipt?.readiness,
    resumed,
    error,
  };
}

function retainedLog(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').trimEnd() : '';
}

function verifiedReplacement(record) {
  const { restart, observed, job } = record;
  requireThat([restart, observed, job].every(Boolean), 'Expected a verified replacement receipt.');
  const { previous, target } = restart;
  const { pid, revision } = observed.observed ?? {};
  return [
    restart.status === 'ready',
    previous.pid === job.previousPid,
    previous.revision === job.previousRevision,
    target.revision === job.revision,
    observed.outcome === 'ready',
    pid === restart.pid,
    Number.isInteger(pid),
    pid !== job.previousPid,
    revision === job.revision,
  ].every(Boolean);
}

function successful(record) {
  const {
    id,
    status,
    stage,
    attempts: { continuations },
    resumed,
    messages,
  } = record;
  requireThat(
    [status === 'confirmed', stage === 'resumed', continuations.length === 1, resumed?.accepted].every(Boolean),
    'Expected a protected merge, verified replacement and exactly one saved continuation.'
  );
  requireThat(
    [
      continuations[0].id === resumed.attemptId,
      continuations[0].bossRestartId === id,
      stages.slice(0, -1).every((stage) => messages[stage]),
      verifiedReplacement(record),
    ].every(Boolean),
    'Expected a protected merge, verified replacement and exactly one saved continuation.'
  );
}

function failedReplacement({ restart, job = {} }) {
  const { status, readiness = {}, previousStopped } = restart ?? {};
  if (status === 'failed') return previousStopped === true;
  const { observed = {} } = readiness;
  return [status === 'ready', observed.revision, observed.revision !== job.revision].every(Boolean);
}

function failed(record) {
  const { status, stage, attempts, resumed, messages } = record;
  requireThat(
    [
      status === 'failed',
      stage === 'failed',
      attempts.continuations.length === 0,
      !resumed,
      messages.draining,
      messages.failed,
      !messages.resumed,
      failedReplacement(record),
    ].every(Boolean),
    'Expected a failed replacement with restart evidence and the original attempt still blocked.'
  );
}

function retry(before, after) {
  requireThat(
    [
      before.id === after.id,
      before.status === 'pending',
      before.stage === 'merged',
      before.capturedAt < after.capturedAt,
      before.repairIssueId === after.repairIssueId,
      before.hosted.number === after.hosted.number,
      before.hosted.revision === after.hosted.revision,
      before.attempts.original.id === after.attempts.original.id,
      before.attempts.continuations.length === 0,
    ].every(Boolean),
    'The interrupted recovery did not retain the same issue, PR and original attempt.'
  );
}

export function verifyBatch([work, merge, negative], before) {
  requireThat(work.kind === 'work' && merge.kind === 'merge', 'Supply successful Work and Merge operations in order.');
  requireThat(new Set([work.id, merge.id, negative.id]).size === 3, 'Supply three different recovery operations.');
  requireThat(
    new Set([work, merge, negative].map(({ hosted }) => hosted.number)).size === 3,
    'Each recovery requires its own Boss fix PR.'
  );
  successful(work);
  successful(merge);
  failed(negative);
  retry(before, work);
}

const usage = `Usage:
  node scripts/boss-restart-hosted-proof.mjs PROJECT OWNER/REPO TARGET preflight
  node scripts/boss-restart-hosted-proof.mjs PROJECT OWNER/REPO TARGET snapshot WORK_OPERATION
  node scripts/boss-restart-hosted-proof.mjs PROJECT OWNER/REPO TARGET verify WORK_OPERATION MERGE_OPERATION FAILED_OPERATION BEFORE.json`;

async function main([directory, repository = '', branch = '', mode, work, ...rest]) {
  if (mode === 'preflight') {
    console.log(JSON.stringify(proofTarget(repository, branch), null, 2));
    return;
  }
  requireThat(
    [work, ...rest.slice(0, 2)].every((id) => /^[a-f0-9]{64}$/.test(id ?? '')),
    usage
  );
  requireThat(rest.length === { snapshot: 0, verify: 3 }[mode], usage);
  const root = realpathSync(directory);
  const target = proofTarget(repository, branch);
  const evidence = await inspectProjectStores(root, readStoreConfig(root), async (project) => {
    if (mode === 'snapshot') return capture(project, target, work);
    const [merge, negative, snapshot] = rest;
    const records = await Promise.all([work, merge, negative].map((id) => capture(project, target, id)));
    const before = readJson(snapshot);
    verifyBatch(records, before);
    return { repository, branch, before, recoveries: records };
  });
  console.log(JSON.stringify(redactValue(evidence), null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
