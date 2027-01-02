import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { bossBrowserChecks, bossStartupRecord, localDeliveryChecks, prRepairRecordPath } from '../verify-ci-suites.mjs';
import { flowBrowserScenarioNames, flowBrowserSmokeArgs } from '../browser-scenario-policy.mjs';
import { repairIdentity, replayEnvironment } from '../verify-test-results.mjs';
import { validFile } from './verification-plan.mjs';

function manifest(checkout, name) {
  const path = prRepairRecordPath(name);
  const bytes = readFileSync(join(checkout, path));
  if (!bytes.equals(readFileSync(new URL('../../' + path, import.meta.url))))
    throw Error('Changed shared verification manifest.');
  return JSON.parse(bytes);
}

function startupCheck(checkout) {
  const name = manifest(checkout, bossStartupRecord).expectedTests.find((test) => test.startsWith('Factory header '));
  if (!name) throw Error('Missing Factory startup check.');
  return {
    name,
    expectedCases: [name],
    command: ['node', '--test', '--test-name-pattern=^' + name + '$', 'scripts/factory-header.check.mjs'],
    environment: { NODE_OPTIONS: '' },
    timeoutMs: 20 * 60 * 1000,
  };
}

function browserCheck(checkout, [, name, environment]) {
  const record = manifest(checkout, name);
  return {
    name: record.name,
    command: record.command,
    environment: { ...replayEnvironment(record.environment), ...environment },
    timeoutMs: record.timeoutMs ?? 120000,
  };
}

function sharedChecks(checkout) {
  try {
    return [startupCheck(checkout), ...bossBrowserChecks.map((entry) => browserCheck(checkout, entry))];
  } catch {
    // Older or modified manifests must use the candidate's full verifier.
    return [];
  }
}

export function prepareSharedChecks(checkout, candidate, selector) {
  const shared = sharedChecks(checkout);
  selector.affected.push(...shared.filter((record) => !selector.hosted(record)));
  return { shared, candidate: { ...candidate } };
}

function smokeChecks() {
  return flowBrowserSmokeArgs.slice(1).map((flag) => ({ command: ['node', flowBrowserSmokeArgs[0], flag] }));
}

export function smokeIdentities() {
  return [...smokeChecks(), { command: ['node', ...flowBrowserSmokeArgs] }].map(repairIdentity);
}

function browserProof(check, command) {
  const names = command
    .slice(2)
    .filter((flag) => !flag.startsWith('--ci-part='))
    .map((flag) => flowBrowserScenarioNames[flag]);
  const observed = new Set(check.scenarios?.filter((s) => s.passed === true).map((s) => s.name));
  return [
    validFile(check.results),
    names.length,
    names.every((name) => name && observed.has(name)),
    check.scenarios?.every((s) => s.passed),
  ].every(Boolean);
}

function validLog(check) {
  return check.files.some((file) => file.path === check.log && file.sha256 === check.sha256);
}

function localProof(check, record, candidate) {
  if (!check?.passed) return false;
  return [
    check.exit === 0,
    check.candidate.head === candidate.head,
    check.candidate.tree === candidate.tree,
    check.log,
    validLog(check),
    check.files.every(validFile),
    record.command[1] === '--test' || browserProof(check, record.command),
  ].every(Boolean);
}

function matchingPlan(candidate, preparation, coverage) {
  if (![preparation?.shared?.length, coverage?.suites.browser].every(Boolean)) return;
  if (
    !['head', 'tree', 'target'].every(
      (k) => candidate[k] === coverage.source[k] && candidate[k] === preparation.candidate[k]
    )
  )
    return;
  return [localDeliveryChecks.every((name) => coverage.suites[name]), validFile(coverage.file)].every(Boolean);
}

export function sharedProof(candidate, preparation, coverage) {
  if (!matchingPlan(candidate, preparation, coverage)) return;
  const records = [...preparation.shared, ...smokeChecks()];
  const checks = records.map((record) => {
    const key = repairIdentity(record);
    const job = coverage.passes.get(key);
    if (job) return { command: record.command, job };
    const check = preparation.checks.get(key);
    if (localProof(check, record, candidate))
      return { command: record.command, log: check.log, files: check.files.map((file) => file.sha256) };
  });
  if (checks.every(Boolean)) return { candidate, checks, github: coverage.file, suites: coverage.suites };
}
