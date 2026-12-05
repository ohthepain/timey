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
    const report = JSON.parse(content);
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

function intervalContext(interval, escape) {
  const {
    revision,
    tree,
    target,
    targetBranch,
    previousTarget,
    pr,
    runId,
    runAttempt,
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
    'CI attempt': runId == null ? null : (runAttempt ?? 'Unknown'),
    'Provider job completion': interval.providerCompletedAt,
    Repair: repairAttemptId,
    Turn: turnId,
    'Repaired candidate': repairedRevision,
    'Repaired tree': repairedTree,
    Issue: issueId,
    'Batch entry revision': integrationRevision,
    'Target merge revision': deliveryRevision,
    'Target PR': deliveryPR,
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
    <td>${intervalContext(interval, escape)}${sourceLink}${resumedLink(interval.resumedFrom, artifacts, escape)}${collectedLink(interval, artifacts, escape)}${evidenceLinks(interval.evidence, artifacts, escape)}</td>
  </tr>`;
}

export function renderMergeTiming(report, artifacts, escape) {
  const {
    attemptId,
    elapsedMs,
    coveredMs,
    unclassifiedMs,
    intervals,
    resumedFromAttemptId,
    runnerRevision,
    observedUntil,
    exportedAt,
    endedAt,
  } = report;
  const sources = new Map(intervals.filter(({ id }) => id != null).map((interval) => [interval.id, interval]));
  return `<p>Merge attempt <code>${escape(attemptId)}</code></p>
    ${resumedFromAttemptId ? attemptLink(resumedFromAttemptId, 'Previous Merge attempt ' + resumedFromAttemptId, artifacts, escape) : ''}
    ${runnerRevision ? `<p>Runner startup revision <code>${escape(runnerRevision)}</code></p>` : ''}
    ${exportedAt ? `<p>Last observed ${escape(timestamp(observedUntil))} · Exported ${escape(timestamp(exportedAt))} · Attempt ended ${escape(timestamp(endedAt))}</p>` : ''}
    <p>Elapsed ${escape(duration(elapsedMs))} · Observed ${escape(duration(coveredMs))} · Unknown ${escape(duration(unclassifiedMs))}</p>
    ${timingTable('Merge timing', intervals, sources, artifacts, escape)}
    ${renderBossDelivery(report.bossDelivery, escape)}`;
}

function timingTable(label, intervals, sources, artifacts, escape) {
  return `<table aria-label="${label}">
      <thead><tr><th scope="col">Phase</th><th scope="col">Start (UTC)</th><th scope="col">Finish (UTC)</th><th scope="col">Duration</th><th scope="col">Candidate and evidence</th></tr></thead>
      <tbody>${intervals.map((interval, index) => intervalRow(interval, index, sources, artifacts, escape)).join('')}</tbody>
    </table>`;
}

function renderBossDelivery(entries, escape) {
  if (!Array.isArray(entries) || !entries.length) return '';
  const intervals = entries.flatMap(
    ({ issueId, batchIssueId, contribution, delivery, slotWait, batchToTarget }, index) => {
      const identity = { issueId, batchIssueId };
      return [
        { ...slotWait, ...identity, id: `boss-${index}-slot`, phase: 'boss-slot-wait' },
        {
          ...batchToTarget,
          ...identity,
          id: `boss-${index}-delivery`,
          phase: 'batch-to-target',
          integrationRevision: contribution?.revision,
          deliveryRevision: delivery?.revision,
          deliveryPR: delivery?.pr,
        },
      ];
    }
  );
  return `<h3>Boss delivery timing</h3>${timingTable('Boss delivery timing', intervals, new Map(), [], escape)}`;
}

export function focusMergeTimingEvent(report, eventId, document) {
  const id = report.intervals.some((interval) => interval.id === eventId) && rowId(eventId);
  if (id) document.getElementById(id)?.focus();
}
