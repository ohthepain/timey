import { basename, dirname, resolve } from 'node:path';
import { closeSync, fstatSync, openSync, readSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { hasVerificationPreflightError } from '../verify-preflight.mjs';
import { infrastructureFailure, permissionFailure } from './strategy-repair.mjs';
import { pendingIssueMerge } from './flow-merge-state.mjs';
import { redactValue } from './activity.mjs';

const explanations = [
  [
    /\bnon-fast-forward\b|\(fetch first\)/i,
    'The remote branch has commits this checkout does not have. Bring those commits into the issue branch before retrying the push.',
  ],
  [
    /\bprotected branch\b|\bGH006\b|\bGH013\b/i,
    'GitHub rejected the change because a branch rule was not met. The log shows which rule blocked it.',
  ],
  [
    /^CONFLICT \(/im,
    'Git could not combine changes automatically. The log names the files that need a resolution in the issue checkout.',
  ],
  [
    /permission denied \(publickey\)|authentication failed|could not read Username/i,
    'Git could not sign in to the remote. Check the credentials for this checkout, then retry.',
  ],
  [
    /ERR_PNPM_OUTDATED_LOCKFILE/i,
    'The dependency lockfile and package manifests disagree. Update and commit the lockfile before retrying.',
  ],
];

export function commandError(output) {
  const lines = safeDiagnostic(output)
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^[\s{,]*"(?:kind|attribution|schema_version|gate_outcomes)"\s*:/.test(line));
  const errors = lines.filter((line) =>
    /\b(?:fatal|error|exception|assertionerror|timeout(?:error)?|timed out|conflict|failed|failure|rejected|denied|ERR_[A-Z_]+)\b/i.test(
      line
    )
  );
  const original = (errors.length ? errors : lines).slice(-12).join('\n').slice(-4000);
  const explanation = explanations.find(([pattern]) => pattern.test(original))?.[1];
  return { original, explanation };
}

function tapFailure(block) {
  const details = block.split(/^ *\.\.\. *$/m, 1)[0];
  const code = details.match(/^ *code: ['"]?([\w_]+)/m)?.[1];
  const message = details.match(/^ *error: ([^\n]+(?:\n {4,}[^\n]+)*)/m)?.[1] ?? '';
  return { code, message };
}

function operationError(error) {
  return hasVerificationPreflightError(error.message) || permissionFailure(error) || infrastructureFailure(error);
}

function nodeOperationFailure(output, tap) {
  const operation = tap.find((error) => error.code !== 'ERR_ASSERTION' && operationError(error));
  if (operation) return [operation.code, operation.message].filter(Boolean).join(' ');
  return output
    .split('\n')
    .find(
      (message) =>
        /^ *(?:Error:|Execution preflight:|listen E(?:ACCES|PERM):)/.test(message) && operationError({ message })
    );
}

function nodeTestDiagnostic(output) {
  const safe = safeDiagnostic(output);
  const failures = safe.split(/^(?:✖ failing tests:|TAP version \d+)$/m).at(-1);
  const tap = failures
    .split(/^ *not ok \d+\b/m)
    .slice(1)
    .map(tapFailure);
  const operation = nodeOperationFailure(failures, tap);
  if (operation) return { original: operation.slice(0, 4000), operationCode: 'CHECK_UNAVAILABLE' };
  const spec = failures.match(/^ *AssertionError \[ERR_ASSERTION\]:.*$/m);
  if (spec) return { original: spec[0].trim().slice(0, 4000) };
  const assertion = tap.find(({ code }) => code === 'ERR_ASSERTION');
  if (assertion) return { original: ('AssertionError [ERR_ASSERTION]: ' + assertion.message).slice(0, 4000) };
}

export function focusedCheckDiagnostic([tool, mode], exit, path) {
  if (!path) return {};
  const output = logTail(path);
  const nodeTest = [tool === 'node', mode === '--test', exit === 1].every(Boolean);
  if (nodeTest) return nodeTestDiagnostic(output) ?? commandError(output);
  return commandError(output);
}

export function commandLogError(path) {
  return commandError(logTail(path));
}

function logTail(path) {
  const descriptor = openSync(path, 'r');
  try {
    const { size } = fstatSync(descriptor);
    const tail = Buffer.alloc(Math.min(size, 32 * 1024));
    const length = readSync(descriptor, tail, 0, tail.length, size - tail.length);
    return tail.toString('utf8', 0, length);
  } finally {
    closeSync(descriptor);
  }
}

function readReport(cwd, path) {
  const file = realpathSync(resolve(cwd, path));
  if (dirname(file) !== resolve(realpathSync(cwd), '.issues/evidence')) return {};
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
}

function auditEvidence(cwd, path) {
  try {
    const audit = readReport(cwd, path);
    if (audit.kind === 'audit' && validRevision(audit.base_ref)) return audit;
  } catch {
    return;
  }
}

function validRevision(value) {
  return typeof value === 'string' && /^[a-f0-9]{7,64}$/i.test(value);
}

function pluralFinding(count) {
  return count === 1 ? ' finding' : ' findings';
}

function introducedFindings(attribution) {
  const counts = Object(attribution);
  const findings = [];

  for (const category of ['styling', 'dead_code', 'complexity', 'duplication', 'diff_risk']) {
    const count = counts[category + '_introduced'];
    if (Number.isSafeInteger(count) && count > 0)
      findings.push(count + ' introduced ' + category.replace('_', ' ') + pluralFinding(count));
  }
  return findings.join(', ');
}

function auditComparison(output, audit) {
  const start = output.match(/^START fallow: .*?audit --base ([a-f0-9]{7,64})\b/m);
  const base = start ? start[1] : audit.base_ref;
  if (!base) return '';
  const counts = base === audit.base_ref ? introducedFindings(audit.attribution) : '';
  return [' against ' + base.slice(0, 8), counts].filter(Boolean).join('. ');
}

function auditReport(cwd, path) {
  return auditEvidence(cwd, path + '.json') ?? auditEvidence(cwd, path) ?? {};
}

function fallowFailure(cwd, output, operation, path) {
  const local = operation === 'Git push' && /^Checking refs\/heads\/\S+ before push\b/m.test(output);
  const check = local ? 'Local pre-push Fallow audit failed' : 'Fallow audit failed';
  return check + auditComparison(output, auditReport(cwd, path)) + '. Review the audit linked in the log.';
}

function safeDiagnostic(output) {
  return redactValue(output)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/]+@/gi, '$1[redacted]@')
    .replace(
      /\b(?:authorization|[a-z_]*token|secret|password|credentials?|api[-_]key)(?:\s*[:=]|\s+).*/gi,
      '[redacted]'
    );
}

function commandCause(output) {
  const { original, explanation } = commandError(output);
  if (explanation) return explanation;
  if (/^Cannot resolve the Factory destination on /m.test(output))
    return 'Cannot resolve the Factory destination or find a common ancestor. Refresh Destination and retry Publish.';
  if (/\[remote rejected\]/i.test(original)) return 'The remote rejected the push.';
  const diagnostic = original
    .split('\n')
    .find(
      (line) =>
        /^(?:fatal|error|assertionerror|remote: error|FAIL)\b/i.test(line.trim()) &&
        !/[{}]|failed to push some refs/i.test(line)
    );
  return diagnostic?.slice(0, 240);
}

function operationName(command, args = []) {
  const name = basename(command);
  if (
    name === 'git' &&
    ['push', 'commit', 'merge', 'fetch', 'pull', 'rebase', 'checkout', 'switch', 'add'].includes(args[0])
  )
    return 'Git ' + args[0];
  return /^[a-z][a-z0-9.-]*$/i.test(name) ? name : 'The block command';
}

function matchesCommand(report, startedAt, operation) {
  const start = Date.parse(report.startedAt);
  const end = Date.parse(report.finishedAt);
  const checkpoint = { 'Git commit': 'commit', 'Git push': 'push' }[operation];
  if (checkpoint && report.checkpoint !== checkpoint) return false;
  return [
    start >= startedAt,
    end >= start,
    end <= Date.now(),
    report.passed === false,
    Array.isArray(report.checks),
  ].every(Boolean);
}

function verificationReport(cwd, output, startedAt, operation) {
  const marker = [...output.matchAll(/^Verification summary: (.+)$/gm)].at(-1);
  if (!marker) return;
  try {
    const report = readReport(cwd, marker[1]);
    if (!matchesCommand(report, startedAt, operation)) return;
    return report;
  } catch {
    return;
  }
}

function dependencyCause(error) {
  const mismatch =
    typeof error === 'string' && error.includes('installed dependencies do not match the snapshot lockfile');
  const reason = mismatch
    ? 'Installed dependencies do not match the snapshot lockfile.'
    : 'The dependency check failed.';
  return (
    reason +
    ' Verification stopped before tests ran (PREFLIGHT_DEPENDENCIES). Run pnpm install --frozen-lockfile in this checkout and retry.'
  );
}

export function hookSetupFailure(command, args, cwd, output, startedAt) {
  if (![command === 'git', ['commit', 'merge', 'push'].includes(args[0])].every(Boolean)) return;
  const report = verificationReport(cwd, output, startedAt, operationName(command, args));
  const failure = report?.checks.find((check) => check.name === 'fallow' && !check.passed && check.worktreeSetupError);
  if (failure && validRevision(report.base))
    return {
      worktreeSetupError: failure.worktreeSetupError,
      base: report.base,
      head: report.revision,
      tree: report.snapshot_tree,
    };
}

function reportCause(report) {
  if (report.errorCode === 'PREFLIGHT_DEPENDENCIES' && !report.checks.length) return dependencyCause(report.error);
  const name = report.checks
    .filter((item) => item?.passed === false)
    .map((item) => item.name)
    .at(-1);
  if (['typecheck', 'tests', 'build', 'format', 'format-changed', 'browser', 'factory', 'lint'].includes(name))
    return 'Verification failed during ' + name + '. Review the verification summary.';
}

function verificationCause(cwd, output, startedAt, operation) {
  const setup = verificationReport(cwd, output, startedAt, operation)?.checks.find((check) => check.worktreeSetupError);
  if (setup) return safeDiagnostic(setup.worktreeSetupError);
  return otherVerificationCause(cwd, output, startedAt, operation);
}
function otherVerificationCause(cwd, output, startedAt, operation) {
  const path = output.match(/^FAIL fallow: (.+-fallow\.log)$/m);
  if (path) return fallowFailure(cwd, output, operation, path[1]);
  const report = verificationReport(cwd, output, startedAt, operation);
  if (report) return reportCause(report);
  if (/^Execution preflight: installed dependencies do not match the snapshot lockfile\./m.test(output))
    return 'Installed dependencies do not match the snapshot lockfile. Run pnpm install --frozen-lockfile in this checkout and retry.';
}

function failedMerge(cwd, operation) {
  if (operation !== 'Git commit' && operation !== 'Git merge') return;
  try {
    return pendingIssueMerge(cwd);
  } catch {
    return;
  }
}

function gitCause(merge, output) {
  if (!merge?.conflicts.length) return commandCause(output);
  const file = safeDiagnostic(merge.conflicts[0])
    .replace(/[\r\n]/g, ' ')
    .slice(0, 240);
  return 'Unresolved merge conflict in ' + file + '. Resolve the conflict and stage the file before retrying.';
}

function verificationLabel(operation, merge, verification) {
  return operation === 'Git commit' && merge && verification ? 'Merge commit verification' : operation;
}

export function commandFailureMessage({ command, args, cwd, output, log, code, termination, timedOut, startedAt }) {
  if (timedOut) return;
  const operation = operationName(command, args);
  const verification = verificationCause(cwd, output, startedAt, operation);
  const merge = failedMerge(cwd, operation);
  const label = verificationLabel(operation, merge, verification);
  const cause = verification ?? gitCause(merge, output);
  return [label + ' failed (' + (termination || code) + ').', cause, 'Inspect ' + log + '.'].filter(Boolean).join(' ');
}
