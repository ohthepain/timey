import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { flowBrowserOrderModifier } from '../browser-scenario-policy.mjs';
import { git, requireThat } from './common.mjs';
import { candidateBrowserTestPolicy } from './candidate-browser-scenarios.mjs';
import { normalizeFocusedTests } from '../verify-merge-checks.mjs';

export function workBrowserReplay(workspace, head, file, { comparison, focusedTests }) {
  const replay = readReplay(workspace, file, { head, focusedTests });
  if (!comparison) return replay;
  requireThat(!replay.singleScenario, 'An ordered replay comparison requires multiple Flow browser scenarios.');
  const baseline = readReplay(workspace, comparison, { expectedCommand: replay.command });
  return baseline.comparisonUnavailable ? { ...replay, ...baseline } : { ...replay, comparison: baseline };
}

function readReplay({ checkout }, results, { head, expectedCommand, focusedTests }) {
  const data = JSON.parse(readFileSync(results.path, 'utf8'));
  const candidate = replayIdentity(checkout, data.candidate);
  requireThat(head === undefined || candidate.head === head, 'Browser proof must run on the committed Work candidate.');
  const policy = candidateBrowserTestPolicy(checkout, candidate.head);
  const unavailable = unavailableComparisonFlags(data.command, expectedCommand, policy);
  if (unavailable.length)
    return {
      comparisonUnavailable: `Comparison revision ${candidate.head} does not register ${unavailable.join(', ')}.`,
    };
  return { candidate, ...replayRun(data, policy, focusedTests), results };
}

function replayOutcome(data) {
  const { passed, results: scenarios, failure, firstUnexpectedResponse } = data;
  requireThat(
    typeof passed === 'boolean' && validReplayOutcome(data),
    'The ordered replay must contain the browser runner’s outcome and executed scenarios.'
  );
  return {
    exit: passed ? 0 : 1,
    scenarios: scenarios.map(({ name, passed }) => ({ name, passed })),
    failure: typeof failure === 'string' ? failure.split(/\n\s+at /)[0]?.slice(0, 2000) : undefined,
    firstUnexpectedResponse,
  };
}

function unavailableComparisonFlags(command, expected, policy) {
  if (!expected) return [];
  requireThat(isDeepStrictEqual(command, expected), 'The comparison must use the same ordered replay command.');
  return command
    .slice(2)
    .filter((flag) => flag !== flowBrowserOrderModifier && !policy.isSelector(flag) && !policy.isCiPart(flag));
}

function replayIdentity(checkout, { revision: head, tree, clean } = {}) {
  requireThat(
    /^[a-f0-9]{40,64}$/.test(head) && clean === true && git(checkout, 'rev-parse', head + '^{tree}') === tree,
    'Ordered replay evidence must identify a clean commit and its actual tree.'
  );
  return { head, tree };
}

function replayRun(data, policy, focusedTests) {
  const [command] = normalizeFocusedTests([data.command], policy);
  requireThat(
    command[0] === 'node' && command[1] === 'scripts/flow-browser.mjs',
    'Ordered replay evidence requires a Flow browser command.'
  );
  const selectors = new Set(command.slice(2).filter(policy.isSelector));
  if (selectors.size === 1 && focusedTests) {
    const [selector] = selectors;
    validateSingleScenario(data, policy.scenarioName(selector));
    requireThat(
      focusedTests.some((focused) => isDeepStrictEqual(focused, command)),
      'List the single-scenario browser command in focusedTests.'
    );
    return { command, singleScenario: true };
  }
  requireThat(selectors.size > 1, 'An ordered browser replay requires multiple registered Flow browser scenarios.');
  return { command, ...replayOutcome(data) };
}

function validateSingleScenario({ passed, results, failure }, name) {
  requireThat(passed === true && failure === undefined, 'Single-scenario browser proof must record a passing run.');
  requireThat(Array.isArray(results), 'Single-scenario browser proof must contain scenario results.');
  requireThat(
    isPassingScenario(results, name),
    'Single-scenario browser proof must record the registered scenario as passing.'
  );
}

function isPassingScenario([scenario, ...rest], name) {
  return rest.length === 0 && validScenario(scenario) && scenario.name === name && scenario.passed;
}

function validReplayOutcome({ passed, results, failure }) {
  if (!Array.isArray(results) || !results.every(validScenario)) return false;
  return passed ? successfulScenarios(results) : typeof failure === 'string';
}

function successfulScenarios(results) {
  return results.length > 1 && results.every(({ passed }) => passed);
}

function validScenario(entry) {
  return typeof entry?.name === 'string' && typeof entry.passed === 'boolean';
}

function workReplayHistory(blocks) {
  return blocks
    .filter(({ kind }) => kind === 'work')
    .flatMap(({ attempts }) => attempts)
    .filter((attempt) => !attempt.invalidatedAt && !attempt.cancelledByEdit)
    .flatMap(({ result }) => (result?.orderedBrowserReplay ? [result.orderedBrowserReplay] : []));
}

function retainedDeliveryReplays(blocks) {
  return blocks
    .filter(({ kind }) => kind === 'merge')
    .flatMap(({ attempts }) => attempts)
    .filter((attempt) => !attempt.invalidatedAt && !attempt.cancelledByEdit)
    .flatMap(({ result }) => result?.orderedBrowserReplays ?? []);
}

export function unresolvedWorkReplays(blocks, head, deliveryReplays = retainedDeliveryReplays(blocks)) {
  const open = new Map();
  for (const replay of [...workReplayHistory(blocks), ...deliveryReplays]) {
    const key = JSON.stringify(replay.command);
    if (replay.exit) open.set(key, replay);
    else if (replay.candidate.head === head) open.delete(key);
  }
  return [...open.values()];
}

export function orderedReplayMessage(replay) {
  const response = replay.firstUnexpectedResponse;
  const problem = response
    ? [response.scenario, `HTTP ${response.status} ${response.path}`].filter(Boolean).join('. ')
    : replay.scenarios?.find(({ passed }) => !passed)?.name;
  return [`Ordered browser replay failed on ${replay.candidate.head.slice(0, 12)}.`, problem].filter(Boolean).join(' ');
}
