import { readFileSync } from 'node:fs';
import { failureKind } from './delivery-recovery.mjs';
import { verificationFailureKey } from './flow-repair-evidence.mjs';
import { inputDigest } from './stores/coordination.mjs';

function usableCheck(check) {
  const { name, command, skipped, passed } = check;
  return [
    name,
    Array.isArray(command),
    command?.length,
    command?.[0] !== 'skipped',
    !skipped,
    typeof passed === 'boolean',
  ].every(Boolean);
}

function checkCoverage({ name, command, environment, expectedCases, timeoutMs }) {
  return { name, command, environment, expectedCases, timeoutMs };
}

function reportChecks(path, { head, tree, target }) {
  const { revision, snapshot_tree, base, checks } = JSON.parse(readFileSync(path, 'utf8'));
  if (![head, tree, target, revision === head, snapshot_tree === tree, base === target, checks?.length].every(Boolean))
    throw Error('Missing matching verification results.');
  return checks;
}

export function attributionEvidence(candidate, evidence = []) {
  try {
    const summaries = evidence.filter((file) => file.key === 'report').map((file) => file.path);
    const checks = summaries.flatMap((path) => reportChecks(path, candidate));
    if (![checks.length, checks.every(usableCheck)].every(Boolean)) return;
    return proofForChecks(checks, summaries);
  } catch {
    return;
  }
}
function proofForChecks(checks, summaries) {
  const coverage = inputDigest(checks.map(checkCoverage));
  const failed = checks.filter((check) => !check.passed).map((check) => check.name);
  if (!failed.length) return { coverage };
  const error = { verificationFailure: { summaries } };
  if (failureKind(error) === 'source') return { coverage, checks: failed, signature: verificationFailureKey(error) };
}
