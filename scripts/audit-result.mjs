// This validator is deliberately tied to the pinned CLI/report schema.
const failures = (checks) => checks.filter(([passed]) => !passed).map(([, reason]) => reason);
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parseAudit(stdout) {
  try {
    const report = JSON.parse(stdout);
    return isRecord(report) ? report : null;
  } catch {
    return null;
  }
}
function validIdentity(audit) {
  return audit.kind === 'audit' && audit.schema_version === 13 && audit.version === '3.35.0';
}
function validGateOutcomes(outcomes, { allowWarn = false } = {}) {
  if (outcomes === undefined) return true;
  if (!isRecord(outcomes)) return false;
  const ok = (status) => status === 'pass' || (allowWarn && status === 'warn');
  return Object.keys(outcomes).length > 0 && Object.values(outcomes).every((outcome) => ok(outcome?.status));
}
function summaryErrors(summary) {
  const counts = ['dead_code_issues', 'complexity_findings', 'duplication_clone_groups'];
  return failures(counts.map((key) => [summary?.[key] === 0, `${key}: ${summary?.[key]}.`]));
}
function hasFindings(section, key) {
  if (section === undefined) return false;
  if (!isRecord(section)) return true;
  return !Array.isArray(section[key]) || section[key].length !== 0;
}
function analysisErrors(audit) {
  return failures([
    [(audit.dead_code?.total_issues ?? 0) === 0, 'Fallow reported dead-code findings.'],
    [!hasFindings(audit.complexity, 'findings'), 'Fallow reported invalid or nonempty complexity findings.'],
    [!hasFindings(audit.duplication, 'clone_groups'), 'Fallow reported invalid or nonempty duplication findings.'],
  ]);
}
function deadCodeErrors(audit) {
  return failures([[(audit.dead_code?.total_issues ?? 0) === 0, 'Fallow reported dead-code findings.']]);
}
function sharedReportErrors(audit) {
  return failures([
    [validIdentity(audit), 'Unsupported Fallow report; expected pinned 3.35.0 schema 13.'],
    [(audit.command ?? 'audit') === 'audit', 'Fallow did not return an audit command result.'],
  ]);
}
function deadCodeIntegrityErrors(audit) {
  return failures([
    [audit.summary?.dead_code_has_errors !== true, 'Fallow reported dead-code analysis errors.'],
  ]).concat(deadCodeErrors(audit));
}
function strictReportErrors(audit) {
  return sharedReportErrors(audit).concat(
    deadCodeIntegrityErrors(audit),
    failures([
      [audit.verdict === 'pass', `Fallow verdict: ${audit.verdict}.`],
      [audit.attribution?.gate === 'all', 'Fallow did not enforce all findings in changed files.'],
      [validGateOutcomes(audit.gate_outcomes), 'Fallow reported an invalid or unsuccessful gate outcome.'],
    ]),
    summaryErrors(audit.summary),
    analysisErrors(audit)
  );
}
function reportErrors(audit, scope) {
  return scope === 'empty' ? strictReportErrors(audit) : checkpointReportErrors(audit);
}
function checkpointReportErrors(audit) {
  const gate = audit.attribution?.gate ?? 'unknown';
  const newOnly = gate === 'new-only' || gate === 'introduced';
  const verdictOk = audit.verdict === 'pass' || audit.verdict === 'warn';
  const trustVerdict = newOnly && verdictOk;
  return sharedReportErrors(audit).concat(
    trustVerdict ? [] : deadCodeIntegrityErrors(audit),
    failures([
      [verdictOk, `Fallow verdict must be pass or warn; got ${audit.verdict}.`],
      [newOnly || gate === 'all', `Fallow gate must be new-only or all; got ${gate}.`],
      [
        validGateOutcomes(audit.gate_outcomes, { allowWarn: true }),
        'Fallow reported an invalid or unsuccessful gate outcome.',
      ],
    ])
  );
}
function processErrors(result) {
  return failures([
    [result.status === 0, `Fallow exited ${result.status}.`],
    [!result.error, 'Fallow could not run.'],
    [!/\bwarn(?:ing)?\b/i.test(result.stderr ?? ''), 'Fallow emitted a warning; inspect the raw log.'],
  ]);
}
function diagnosticAssessment(diagnostics) {
  if (!Array.isArray(diagnostics)) return { reasons: ['Missing analysis diagnostics.'], limitations: [] };
  if (diagnostics.some((entry) => !entry || typeof entry !== 'object' || typeof entry.kind !== 'string'))
    return { reasons: ['Malformed analysis diagnostics.'], limitations: [] };
  const unmeasured = (d) =>
    ['boundaries-not-configured', 'rule-packs-not-configured'].includes(d.kind) && !d.degrades_analysis;
  return {
    reasons: diagnostics.filter((d) => !unmeasured(d)).map((d) => `${d.kind}: ${d.message}`),
    limitations: diagnostics.filter(unmeasured),
  };
}
function sourceScope(changedFiles) {
  if (!Array.isArray(changedFiles)) return 'unverified';
  return changedFiles.length === 0 ? 'empty' : 'changed-files';
}
function compactEmpty(audit, scope) {
  return scope === 'empty' && audit.changed_files_count === 0 && audit.dead_code === undefined;
}
function scopedDiagnostics(audit, scope) {
  if (compactEmpty(audit, scope)) return { reasons: [], limitations: [] };
  return diagnosticAssessment(audit.dead_code?.workspace_diagnostics);
}
function scopeAssessment(audit, scope) {
  if (scope !== 'empty') return { reasons: [], limitations: [] };
  return {
    reasons: failures([[audit.changed_files_count === 0, 'Fallow scope disagrees with the empty exported Git diff.']]),
    limitations: [{ kind: 'empty-source-diff', message: 'No changed source; unrelated analysis was not measured.' }],
  };
}
function introducedFindingSummaries(audit) {
  if (audit.verdict !== 'fail' && audit.verdict !== 'error') return [];
  const lines = [];
  for (const finding of audit.dead_code?.unused_files ?? []) {
    if (finding.introduced) lines.push(`Introduced unused file: ${finding.path}`);
  }
  for (const finding of audit.dead_code?.unused_exports ?? []) {
    if (finding.introduced)
      lines.push(`Introduced unused export: ${finding.export_name} (${finding.path}:${finding.line})`);
  }
  for (const finding of audit.complexity?.findings ?? []) {
    if (finding.introduced && finding.effective_severity === 'error')
      lines.push(`Introduced complexity: ${finding.name} (${finding.path}:${finding.line})`);
  }
  return lines;
}
function fallowWorktreeSetupError(audit, status) {
  const { error, message, exit_code } = audit;
  if ([error === true, exit_code === 2, status === 2, typeof message === 'string'].every(Boolean))
    return message.match(/^could not create a temporary worktree for base ref '[^'\r\n]+'$/)?.[0];
}

// Warning verdicts and some warnings still exit zero; inspect evidence, too.
export function assessAudit(result, changedFiles, options = {}) {
  // Only the caller's exported/indexed Git diff can establish empty scope.
  // A zero count in the tool's report is never sufficient evidence.
  const scope = sourceScope(changedFiles);
  const audit = parseAudit(result.stdout);
  if (!audit)
    return { passed: false, reasons: ['Fallow did not return a valid JSON audit object.'], limitations: [], scope };
  const worktreeSetupError = fallowWorktreeSetupError(audit, result.status);
  if (worktreeSetupError)
    return { passed: false, reasons: [worktreeSetupError], limitations: [], scope, audit, worktreeSetupError };
  const diagnostics = scopedDiagnostics(audit, scope),
    scopeResult = scopeAssessment(audit, scope);
  const reasons = [
    ...processErrors(result),
    ...reportErrors(audit, scope),
    ...introducedFindingSummaries(audit),
    ...diagnostics.reasons,
    ...scopeResult.reasons,
    ...warningFindingErrors(audit, options),
  ];
  return {
    passed: reasons.length === 0,
    reasons,
    limitations: [...diagnostics.limitations, ...scopeResult.limitations],
    scope,
    audit,
  };
}

function warningFindingErrors(audit, options) {
  if (!options.warningsAsErrors) return [];
  const findings = [audit.dead_code, audit.complexity, audit.duplication].some(hasIntroducedFinding);
  const reasons = [audit.verdict === 'warn', newAttribution(audit.attribution), findings];
  return reasons.some(Boolean) ? ['New Fallow findings, including warnings, must be repaired.'] : [];
}

function newAttribution(attribution = {}) {
  return Object.entries(attribution).some(([key, count]) => key.endsWith('_introduced') && Number(count) > 0);
}

function hasIntroducedFinding(value) {
  if (!value || typeof value !== 'object') return false;
  return value.introduced === true || Object.values(value).some(hasIntroducedFinding);
}
