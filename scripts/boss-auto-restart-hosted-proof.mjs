import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactValue } from './factory-ui/activity.mjs';
import { batchFinalBranch, bossBatchTarget } from './factory-ui/boss-batches.mjs';
import { digest, git, requireThat } from './factory-ui/common.mjs';
import { readAutoRestartSetting } from './factory-ui/project-settings.mjs';
import { readRuntime } from './factory-ui/runtime.mjs';
import { inputDigest } from './factory-ui/stores/coordination.mjs';

const dirtyFile = 'auto-restart-proof-dirty.txt';
const revision = /^[a-f0-9]{40}$/;
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const gh = (...args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', timeout: 30_000 }));

function check(message, ...conditions) {
  requireThat(conditions.every(Boolean), message);
}

function disposableRepository(repository) {
  check(
    'Use a separate disposable GitHub repository.',
    /^[\w.-]+\/[\w.-]+$/.test(repository),
    repository?.toLowerCase() !== 'ohthepain/timey'
  );
}

function protection(repository, branch, expected) {
  const rules = gh(
    'api',
    `repos/${repository}/rules/branches/${encodeURIComponent(branch)}?per_page=100`,
    '--paginate',
    '--slurp'
  );
  const required = rules
    .flat()
    .filter(
      ({ type, parameters }) => type === 'required_status_checks' && parameters.strict_required_status_checks_policy
    )
    .flatMap(({ parameters }) => parameters.required_status_checks.map(({ context }) => context));
  check(branch + ' must require the up-to-date ' + expected + ' check.', required.includes(expected));
  return required;
}

function pull(repository, number) {
  if (!number) return null;
  check('Supply a positive GitHub PR number.', /^[1-9]\d*$/.test(number));
  const pr = gh('api', `repos/${repository}/pulls/${number}`);
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.state,
    branch: pr.base.ref,
    source: pr.head.ref,
    head: pr.head.sha,
    mergedAt: pr.merged_at,
    revision: pr.merged_at && pr.merge_commit_sha,
    mergedBy: pr.merged_by?.login,
  };
}

function requiredContributionChecks(repository, pr) {
  if (!pr?.branch.startsWith('boss/batch/')) return [];
  return protection(repository, pr.branch, 'Batch contribution checks');
}

function checkoutSnapshot(checkout, repository) {
  const remote = git(checkout, 'remote', 'get-url', 'origin');
  const remoteRepository =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/i.exec(remote)?.[1];
  check(
    'Use an installed checkout with origin pointing to the disposable repository.',
    remoteRepository?.replace(/\.git$/, '').toLowerCase() === repository.toLowerCase()
  );
  const file = join(checkout, dirtyFile);
  return {
    head: git(checkout, 'rev-parse', 'HEAD'),
    tree: git(checkout, 'rev-parse', 'HEAD^{tree}'),
    branch: git(checkout, 'branch', '--show-current'),
    changes: git(checkout, 'status', '--porcelain', '--untracked-files=all'),
    dirtySha256: existsSync(file) ? digest(readFileSync(file)) : null,
  };
}

async function factoryGet(url, path, cookie) {
  const response = await fetch(url + path, {
    headers: { cookie },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  check('Factory GET ' + path + ' returned HTTP ' + response.status, response.ok);
  if (path === '/api/health') {
    return { status: response.status, instance: response.headers.get('x-factory-instance') };
  }
  return response.json();
}

function batchSnapshot(target, batchId) {
  if (!batchId) return null;
  const batch = target.batches?.find(({ id }) => id === batchId);
  check('The disposable target does not have that Boss batch.', batch);
  const { id, issue, branch, sealedAt, included, delivery } = batch;
  return { id, issue, branch, sealedAt, included: Object.keys(included), delivery };
}

async function mergeSnapshot(get, batch) {
  if (!batch) return null;
  const { flow } = await get('/api/flow?view=selected&issue=' + encodeURIComponent(batch.issue));
  const block = flow.blocks.find(({ kind }) => kind === 'merge');
  check('The selected batch has no Merge block.', block);
  const attempt = block.attempts.at(-1);
  if (!attempt) return null;
  const { id, status, summary, result = {} } = attempt;
  return { id, status, summary, origin: result.mergeOrigin };
}

function restartRequests(project) {
  const path = join(project, '.issues/flows/boss-auto-restart.json');
  if (!existsSync(path)) return [];
  return readJson(path).map(
    ({
      id,
      source,
      trigger,
      branch,
      repository,
      revision,
      phase,
      previousPid,
      reason,
      replacementRevision,
      completedAt,
    }) => ({
      id,
      source,
      trigger,
      branch,
      repository,
      revision,
      phase,
      previousPid,
      reason,
      replacementRevision,
      completedAt,
    })
  );
}

function announcementRecords(messages, requests) {
  return requests.flatMap(({ id }) =>
    ['shutdown', 'healthy'].flatMap((phase) => {
      const key = inputDigest(['auto-restart', id + '/' + phase]);
      const message = messages.find(({ id }) => id === key)?.entries[0];
      return message ? [{ id, phase, at: message.createdAt, text: message.text }] : [];
    })
  );
}

async function snapshot([repository, url, pr, batchId]) {
  disposableRepository(repository);
  repository = repository.toLowerCase();
  const { sessionCookie, url: origin, checkout, project, branch, revision, pid, mode, server } = await readRuntime(url);
  check(
    'Use the live disposable Factory with Auto-restart support.',
    mode === 'live',
    server.supported,
    branch === bossBatchTarget
  );
  const get = (path) => factoryGet(origin, path, sessionCookie);
  const health = await get('/api/health');
  const boss = await get('/api/boss-chat');
  const target = boss.targets.find((entry) => entry.repository === repository && entry.branch === bossBatchTarget);
  check('Boss must manage the disposable protected target.', target?.managed);
  const batch = batchSnapshot(target, batchId);
  const merge = await mergeSnapshot(get, batch);
  const requests = restartRequests(project);
  const installed = checkoutSnapshot(checkout, repository);
  const enabled = readAutoRestartSetting(project);
  const current = await get('/api/server-status');
  const after = await get('/api/health');
  check(
    'The listener or restart phase changed during capture. Capture again.',
    health.instance,
    after.instance === health.instance,
    current.pid === pid,
    current.autoRestart?.phase === server.autoRestart?.phase
  );
  const pullRequest = pull(repository, pr);
  const required = protection(repository, bossBatchTarget, 'test');
  const contributionChecks = requiredContributionChecks(repository, pullRequest);
  return {
    at: new Date().toISOString(),
    repository,
    target: bossBatchTarget,
    required,
    contributionChecks,
    pr: pullRequest,
    health,
    runtime: { checkout, project, branch, revision, pid, url: origin },
    installed,
    enabled,
    restart: current.autoRestart,
    boss: {
      status: boss.status,
      active: target.active,
      runs: boss.run.entries.filter(({ state }) => state === 'granted').map(({ issueId }) => issueId),
    },
    batch,
    merge,
    requests,
    announcements: announcementRecords(boss.messages, requests),
  };
}

const stages = [
  'baseline',
  'partial',
  'open',
  'failed',
  'disabled',
  'external',
  'one-pending',
  'one-ready',
  'multi-pending',
  'multi-dirty',
  'multi-blocked',
  'multi-ready',
];

function deploymentBaseline({ status, pid, target }, baseline) {
  const { runtime, installed } = baseline;
  check(
    'Baseline must be the clean deployed candidate with an empty restart queue.',
    status === 'ready',
    target.revision === runtime.revision,
    target.tree === installed.tree,
    pid === runtime.pid,
    target.checkout === runtime.checkout,
    target.project === runtime.project,
    target.revision === installed.head,
    !installed.changes,
    !baseline.restart,
    baseline.requests.length === 0,
    revision.test(target.revision),
    revision.test(target.tree)
  );
}

function listenerMatches(before, after) {
  return before.runtime.pid === after.runtime.pid && before.health.instance === after.health.instance;
}

function noRestart(baseline, evidence) {
  for (const [scenario, record] of Object.entries(evidence)) {
    check(
      scenario + ' unexpectedly requested a restart or changed the listener.',
      listenerMatches(baseline, record),
      record.runtime.revision === baseline.runtime.revision,
      record.installed.head === baseline.installed.head,
      !record.restart,
      record.requests.length === 0,
      record.announcements.length === 0
    );
  }
}

function finalPR({ batch, pr }) {
  return [batch.branch, batchFinalBranch(batch.id)].includes(pr.source);
}

function bossDelivery(record) {
  const { batch, merge, pr } = record;
  check('Expected the saved Factory-confirmed Boss delivery and its GitHub PR.', batch?.delivery, merge, pr);
  return [
    finalPR(record),
    batch.sealedAt,
    batch.delivery.pr === pr.number,
    batch.delivery.revision === pr.revision,
    merge.origin === 'factory-confirmed',
    merge.status === 'completed',
    pr.mergedAt,
    revision.test(pr.revision),
  ].every(Boolean);
}

function verifyUnmergedCases({ partial, open, failed }) {
  check(
    'Supply the partial contribution and both final PR observations.',
    partial.batch,
    open.batch,
    failed.batch,
    failed.merge
  );
  check(
    'Partial coverage requires a merged contribution on a Boss batch branch before final delivery.',
    partial.enabled,
    partial.pr.mergedAt,
    revision.test(partial.pr.revision),
    partial.batch.branch === partial.pr.branch,
    partial.batch.included.length,
    partial.contributionChecks.includes('Batch contribution checks'),
    !partial.batch.delivery
  );
  check(
    'Open coverage requires an enabled, open final PR from the partially merged Boss batch.',
    open.enabled,
    finalPR(open),
    open.batch.id === partial.batch.id,
    open.pr.state === 'open',
    !open.pr.revision,
    !open.batch.delivery
  );
  check(
    'Failed coverage requires the saved Merge policy rejection and an unmerged final PR.',
    failed.enabled,
    failed.pr.number === open.pr.number,
    failed.batch.id === open.batch.id,
    finalPR(failed),
    !failed.pr.revision,
    !failed.batch.delivery,
    failed.merge.status === 'blocked',
    failed.merge.summary.includes('Enable merge commits in the GitHub repository settings before using Full Send.')
  );
}

function verifyNegativeCases(baseline, { partial, open, failed, disabled, external }) {
  noRestart(baseline, { partial, open, failed, disabled, external });
  verifyUnmergedCases({ partial, open, failed });
  check(
    'Disabled coverage requires a confirmed Boss delivery while Auto-restart is off.',
    disabled.enabled === false,
    bossDelivery(disabled),
    disabled.batch.id === failed.batch.id,
    disabled.pr.number === failed.pr.number
  );
  check(
    'External coverage requires an enabled, merged PR outside Boss.',
    external.enabled,
    external.pr.mergedAt,
    revision.test(external.pr.revision),
    external.pr.mergedBy,
    !external.batch,
    !external.merge,
    !external.pr.source.startsWith('boss/')
  );
}

function batchRequest({ batch, pr, requests, repository, target }, requestId) {
  const matches = requests.filter(({ trigger }) => trigger === batch.id);
  check('Expected one request linked to the exact Boss batch.', matches.length === 1);
  const [request] = matches;
  check(
    'Expected the restart request from the saved Boss Merge attempt and GitHub merge.',
    request.id === requestId,
    request.source === 'batch',
    request.revision === pr.revision,
    request.repository === repository,
    request.branch === target
  );
  return request;
}

function verifyPending(previous, pending, validMemberCount) {
  const { batch, merge, restart, installed, runtime, enabled } = pending;
  check(
    'Expected a confirmed Boss delivery with the requested batch size.',
    bossDelivery(pending),
    validMemberCount(batch.included.length)
  );
  check(
    'Expected the batch to be pending on the old healthy listener.',
    enabled,
    listenerMatches(previous, pending),
    runtime.revision === previous.runtime.revision,
    installed.head === runtime.revision,
    !installed.changes,
    restart?.phase === 'pending',
    batchRequest(pending, merge.id).phase === 'pending'
  );
  return merge.id;
}

function verifyReady(before, ready, requestId) {
  const request = batchRequest(ready, requestId);
  check(
    'Expected a clean, healthy replacement at the exact GitHub merge revision.',
    ready.enabled,
    !ready.restart,
    !ready.installed.changes,
    request.phase === 'completed',
    ready.pr.number === before.pr.number,
    ready.batch.id === before.batch.id,
    request.replacementRevision === ready.pr.revision,
    ready.installed.head === ready.pr.revision,
    ready.runtime.revision === ready.pr.revision,
    request.previousPid === before.runtime.pid,
    ready.runtime.pid !== before.runtime.pid,
    ready.health.instance !== before.health.instance
  );
}

function verifyBlocked({ pending, dirty, blocked }, preserved, requestId) {
  const request = batchRequest(blocked, requestId);
  check(
    'Capture the pending request while independent Boss work is active.',
    pending.boss.active.length || pending.boss.runs.length
  );
  check(
    'The blocked update must preserve the dirty file and the old healthy listener.',
    listenerMatches(pending, dirty),
    listenerMatches(pending, blocked),
    dirty.pr.number === pending.pr.number,
    blocked.pr.number === pending.pr.number,
    dirty.batch.id === pending.batch.id,
    blocked.batch.id === pending.batch.id,
    dirty.installed.head === pending.installed.head,
    dirty.restart?.phase === 'pending',
    batchRequest(dirty, requestId).phase === 'pending',
    dirty.installed.dirtySha256,
    blocked.installed.dirtySha256 === dirty.installed.dirtySha256,
    digest(preserved) === dirty.installed.dirtySha256,
    dirty.installed.changes === '?? ' + dirtyFile,
    blocked.installed.changes === dirty.installed.changes,
    blocked.installed.head === pending.pr.revision,
    blocked.runtime.revision === pending.runtime.revision,
    blocked.restart?.phase === 'blocked',
    request.phase === 'blocked',
    /preserve local changes/i.test(request.reason)
  );
}

function verifyRetry(retry, blocked) {
  const retried = retry.autoRestart ?? {};
  check(
    'Save the successful Retry restart response from the old listener.',
    retry.pid === blocked.runtime.pid,
    retried.phase === 'draining',
    retried.branch === blocked.target
  );
}

function wavEncoding(format, bitsPerSample, message) {
  const encoding = format.readUInt16LE(0);
  if (encoding !== 0xfffe) return encoding;
  check(message, format.length >= 40);
  check(
    message,
    format.readUInt16LE(18) > 0,
    format.readUInt16LE(18) <= bitsPerSample,
    format.toString('hex', 26, 40) === '000000001000800000aa00389b71'
  );
  return format.readUInt16LE(24);
}

function wavFrameBytes(format, message) {
  check(message, format.length >= 16);
  if (format.length !== 16) {
    check(message, format.length >= 18);
    check(message, format.readUInt16LE(16) === format.length - 18);
  }
  const channels = format.readUInt16LE(2);
  const sampleRate = format.readUInt32LE(4);
  const byteRate = format.readUInt32LE(8);
  const frameBytes = format.readUInt16LE(12);
  const bitsPerSample = format.readUInt16LE(14);
  const encoding = wavEncoding(format, bitsPerSample, message);
  const supportedBits = { 1: [8, 16, 24, 32], 3: [32, 64] };
  check(
    message,
    supportedBits[encoding]?.includes(bitsPerSample),
    channels > 0,
    sampleRate > 0,
    frameBytes === channels * (bitsPerSample / 8),
    byteRate === sampleRate * frameBytes
  );
  return frameBytes;
}

function verifyWav(bytes, file) {
  const message = 'Expected a complete WAV with nonempty audio in ' + file + '.';
  check(message, bytes.length >= 12);
  check(
    message,
    bytes.toString('latin1', 0, 4) === 'RIFF',
    bytes.readUInt32LE(4) === bytes.length - 8,
    bytes.toString('latin1', 8, 12) === 'WAVE'
  );

  let frameBytes = 0;
  let dataSize = 0;
  for (let offset = 12; offset < bytes.length;) {
    check(message, offset + 8 <= bytes.length);
    const tag = bytes.toString('latin1', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + size + (size % 2);
    check(message, offset <= bytes.length);
    if (tag === 'fmt ') {
      check(message, frameBytes === 0);
      frameBytes = wavFrameBytes(bytes.subarray(start, start + size), message);
    }
    if (tag === 'data') {
      check(message, frameBytes > 0, dataSize === 0, size > 0, size % frameBytes === 0);
      dataSize = size;
    }
  }
  check(message, dataSize > 0);
}

function recordings(directory, blocked, ready, requestId) {
  const files = ['shutdown', 'healthy'].map((phase) => {
    const file = phase + '.wav';
    const bytes = readFileSync(join(directory, file));
    verifyWav(bytes, file);
    const message = ready.announcements.find((entry) => entry.phase === phase && entry.id === requestId);
    check(
      'Expected the ' + phase + ' Boss Chat message and an audible recording from the retry.',
      message?.at > blocked.at,
      message?.at <= ready.at,
      message?.text
    );
    return { file, sha256: digest(bytes), bytes: bytes.length, message };
  });
  const [shutdown, healthy] = files;
  check(
    'Expected separate shutdown and healthy announcements in order.',
    shutdown.sha256 !== healthy.sha256,
    shutdown.message.at < healthy.message.at
  );
  return files;
}

function readSnapshots(directory) {
  const records = stages.map((stage) => readJson(join(directory, stage + '.json')));
  const [baseline] = records;
  disposableRepository(baseline.repository);
  return Object.fromEntries(
    stages.map((stage, index) => {
      const record = records[index];
      check(
        'Invalid or out-of-order hosted snapshot: ' + stage,
        Number.isFinite(Date.parse(record.at)),
        index === 0 || records[index - 1].at < record.at,
        sameHost(record, baseline),
        record.health.status === 204,
        record.health.instance,
        record.required.includes('test')
      );
      if (stage !== 'baseline') {
        const expected = stage === 'partial' ? record.batch.branch : bossBatchTarget;
        check('Unexpected PR target for ' + stage, record.pr.branch === expected);
      }
      return [stage, record];
    })
  );
}

function sameHost(record, baseline) {
  return [
    record.repository === baseline.repository,
    record.target === bossBatchTarget,
    record.runtime.url === baseline.runtime.url,
    record.runtime.project === baseline.runtime.project,
    record.runtime.checkout === baseline.runtime.checkout,
    record.runtime.branch === bossBatchTarget,
    record.installed.branch === bossBatchTarget,
  ].every(Boolean);
}

function verify(directory) {
  const records = readSnapshots(directory);
  const {
    baseline,
    'one-pending': one,
    'one-ready': oneReady,
    'multi-pending': pending,
    'multi-dirty': dirty,
    'multi-blocked': blocked,
    'multi-ready': ready,
  } = records;
  const deployment = readJson(join(directory, 'deployment.json'));
  deploymentBaseline(deployment, baseline);
  verifyNegativeCases(baseline, records);
  verifyReady(
    one,
    oneReady,
    verifyPending(baseline, one, (count) => count === 1)
  );
  const request = verifyPending(oneReady, pending, (count) => count >= 2);
  check(
    'Use two separate qualifying batches and merges.',
    one.batch.id !== pending.batch.id,
    one.pr.number !== pending.pr.number
  );
  const retry = readJson(join(directory, 'retry.json'));
  verifyBlocked({ pending, dirty, blocked }, readFileSync(join(directory, dirtyFile)), request);
  verifyRetry(retry, blocked);
  verifyReady(pending, ready, request);
  return {
    candidate: { head: baseline.runtime.revision, tree: baseline.installed.tree },
    deployment: {
      operationId: deployment.operationId,
      target: deployment.target,
      status: deployment.status,
      pid: deployment.pid,
    },
    snapshots: records,
    retry: { pid: retry.pid, autoRestart: retry.autoRestart },
    recordings: recordings(directory, blocked, ready, request),
  };
}

const usage = `Usage:
  node scripts/boss-auto-restart-hosted-proof.mjs snapshot OWNER/REPO URL [PR [BATCH_ID]]
  node scripts/boss-auto-restart-hosted-proof.mjs verify EVIDENCE_DIRECTORY`;

try {
  const [command, ...args] = process.argv.slice(2);
  check(
    usage,
    (command === 'snapshot' && args.length >= 2 && args.length <= 4) || (command === 'verify' && args.length === 1)
  );
  const evidence = command === 'snapshot' ? await snapshot(args) : verify(args[0]);
  console.log(JSON.stringify(redactValue(evidence), null, 2));
} catch (error) {
  console.error(redactValue(error.message));
  process.exitCode = 1;
}
