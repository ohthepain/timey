import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { storedIssueId } from './issue-storage-actions.mjs';
import { redactValue } from './activity.mjs';
import { digest } from './common.mjs';
import { savedAttemptFinish } from './flow-merge-recovery.mjs';
import { openProjectEvidence } from './stores/runtime.mjs';
import { projectGitSettingsSource } from './project-git-settings.mjs';

const uuid = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const attemptDirectoryName = new RegExp(`^${uuid}$`);
const attemptReference = new RegExp(`(?<![\\w-])(?:${uuid}|[a-f0-9]{8,12})(?![\\w-])`, 'gi');
const issueReference = /(?:^|[\s(`])\/\?issue=([\w-]{1,100})(?=$|[\s)`&#])/g;
const pullRequestReference = /\b(?:PR|pull request)\s+#(\d{1,9})\b/gi;
const attemptLimit = 12;
const eventLimit = 24;
const fileLimit = 4 * 1024 * 1024;
const timingFileLimit = 16 * 1024 * 1024;
const timingPhases = new Set([
  'boss-slot-request',
  'boss-slot-wait',
  'boss-delivery-slot-wait',
  'boss-slot-state',
  'boss-slot-granted',
  'boss-slot-release',
  'boss-reconciliation',
  'push',
  'publication',
  'repair-pr-readiness',
  'first-ci-discovery',
  'ci-queue',
  'ci-execution',
  'first-ci-completion-observed',
  'confirmation-resume',
  'merge-confirmation',
  'batch-delivery-confirmation',
  'delivery-receipt-construction',
  'delivery-receipt-persistence',
  'result-evidence-saving',
  'result-confirmation',
  'store-error',
  'store-recovered',
]);
const timingFields = [
  'phase',
  'startedAt',
  'finishedAt',
  'status',
  'elapsedMs',
  'pr',
  'runId',
  'runAttempt',
  'revision',
  'tree',
  'target',
  'targetBranch',
  'branch',
  'mergedRevision',
  'fromAttemptId',
  'queuedAt',
  'changedAt',
  'ownerAttempt',
  'ownerIssue',
  'operation',
];

function readJsonEvidence(path, base, limit = fileLimit) {
  try {
    const resolved = realpathSync(path);
    if (!scopedEvidenceFile(resolved, base, limit)) return;
    const bytes = readFileSync(resolved);
    return { value: JSON.parse(bytes), sha256: digest(bytes) };
  } catch {
    return undefined;
  }
}

function scopedEvidenceFile(path, base, limit) {
  if (!path.startsWith(realpathSync(base) + sep)) return false;
  const stat = statSync(path);
  return stat.isFile() && stat.size <= limit;
}

function localDirectories(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
}

function namedAttempts(text, directory) {
  const mentions = [...new Set(text.toLowerCase().match(attemptReference))];
  if (!mentions.length) return [];
  const local = localDirectories(directory).filter((id) => attemptDirectoryName.test(id));
  return mentions.flatMap((mention) => {
    if (mention.length === 36) return [mention];
    const matches = local.filter((id) => id.startsWith(mention));
    return matches.length === 1 ? matches : [];
  });
}

function pullRequestIssues(root, flows, text) {
  const numbers = new Set([...text.matchAll(pullRequestReference)].map(([, number]) => Number(number)));
  if (!numbers.size) return [];
  const issues = join(root, '.issues');
  const configPath = projectGitSettingsSource(root);
  if (!configPath) return [];
  const config = readJsonEvidence(configPath, issues);
  const repository = config?.value.repository;
  if (!repository) return [];
  const directory = join(issues, 'store-runtime/github-observations');
  const observations = localDirectories(flows).map((id) => ({
    id,
    number: savedPullRequest(directory, id, repository),
  }));
  return [...numbers].flatMap((number) => {
    const matches = observations.filter((entry) => entry.number === number);
    return matches.length === 1 ? [matches[0].id] : [];
  });
}

function savedPullRequest(directory, issueId, repository) {
  const { value = {} } = readJsonEvidence(join(directory, digest(issueId) + '.json'), directory) ?? {};
  const { repository: observed, value: { pr } = {} } = value;
  if (observed === repository) return pr?.number;
}

async function linkedFlow(service, issueId, flows) {
  const local = readJsonEvidence(join(flows, issueId, 'flow.json'), flows);
  if (local) return local.value;
  const record = await service.projectStores?.coordination.get('flows/' + issueId);
  return record?.value;
}

function linkedAttempts({ blocks = [], retiredBlocks = [], issueId }) {
  return [...blocks, ...retiredBlocks]
    .filter(({ kind }) => kind === 'merge')
    .flatMap(({ attempts }) => attempts ?? [])
    .filter(({ id }) => /^[\w-]{1,120}$/.test(id))
    .slice(-attemptLimit)
    .map((attempt) => ({ attemptId: attempt.id, issueId, attempt }));
}

function timingEvent(event) {
  const fields = scalarFields(event, timingFields);
  if (event.storeError) fields.storeError = scalarFields(event.storeError, ['phase', 'code', 'postgresExplanation']);
  return fields;
}

function scalarFields(value, keys) {
  return Object.fromEntries(
    keys
      .filter((key) => ['string', 'number'].includes(typeof value[key]) || value[key] === null)
      .map((key) => [key, value[key]])
  );
}

function isTimingReport(timing, attemptId) {
  return timing?.attemptId === attemptId && Array.isArray(timing.intervals);
}

function timingSummary(file, attemptId, path) {
  if (!file || !isTimingReport(file.value, attemptId)) return;
  const { value: timing, sha256 } = file;
  const { terminalStatus, startedAt, endedAt, observedUntil, lastObservedPhase, runnerRevision } = timing;
  const selected = selectTimingEvents(timing.intervals);
  return {
    terminalStatus,
    startedAt,
    endedAt,
    observedUntil,
    lastObservedPhase,
    runnerRevision,
    source: { path, sha256 },
    events: selected.map(timingEvent),
    omittedEvents: timing.intervals.length - selected.length,
  };
}

function selectTimingEvents(intervals) {
  const relevant = intervals.filter((event) => event && (timingPhases.has(event.phase) || event.storeError));
  const groups = Map.groupBy(relevant, ({ phase }) => (timingPhases.has(phase) ? phase : 'other-store-error'));
  const selected = new Set();
  for (const [phase, events] of groups) {
    const edge = phase === 'boss-slot-request' ? 1 : eventLimit / 2;
    for (const event of [...events.slice(0, edge), ...events.slice(-edge)]) selected.add(event);
  }
  return relevant.filter((event) => selected.has(event));
}

function localTiming(directory, attemptId) {
  const reports = ['merge-timing.json', 'merge-timing-live.json']
    .map((filename) => join(directory, attemptId, filename))
    .map((path) => timingSummary(readJsonEvidence(path, directory, timingFileLimit), attemptId, path))
    .filter(Boolean);
  return reports.sort((a, b) => observationTime(b).localeCompare(observationTime(a)))[0];
}

function observationTime({ observedUntil, endedAt, startedAt }) {
  return observedUntil ?? endedAt ?? startedAt ?? '';
}

async function sharedTiming(service, { attemptId, issueId, saved }) {
  const path = await openProjectEvidence(service, issueId, saved.path, saved.sha256);
  if (!path) return;
  const file = readJsonEvidence(path, dirname(path), timingFileLimit);
  if (file?.sha256 === saved.sha256) return timingSummary(file, attemptId, saved.path);
}

async function finishReceipt(stores, attemptId) {
  const receipt = await savedAttemptFinish(stores, attemptId).catch(() => undefined);
  if (receipt?.kind !== 'finish-attempt' || receipt.input.owner.attemptId !== attemptId) return { input: {} };
  return receipt;
}

function finishSummary(receipt, issueId) {
  const { owner, result } = receipt.input;
  if (!owner || owner.issueId !== issueId) return { unavailable: 'The recorded finish receipt could not be read.' };
  return { status: receipt.status, confirmedAt: receipt.confirmedAt, outcome: result?.status };
}

async function attemptEvidence(service, directory, entry) {
  const { attemptId } = entry;
  const receipt = await finishReceipt(service.projectStores, attemptId);
  const { owner = {}, result } = receipt.input;
  const { issueId = owner.issueId, attempt = result } = entry;
  const saved = mergeTimingReference(attempt);
  const timing = await resolveTiming(service, directory, { attemptId, issueId, saved });
  if (![timing, entry.attempt, saved].some(Boolean)) return;
  return {
    attemptId,
    issueId,
    timing: timing ?? { unavailable: 'The retained Merge timing could not be read.' },
    finish: finishSummary(receipt, issueId),
  };
}

function mergeTimingReference(attempt) {
  return attempt?.evidence?.find(({ key, sha256 }) => key === 'mergeTiming' && /^[a-f0-9]{64}$/.test(sha256));
}

async function resolveTiming(service, directory, entry) {
  try {
    const local = localTiming(directory, entry.attemptId);
    if (local) return local;
    if (entry.saved) return await sharedTiming(service, entry);
  } catch {
    return undefined;
  }
}

export function investigationText(ctx) {
  return [
    ctx.issue.content,
    ...(ctx.attempt.details ?? []).map(({ value }) => (typeof value === 'string' ? value : '')),
    ...(ctx.block.comments ?? []).slice(-20).map(({ text }) => text),
  ].join('\n');
}

async function relatedAttempts(service, text, directory) {
  const flows = join(service.root, '.issues/flows');
  const named = namedAttempts(text, directory).map((attemptId) => [attemptId, { attemptId }]);
  const links = [
    ...new Set([
      ...[...text.matchAll(issueReference)].map(([, id]) => storedIssueId(service.root, id)),
      ...pullRequestIssues(service.root, flows, text),
    ]),
  ].slice(0, attemptLimit);
  const entries = new Map(named);
  for (const issueId of links) {
    const attempts = await attemptsFromIssue(service, issueId, flows);
    for (const entry of attempts) entries.set(entry.attemptId, entry);
  }
  return [...entries.values()].slice(0, attemptLimit);
}

async function attemptsFromIssue(service, issueId, flows) {
  const flow = await linkedFlow(service, issueId, flows).catch(() => undefined);
  return flow?.issueId === issueId ? linkedAttempts(flow) : [];
}

export async function retainInvestigationMergeEvidence(service, ctx, folder) {
  const directory = join(service.root, '.issues/factory-ui/flow-evidence');
  const attempts = [];
  for (const entry of await relatedAttempts(service, investigationText(ctx), directory)) {
    ctx.signal.throwIfAborted();
    const evidence = await attemptEvidence(service, directory, entry);
    if (evidence) attempts.push(evidence);
  }
  if (!attempts.length) return;
  return writeHandoff(folder, attempts);
}

function writeHandoff(folder, attempts) {
  const record = redactValue({
    coverage:
      'Retained Merge timing and finish records for named attempts and linked issues. Repeated and unrelated intervals are omitted. These runner observations do not establish the full historical Coordination store state.',
    attempts,
  });
  const body = JSON.stringify(record, null, 2) + '\n';
  const path = join(folder, 'related-merge-evidence.json');
  const evidence = { key: 'relatedMergeEvidence', path, sha256: digest(body), label: 'Related Merge evidence' };
  writeFileSync(path, body, { mode: 0o600 });
  return { evidence, promptValue: body.length <= 12000 ? record : { evidence, coverage: record.coverage } };
}
