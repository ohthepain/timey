import { basename, dirname, resolve } from 'node:path';
import { closeSync, fstatSync, openSync, readSync, readFileSync, realpathSync, statSync } from 'node:fs';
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

function commandError(output) {
  const lines = safeDiagnostic(output)
    .split(/\r?\n/)
    .filter((line) => line.trim() && !/^[\s{,]*"(?:kind|attribution|schema_version|gate_outcomes)"\s*:/.test(line));
  const errors = lines.filter((line) =>
    /\b(?:fatal|error|exception|assertionerror|conflict|failed|failure|rejected|denied|ERR_[A-Z_]+)\b/i.test(line)
  );
  const original = (errors.length ? errors : lines).slice(-12).join('\n').slice(-4000);
  const explanation = explanations.find(([pattern]) => pattern.test(original))?.[1];
  return { original, explanation };
}

export function commandLogError(path) {
  const descriptor = openSync(path, 'r');
  try {
    const { size } = fstatSync(descriptor);
    const tail = Buffer.alloc(Math.min(size, 32 * 1024));
    const length = readSync(descriptor, tail, 0, tail.length, size - tail.length);
    return commandError(tail.toString('utf8', 0, length));
  } finally {
    closeSync(descriptor);
  }
}

function readAudit(cwd, path) {
  const file = realpathSync(resolve(cwd, path));
  if (dirname(file) !== resolve(realpathSync(cwd), '.issues/evidence')) return {};
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
}

function auditEvidence(cwd, path) {
  try {
    const audit = readAudit(cwd, path);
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
  if (name === 'git' && args.includes('push')) return 'Git push';
  return /^[a-z][a-z0-9.-]*$/i.test(name) ? name : 'The block command';
}

export function commandFailureMessage({ command, args, cwd, output, log, code, termination, timedOut }) {
  if (timedOut) return;
  const operation = operationName(command, args);
  const path = output.match(/^FAIL fallow: (.+-fallow\.log)$/m);
  const cause = path ? fallowFailure(cwd, output, operation, path[1]) : commandCause(output);
  return [operation + ' failed (' + (termination || code) + ').', cause, 'Inspect ' + log + '.']
    .filter(Boolean)
    .join(' ');
}
