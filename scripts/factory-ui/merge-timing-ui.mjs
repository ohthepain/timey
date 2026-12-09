const phaseLabels = {
  'assembled-stack': 'Assembled stack verification',
  'local-suite': 'Local suite verification',
  'local-suite-check': 'Local suite check',
  'local-preflight': 'Local preflight',
  'pr-head-acknowledged': 'PR head acknowledged',
  'first-ci-discovery': 'First CI discovery',
  'first-ci-completion-observed': 'First CI completion observed',
  'run-slot-dispatch': 'Run slot dispatched',
  'run-dispatch-wait': 'Wait for Run dispatch',
  'ci-queue': 'CI queue',
  'ci-execution': 'CI execution',
  'ci-job': 'CI job',
  'boss-slot-wait': 'Boss slot wait',
  'boss-slot-state': 'Boss slot state',
  'boss-slot-granted': 'Boss slot granted',
  'batch-to-target': 'Batch to target',
  'repair-pr-readiness': 'Repair PR readiness',
  unattributed: 'Unknown gap',
};

const seconds = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const duration = (milliseconds) =>
  Number.isFinite(milliseconds) ? seconds.format(milliseconds / 1000) + ' s' : 'Unknown';
const timestamp = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : 'Unknown');
const phaseLabel = (name) => (Object.hasOwn(phaseLabels, name) ? phaseLabels[name] : name.replaceAll('-', ' '));

export function mergeTimingReport(content, attemptId) {
  try {
    const report = typeof content === 'string' ? JSON.parse(content) : content;
    if (isMergeTimingReport(report, attemptId)) return report;
  } catch {
    return;
  }
}

function isMergeTimingReport(report, attemptId) {
  return (
    report?.attemptId === attemptId &&
    Array.isArray(report.intervals) &&
    report.intervals.every((interval) => typeof interval?.phase === 'string')
  );
}

function rowId(eventId, index) {
  return 'merge-timing-' + (eventId ?? index);
}

function ciAttempt({ runId, runAttempt }) {
  if (runId != null) return runAttempt ?? 'Unknown';
}

function intervalContext(interval, escape) {
  const {
    revision,
    tree,
    target,
    targetBranch,
    previousTarget,
    pr,
    runId,
    repairAttemptId,
    turnId,
    repairedRevision,
    repairedTree,
    observedPhase,
    batchIssueId,
    issueId,
    integrationRevision,
    deliveryRevision,
    deliveryPR,
    runnerRevision,
    finishedByRunnerRevision,
    receiptSha256,
  } = interval;
  const { phase: failedStage, code: storeCode, postgresExplanation } = interval.storeError ?? {};
  const references = {
    Candidate: revision,
    Tree: tree,
    Target: target,
    Branch: targetBranch,
    'Previous target': previousTarget,
    PR: pr,
    'CI run': runId,
    'CI attempt': ciAttempt(interval),
    'Provider job completion': interval.providerCompletedAt,
    Repair: repairAttemptId,
    Turn: turnId,
    'Repaired candidate': repairedRevision,
    'Repaired tree': repairedTree,
    Issue: issueId,
    'Batch entry revision': integrationRevision,
    'Target merge revision': deliveryRevision,
    'Target PR': deliveryPR,
    'Runner revision': runnerRevision,
    'Finished by runner revision': finishedByRunnerRevision === runnerRevision ? null : finishedByRunnerRevision,
    'Receipt digest': receiptSha256,
    'Slot owner': [interval.ownerIssue, interval.ownerAttempt].find(Boolean),
    'Blocking operation': interval.operation,
    'Queued since': interval.queuedAt,
    'Last observed change': interval.changedAt,
    'Failed store operation': failedStage,
    'Store error': storeCode,
    'Database explanation': postgresExplanation,
    'Last phase': observedPhase,
  };
  return (
    Object.entries(references)
      .filter(([, value]) => value != null)
      .map(([label, value]) => `<div>${label} <code>${escape(value)}</code></div>`)
      .join('') + batchLink(batchIssueId, escape)
  );
}

function batchLink(issueId, escape) {
  if (!issueId) return '';
  return `<div>Boss batch <a href="/?issue=${escape(encodeURIComponent(issueId))}"><code>${escape(issueId)}</code></a></div>`;
}

function artifactButton(artifact, label, escape, eventId = '') {
  return `<button type="button" class="evidence-link" data-open-file="${escape(artifact.path)}" data-artifact-id="${escape(artifact.id)}" data-timing-event="${escape(eventId)}">${escape(label)}</button>`;
}

function localEventLink(eventId, label, escape) {
  const id = rowId(eventId);
  return `<a href="#${escape(encodeURIComponent(id))}" data-timing-row="${escape(id)}">${escape(label)}</a>`;
}

function attemptLink(attemptId, label, artifacts, escape, eventId) {
  const artifact = artifacts.find((entry) => entry.label === 'Merge timing' && entry.attemptId === attemptId);
  return artifact ? artifactButton(artifact, label, escape, eventId) : `<div>${escape(label)}</div>`;
}

function resumedLink(resumedFrom, artifacts, escape) {
  if (!resumedFrom) return '';
  const { attemptId, handoffEventId, turnId } = resumedFrom;
  const label = ['Resumed from', attemptId, turnId && 'turn ' + turnId].filter(Boolean).join(' ');
  return attemptLink(attemptId, label, artifacts, escape, handoffEventId);
}

function collectedLink({ attemptId, collectedAttemptId }, artifacts, escape) {
  if (!collectedAttemptId || collectedAttemptId === attemptId) return '';
  return attemptLink(
    collectedAttemptId,
    'Evidence collected by Merge attempt ' + collectedAttemptId,
    artifacts,
    escape
  );
}

function evidenceLinks(evidence, artifacts, escape) {
  if (!Array.isArray(evidence)) return '';
  return evidence
    .map((file) => {
      const artifact = artifacts.find(({ originalPath }) => originalPath === file?.path);
      return artifact ? artifactButton(artifact, file.label ?? artifact.label, escape) : '';
    })
    .join('');
}

function contributionLink({ scope, attemptId }, artifacts, escape) {
  if (scope !== 'delivery' || !attemptId) return '';
  return attemptLink(attemptId, 'Contribution attempt ' + attemptId, artifacts, escape);
}

function receiptLink({ receiptSha256 }, artifacts, escape) {
  if (!receiptSha256) return '';
  const receipt = artifacts.find(({ sha256 }) => sha256 === receiptSha256);
  return receipt ? artifactButton(receipt, 'Open delivery receipt', escape) : '';
}

function intervalRow(interval, index, sources, artifacts, escape) {
  const { id, phase, startedAt, finishedAt, elapsedMs, status, rejection, unknown, name, check, gate } = interval;
  const source = sources.get(interval.sourceEventId ?? interval.discoveryId);
  const phaseDetail = [phaseLabel(phase), name ?? check, gate, status, rejection, unknown].filter(Boolean);
  const sourceLink = source ? localEventLink(source.id, 'Open ' + phaseLabel(source.phase), escape) : '';
  return `<tr id="${escape(rowId(id, index))}" tabindex="-1">
    <th scope="row">${escape(phaseDetail.join(' · '))}</th>
    <td>${escape(timestamp(startedAt))}</td>
    <td>${escape(timestamp(finishedAt))}</td>
    <td>${escape(duration(elapsedMs))}</td>
    <td>${intervalContext(interval, escape)}${sourceLink}${resumedLink(interval.resumedFrom, artifacts, escape)}${collectedLink(interval, artifacts, escape)}${contributionLink(interval, artifacts, escape)}${receiptLink(interval, artifacts, escape)}${evidenceLinks(interval.evidence, artifacts, escape)}</td>
  </tr>`;
}

function attemptTimestamps({ observedUntil, exportedAt, endedAt }, escape) {
  if (!exportedAt && !endedAt) return '';
  return `<p>Last observed ${escape(timestamp(observedUntil))} · Exported ${escape(timestamp(exportedAt))} · Attempt ended ${escape(timestamp(endedAt))}</p>`;
}

export function renderMergeTiming(report, artifacts, escape) {
  const { attemptId, elapsedMs, coveredMs, unclassifiedMs, resumedFromAttemptId, runnerRevision } = report;
  const intervals = timelineIntervals(report);
  const sources = new Map(intervals.filter(({ id }) => id != null).map((interval) => [interval.id, interval]));
  return `<p>Merge attempt <code>${escape(attemptId)}</code></p>
    ${resumedFromAttemptId ? attemptLink(resumedFromAttemptId, 'Previous Merge attempt ' + resumedFromAttemptId, artifacts, escape) : ''}
    ${runnerRevision ? `<p>Runner startup revision <code>${escape(runnerRevision)}</code></p>` : ''}
    ${attemptTimestamps(report, escape)}
    <p>Elapsed ${escape(duration(elapsedMs))} · Observed ${escape(duration(coveredMs))} · Unknown ${escape(duration(unclassifiedMs))}</p>
    <table aria-label="Merge timing">
      <thead><tr><th scope="col">Phase</th><th scope="col">Start (UTC)</th><th scope="col">Finish (UTC)</th><th scope="col">Duration</th><th scope="col">Candidate and evidence</th></tr></thead>
      <tbody>${intervals.map((interval, index) => intervalRow(interval, index, sources, artifacts, escape)).join('')}</tbody>
    </table>`;
}

function legacyDeliveryRows({ issueId, batchIssueId, contribution, delivery, slotWait, batchToTarget }, index) {
  const { attemptId, revision: integrationRevision, receiptSha256 } = contribution ?? {};
  const { revision: deliveryRevision, pr: deliveryPR } = delivery ?? {};
  const identity = { issueId, batchIssueId, attemptId, scope: 'delivery' };
  return [
    { ...slotWait, ...identity, id: `boss-${index}-slot`, phase: 'boss-slot-wait' },
    {
      ...batchToTarget,
      ...identity,
      id: `boss-${index}-delivery`,
      phase: 'batch-to-target',
      integrationRevision,
      receiptSha256,
      deliveryRevision,
      deliveryPR,
    },
  ];
}

function timelineIntervals({ attemptId, intervals, bossDelivery }) {
  if (!Array.isArray(bossDelivery) || !bossDelivery.length) return intervals;
  if (intervals.some(({ phase }) => phase === 'batch-to-target')) return intervals;
  const hasOwnSlot = intervals.some(({ phase }) => phase === 'boss-slot-wait');
  const deliveryIntervals = bossDelivery
    .flatMap(legacyDeliveryRows)
    .filter((row) => !hasOwnSlot || row.phase !== 'boss-slot-wait' || row.attemptId !== attemptId);
  return [...intervals, ...deliveryIntervals].sort((a, b) =>
    String(a.startedAt ?? '').localeCompare(b.startedAt ?? '')
  );
}

export function focusMergeTimingEvent(report, eventId, document) {
  const id = report.intervals.some((interval) => interval.id === eventId) && rowId(eventId);
  if (id) document.getElementById(id)?.focus();
}
